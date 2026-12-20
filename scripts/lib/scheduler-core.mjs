// plugin-glm 0.10.2 Rust scheduler core 适配层（scripts/lib/native/scheduler-core.node）。
// 未加载 native 时全部函数返回 null/跳过，调用方自动回退 JS 实现（不影响正确性）。
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');
const NATIVE_PATH = path.join(HERE, 'native', 'scheduler-core.node');
let native = null;
let loaded = false;
let nativeError = '';
const RUNTIME = { preflightFallbacks: 0, planFallbacks: 0, planCacheRebuilds: 0, planFastHits: 0, planProjectionBuilds: 0, lastError: '' };
function noteRuntime(kind, e) {
  if (kind === 'preflight') RUNTIME.preflightFallbacks++;
  else RUNTIME.planFallbacks++;
  RUNTIME.lastError = (kind + ': ' + String((e && e.message) || e)).slice(0, 200);
}

function tryLoad() {
  if (loaded) return native;
  loaded = true;
  try {
    if (!fs.existsSync(NATIVE_PATH)) { nativeError = 'native-missing'; return null; }
    const mod = createRequire(import.meta.url)(NATIVE_PATH);
    if (mod && typeof mod.schedulerPreflight === 'function' && typeof mod.schedulerPlan === 'function') {
      native = mod;
    } else {
      nativeError = 'native-exports-missing';
    }
  } catch (e) {
    nativeError = String((e && e.message) || e).slice(0, 200);
  }
  return native;
}

export function schedulerCoreStatus() {
  const n = tryLoad();
  return {
    enabled: !!n,
    native: !!n,
    nativeError: nativeError || '',
    functions: { preflight: !!(n && n.schedulerPreflight), plan: !!(n && n.schedulerPlan) },
    path: 'scripts/lib/native/scheduler-core.node',
    runtime: { ...RUNTIME },
  };
}

export function schedulerCoreEnabled() {
  return !!tryLoad();
}

// 并发单遍：读文件 + SHA-256 + KB 规则扫描（Rust 多线程 worker）。
// 返回 { files:[{path,name,size,sha256,matches:[{line}],binary}], threads, rules } 或 null（native 不可用/异常）。
export async function preflightDigestScan(rawFiles = [], rules = [], opts = {}) {
  const n = tryLoad();
  if (!n) return null;
  try {
    const files = (Array.isArray(rawFiles) ? rawFiles : []).map((f) => {
      const raw = String(f == null ? '' : f).trim();
      if (!raw) throw new Error('文件路径为空');
      return path.isAbsolute(raw) ? raw : path.resolve(ROOT, raw);
    });
    if (!files.length) return { files: [], threads: 0, rules: Array.isArray(rules) ? rules.length : 0 };
    // 小附件走 JS 缓存快路径；总字节达到阈值才走 Rust 多线程单遍（实测 16×1MB/20×3MB 约 1.8×）。
    const minBytes = Math.max(0, Number(opts && opts.minTotalBytes) || 0);
    if (minBytes > 0) {
      let total = 0;
      for (const p of files) {
        try { total += fs.statSync(p).size; } catch { total = Infinity; break; }
      }
      if (total < minBytes) return null;
    }
    const input = JSON.stringify({ files, rules: Array.isArray(rules) ? rules : [], maxFileBytes: 20 * 1024 * 1024 });
    const out = await n.schedulerPreflight(input);
    return JSON.parse(out);
  } catch (e) {
    noteRuntime('preflight', e);
    return null;
  }
}

// Rust 调度计划（优先级 aging / 饥饿保护 / 每 agent 串行 / 队列指标）。
// 生产调用传入 cacheKey=任务存储路径+taskCacheRevision()：任务未变更时复用 Rust 内缓存的紧凑投影，
// 仅传 now/cfg/busy/skip；任务变更（写盘/重载）后重建一次投影。无 cacheKey 时每次内联投影（用于对拍/测试）。
// 返回 { picked, eligible, agedPromoted, starvationForced, metrics } 或 null（native 不可用/异常 → 调用方回退 JS）。
let lastPlanKey = '';
export function planScheduleRust(tasks = {}, { now = Date.now(), cfg = {}, busyAgents = [], maxConcurrent = null, skipTaskIds = [], cacheKey = '' } = {}) {
  const n = tryLoad();
  if (!n) return null;
  const c = cfg && typeof cfg === 'object' ? cfg : {};
  const base = {
    now: Number(now) || Date.now(),
    priority_max: Number(c.priorityMax) || 9,
    priority_aging_sec: Number(c.priorityAgingSec) || 300,
    starvation_guard_sec: Number(c.starvationGuardSec) || 900,
    max_concurrent: Number(maxConcurrent ?? c.maxConcurrent ?? 4) || 4,
    busy_agents: Array.isArray(busyAgents) ? busyAgents.map(String) : [],
    skip_task_ids: Array.isArray(skipTaskIds) ? skipTaskIds.map(String) : [],
  };
  try {
    const key = String(cacheKey || '');
    if (key && key === lastPlanKey) {
      try {
        const out = n.schedulerPlan(JSON.stringify({ ...base, cache_key: key }));
        const parsedFast = JSON.parse(out);
        RUNTIME.planFastHits++;
        return parsedFast;
      } catch {
        lastPlanKey = '';
        RUNTIME.planCacheRebuilds++;
      }
    }
    const list = Array.isArray(tasks) ? tasks : Object.values(tasks || {});
    const rows = [];
    for (const t of list) {
      if (!t) continue;
      rows.push([
        String(t.taskId || ''),
        String(t.agentId || ''),
        String(t.status || ''),
        String(t.phase || ''),
        Number(t.priority) || 0,
        String(t.createdAt || ''),
        String(t.queuedAt || t.createdAt || ''),
        String(t.eligibleAt || t.updatedAt || t.createdAt || ''),
        String(t.updatedAt || t.createdAt || ''),
        t.mergedInto ? 1 : 0,
      ]);
    }
    const payload = { ...base, rows };
    if (key) { payload.cache_key = key; RUNTIME.planProjectionBuilds++; }
    const parsed = JSON.parse(n.schedulerPlan(JSON.stringify(payload)));
    if (key) lastPlanKey = key;
    return parsed;
  } catch (e) {
    lastPlanKey = '';
    noteRuntime('plan', e);
    return null;
  }
}
