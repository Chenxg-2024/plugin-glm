// 0.10.1 任务调度器：优先级 aging/饥饿保护、重复候选排序、租约接管、硬超时、
// prune 维护、blocked 轻量探测入口与 /health.scheduler 指标。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  readTasks, claimTask, takeoverExpiredLeases, finalizeTask, pruneTasks, updateTask,
  completeTask, normalizeTaskStatus, PHASE_BY_STATUS, TERMINAL_STATES, markTaskRetry, scanOrphansPeriodic,
  taskCacheRevision, taskStoragePath, expireStaleTasks,
} from './task-store.mjs';
import { planScheduleRust } from './scheduler-core.mjs';
import { cleanupReleasedLockArtifacts } from './file-lock.mjs';
import { writeDiagnostic, getDiagnosticsStats, diagnosticsBytes } from './task-diagnostics.mjs';
import { appendJsonLog } from './log-rotate.mjs';
import { expireSvgTask } from './provider-task-state.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const DEFAULTS = {
  schedulerIntervalMs: 2000,
  priorityAgingSec: 300,
  starvationGuardSec: 900,
  priorityMax: 9,
  leaseTtlMs: 30000,
  heartbeatIntervalMs: 5000,
  silentLeaseMs: 120000,
  deadOwnerLeaseMs: 30000,
  taskRetentionDays: 7,
  undeliveredDoneRetentionDays: 30,
  pruneIntervalSec: 86400,
  pageInterferenceProbeSec: 15,
  pageInterferenceFallbackSec: 600,
  pageInterferenceFallbackResend: false,
  maxConcurrent: 4,
};
let testOverride = null;
const state = {
  running: false,
  intervalMs: DEFAULTS.schedulerIntervalMs,
  heartbeatAt: 0,
  lastTickAt: 0,
  lastError: '',
  agedPromoted: 0,
  starvationForced: 0,
  lastRecoveryAction: '',
  lastDiagId: '',
  lastPruneAt: 0,
  lastExpireSweepAt: 0,
  runner: null,
  probeBlocked: null,
  skipTaskIds: null,
  timer: null,
  ticking: false,
  lastSelection: [],
};
let notifyTimer = null;

export function configureSchedulerTest(overrides = null) {
  testOverride = overrides && typeof overrides === 'object' ? overrides : null;
  if (testOverride && testOverride.resetState) {
    state.lastPruneAt = 0; state.lastOrphanScanAt = 0; state.lastExpireSweepAt = 0; state.agedPromoted = 0; state.starvationForced = 0;
    state.lastRecoveryAction = ''; state.lastDiagId = ''; state.lastError = '';
  }
}
export function registerTaskRunner(fn) { state.runner = typeof fn === 'function' ? fn : null; }
export function registerBlockedProbe(fn) { state.probeBlocked = typeof fn === 'function' ? fn : null; }

export function readSchedulerConfig(rawOverride = null) {
  let raw = {};
  if (rawOverride && typeof rawOverride === 'object') raw = rawOverride;
  else { try { raw = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8').replace(/^\uFEFF/, '')); } catch { raw = {}; } }
  const cfg = { ...DEFAULTS, ...(testOverride || {}) };
  const num = (v, d, min, max) => {
    const n = Number(v);
    if (!Number.isFinite(n)) return d;
    return Math.min(max, Math.max(min, Math.floor(n)));
  };
  cfg.schedulerIntervalMs = num(raw.schedulerIntervalMs, num(cfg.schedulerIntervalMs, DEFAULTS.schedulerIntervalMs, 200, 60000), 200, 60000);
  cfg.priorityAgingSec = num(raw.priorityAgingSec, num(cfg.priorityAgingSec, DEFAULTS.priorityAgingSec, 30, 3600), 30, 3600);
  cfg.starvationGuardSec = num(raw.starvationGuardSec, num(cfg.starvationGuardSec, DEFAULTS.starvationGuardSec, 60, 3600), 60, 3600);
  if (cfg.starvationGuardSec < cfg.priorityAgingSec) cfg.starvationGuardSec = cfg.priorityAgingSec;
  cfg.priorityMax = 9;
  cfg.leaseTtlMs = num(raw.leaseTtlMs, num(cfg.leaseTtlMs, DEFAULTS.leaseTtlMs, 1000, 600000), 1000, 600000);
  cfg.heartbeatIntervalMs = num(raw.heartbeatIntervalMs, num(cfg.heartbeatIntervalMs, DEFAULTS.heartbeatIntervalMs, 250, 60000), 250, 60000);
  cfg.silentLeaseMs = num(raw.silentLeaseMs, num(cfg.silentLeaseMs, DEFAULTS.silentLeaseMs, 1000, 3600000), 1000, 3600000);
  cfg.deadOwnerLeaseMs = num(raw.deadOwnerLeaseMs, num(cfg.deadOwnerLeaseMs, DEFAULTS.deadOwnerLeaseMs, 1000, 3600000), 1000, 3600000);
  cfg.taskRetentionDays = num(raw.taskRetentionDays, num(cfg.taskRetentionDays, DEFAULTS.taskRetentionDays, 1, 365), 1, 365);
  cfg.undeliveredDoneRetentionDays = num(raw.undeliveredDoneRetentionDays, num(cfg.undeliveredDoneRetentionDays, DEFAULTS.undeliveredDoneRetentionDays, 1, 3650), 1, 3650);
  if (cfg.undeliveredDoneRetentionDays < cfg.taskRetentionDays) cfg.undeliveredDoneRetentionDays = cfg.taskRetentionDays;
  cfg.pruneIntervalSec = num(raw.pruneIntervalSec, num(cfg.pruneIntervalSec, DEFAULTS.pruneIntervalSec, 60, 2592000), 60, 2592000);
  const probeRaw = raw.pageInterferenceProbeSec !== undefined ? raw.pageInterferenceProbeSec : raw.interferenceProbeSec;
  cfg.pageInterferenceProbeSec = num(probeRaw, num(cfg.pageInterferenceProbeSec, DEFAULTS.pageInterferenceProbeSec, 1, 3600), 1, 3600);
  cfg.pageInterferenceFallbackSec = num(raw.pageInterferenceFallbackSec, num(cfg.pageInterferenceFallbackSec, DEFAULTS.pageInterferenceFallbackSec, 1, 86400), 1, 86400);
  cfg.pageInterferenceFallbackResend = raw.pageInterferenceFallbackResend === true
    ? true
    : (raw.pageInterferenceFallbackResend === false ? false : cfg.pageInterferenceFallbackResend === true);
  cfg.maxConcurrent = num(raw.maxConcurrent, num(cfg.maxConcurrent, DEFAULTS.maxConcurrent, 1, 64), 1, 64);
  return cfg;
}

export function notifyScheduler() {
  if (!state.running) return;
  if (notifyTimer) return;
  notifyTimer = setTimeout(() => {
    notifyTimer = null;
    runSchedulerTick({ runBy: 'notify' }).catch(() => {});
  }, 10);
  if (notifyTimer.unref) notifyTimer.unref();
}

function taskList(tasks) {
  return Array.isArray(tasks) ? tasks.filter(Boolean) : Object.values(tasks || {}).filter(Boolean);
}

function queueWaitSec(task, now) {
  if (!task || normalizeTaskStatus(task.status) !== 'queued') return 0;
  if (String(task.phase || '') === 'awaiting-duplicate-decision') return 0;
  const q = Date.parse(task.queuedAt || task.createdAt || '') || now;
  return Math.max(0, Math.floor((now - q) / 1000));
}

function priorityCfg(opts) {
  const o = opts && typeof opts === 'object' ? opts : {};
  if (o.priorityAgingSec !== undefined && o.priorityMax !== undefined) return o;
  return { ...readSchedulerConfig(), ...o };
}

function schedulableWaitSec(task, now) {
  if (!task) return 0;
  const st = normalizeTaskStatus(task.status);
  const phase = String(task.phase || '');
  if (st === 'queued') {
    if (phase === 'awaiting-duplicate-decision') return 0;
    const q = Date.parse(task.queuedAt || task.createdAt || '') || now;
    return Math.max(0, Math.floor((now - q) / 1000));
  }
  if (st === 'running' && phase === 'retrying') {
    const e = Date.parse(task.eligibleAt || task.updatedAt || task.createdAt || '') || now;
    return Math.max(0, Math.floor((now - e) / 1000));
  }
  return 0;
}

export function computeEffectivePriority(task, now = Date.now(), opts = {}) {
  const cfg = priorityCfg(opts);
  const base = Math.max(0, Math.min(cfg.priorityMax, Math.floor(Number(task && task.priority) || 0)));
  if (!task) return base;
  const st = normalizeTaskStatus(task.status);
  const phase = String(task.phase || '');
  const eligible = (st === 'queued' && phase !== 'awaiting-duplicate-decision') || (st === 'running' && phase === 'retrying');
  if (!eligible) return base;
  const wait = schedulableWaitSec(task, now);
  const aged = base + Math.floor(wait / cfg.priorityAgingSec);
  return Math.min(cfg.priorityMax, aged);
}

export function computeQueueMetrics(tasks = {}, now = Date.now(), opts = {}) {
  const cfg = priorityCfg(opts);
  const list = taskList(tasks);
  let queueDepth = 0;
  let oldestQueuedSec = 0;
  let activeTasks = 0;
  let retryingTasks = 0;
  let blockedTasks = 0;
  let retryQueued = 0;
  let agedPromoted = 0;
  for (const t of list) {
    const st = normalizeTaskStatus(t.status);
    const phase = String(t.phase || '');
    if (st === 'queued') {
      queueDepth++;
      if (phase !== 'awaiting-duplicate-decision') oldestQueuedSec = Math.max(oldestQueuedSec, queueWaitSec(t, now));
      if (computeEffectivePriority(t, now, cfg) > Math.max(0, Math.floor(Number(t.priority) || 0))) agedPromoted++;
    } else if (st === 'running') {
      if (phase === 'retrying') {
        retryingTasks++;
        const elig = Date.parse(t.eligibleAt || '') || 0;
        if (!elig || elig <= now) retryQueued++;
        if (computeEffectivePriority(t, now, cfg) > Math.max(0, Math.floor(Number(t.priority) || 0))) agedPromoted++;
      } else if (!['recover-wait', 'answer_stopped'].includes(phase)) {
        activeTasks++;
      }
    } else if (st === 'blocked') blockedTasks++;
  }
  return { queueDepth, oldestQueuedSec, activeTasks, retryingTasks, blockedTasks, retryQueued, agedPromoted };
}

function isEligibleForScheduling(t, now) {
  if (!t || t.mergedInto) return false;
  const st = normalizeTaskStatus(t.status);
  const phase = String(t.phase || '');
  if (st === 'queued' && phase !== 'awaiting-duplicate-decision') return true;
  if (st === 'running' && phase === 'retrying') {
    const elig = Date.parse(t.eligibleAt || '') || 0;
    return !elig || elig <= now;
  }
  return false;
}

// 每 agent 串行 + 组内 effectivePriority 降序/createdAt 升序/taskId 升序；
// 任一 queued 任务等待 ≥ starvationGuardSec 时本轮强制提升为最高有效优先级。
export function selectNextTasks(tasks = {}, { now = Date.now(), cfg = null, busyAgents = [], maxConcurrent = null, skipTaskIds = [] } = {}) {
  const c = cfg || readSchedulerConfig();
  const list = taskList(tasks);
  const busy = new Set((busyAgents || []).map(String));
  const skip = new Set((skipTaskIds || []).map(String));
  // 已有占用执行槽的 running 任务对应 agent 视为忙（retrying/recover-wait/answer_stopped 不占槽）。
  // R10：queued 新任务不得进入存在任何 running 任务（含 retrying/recover-wait/answer_stopped）的 agent 绑定；running/retrying 任务自身仍可被重选。
  let activeSlots = 0;
  const runningAgents = new Set();
  for (const t of list) {
    const st = normalizeTaskStatus(t.status);
    const phase = String(t.phase || '');
    if (st === 'running') runningAgents.add(String(t.agentId || ''));
    if (st === 'running' && !['retrying', 'recover-wait', 'answer_stopped'].includes(phase)) {
      busy.add(String(t.agentId || ''));
      activeSlots++;
    }
  }
  const eligible = list.filter((t) => isEligibleForScheduling(t, now) && !skip.has(String(t.taskId || '')));
  let starvationForced = 0;
  const rows = eligible.map((t) => {
    const base = Math.max(0, Math.min(c.priorityMax, Math.floor(Number(t.priority) || 0)));
    let eff = computeEffectivePriority(t, now, c);
    const st = normalizeTaskStatus(t.status);
    const waitSec = schedulableWaitSec(t, now);
    let forced = false;
    if (((st === 'queued' && String(t.phase || '') !== 'awaiting-duplicate-decision') || (st === 'running' && String(t.phase || '') === 'retrying')) && waitSec >= c.starvationGuardSec) {
      eff = c.priorityMax;
      forced = true;
      starvationForced++;
    }
    return {
      task: t,
      eff,
      forced,
      aged: eff > base,
      createdAtMs: Date.parse(t.createdAt || '') || 0,
      queuedAtMs: Date.parse(t.queuedAt || t.createdAt || '') || 0,
      taskId: String(t.taskId || ''),
      agentId: String(t.agentId || ''),
      waitSec,
    };
  });
  rows.sort((a, b) => (b.eff - a.eff) || (a.createdAtMs - b.createdAtMs) || a.taskId.localeCompare(b.taskId));
  const picked = [];
  const takenAgents = new Set();
  const configuredMax = Math.max(1, Number(maxConcurrent ?? c.maxConcurrent ?? 4) || 4);
  const limit = Math.max(0, configuredMax - activeSlots);
  for (const r of rows) {
    if (picked.length >= limit) break;
    if (busy.has(r.agentId) || takenAgents.has(r.agentId)) continue;
    if (normalizeTaskStatus(r.task.status) === 'queued' && runningAgents.has(r.agentId)) continue;
    takenAgents.add(r.agentId);
    picked.push(r);
  }
  const agedPromoted = rows.filter((r) => r.aged).length;
  return { eligible: rows, picked, agedPromoted, starvationForced };
}

function candidateGroup(t) {
  const st = normalizeTaskStatus(t.status);
  const phase = String(t.phase || '');
  if (st === 'queued' && phase === 'awaiting-duplicate-decision') return 5;
  if (st === 'running' || st === 'blocked') return 1;
  if (st === 'queued') return 2;
  if (st === 'done' && String(t.result || '').trim()) return 3;
  if (['failed', 'timeout', 'canceled', 'abandoned'].includes(st)) return 4;
  return 5;
}

function cmpAudit(a, b) {
  return a < b ? -1 : (a > b ? 1 : 0);
}

// §7.2 多候选排序：进行中(createdAt 正序) > 待调度 queued(createdAt 正序) > 可复用 done(updatedAt 倒序→createdAt 倒序) > 不可复用终态(createdAt 倒序) > 待决策；exact 在前 similar 在后；taskId tie-break。
export function sortDuplicateCandidates(candidates = []) {
  const arr = (Array.isArray(candidates) ? candidates : []).filter(Boolean);
  arr.sort((a, b) => {
    const ra = a.relation === 'similar' ? 1 : 0;
    const rb = b.relation === 'similar' ? 1 : 0;
    if (ra !== rb) return ra - rb;
    const ga = candidateGroup(a);
    const gb = candidateGroup(b);
    if (ga !== gb) return ga - gb;
    const ca = Date.parse(a.createdAt || '') || 0;
    const cb = Date.parse(b.createdAt || '') || 0;
    if (ga === 1 || ga === 2) {
      if (ca !== cb) return ca - cb;
      return cmpAudit(String(a.taskId || ''), String(b.taskId || ''));
    }
    if (ga === 3) {
      const ua = Date.parse(a.updatedAt || a.finishedAt || '') || 0;
      const ub = Date.parse(b.updatedAt || b.finishedAt || '') || 0;
      if (ua !== ub) return ub - ua;
      if (ca !== cb) return cb - ca;
      return cmpAudit(String(a.taskId || ''), String(b.taskId || ''));
    }
    if (ca !== cb) return cb - ca;
    return cmpAudit(String(a.taskId || ''), String(b.taskId || ''));
  });
  return arr;
}

export function makeInvalidTargetError(detail = '') {
  const e = new Error('invalid-target-task' + (detail ? '：' + detail : ''));
  e.code = 'invalid-target-task';
  return e;
}

// targetTaskId 必须是本次返回的 exact 候选且属可复用组（1–3）；未传则按排序取首个可复用候选。
export function chooseReuseCandidate(candidates = [], { targetTaskId = '' } = {}) {
  const sorted = sortDuplicateCandidates(candidates);
  const reusable = sorted.filter((t) => {
    const g = candidateGroup(t);
    return g >= 1 && g <= 3 && t.relation !== 'similar';
  });
  const target = String(targetTaskId || '').trim();
  if (target) {
    const hit = sorted.find((t) => String(t.taskId || '') === target);
    if (!hit) throw makeInvalidTargetError('targetTaskId 不在本次 exact 候选');
    const g = candidateGroup(hit);
    if (g < 1 || g > 3 || hit.relation === 'similar') throw makeInvalidTargetError('targetTaskId 不可复用或非 exact 候选');
    return hit;
  }
  return reusable[0] || null;
}

export function isSingleSchedulerInstance(root = ROOT) {
  const lockFile = path.join(root, 'output', 'mcp-server.lock');
  try {
    if (!fs.existsSync(lockFile)) return true;
    const j = JSON.parse(fs.readFileSync(lockFile, 'utf8').replace(/^\uFEFF/, ''));
    const pid = Number(j && j.pid) || 0;
    if (!pid) return true;
    if (pid === process.pid) return true;
    try { process.kill(pid, 0); return false; } catch (e) { return !(e && (e.code === 'EPERM' || e.code === 'EACCES')); }
  } catch { return true; }
}

function recordAction(action, diagId = '') {
  if (action) state.lastRecoveryAction = String(action);
  if (diagId) state.lastDiagId = String(diagId);
}

export async function runSchedulerTick({
  now = Date.now(), runner = undefined, probeBlocked = undefined, forcePrune = false, skipPrune = false, noClaim = false,
} = {}) {
  if (state.ticking) return { busy: true };
  state.ticking = true;
  const cfg = readSchedulerConfig();
  const tickAt = new Date(now).toISOString();
  const result = {
    at: tickAt, tookOver: [], timedOut: [], expired: [], pruned: 0, probed: 0, selected: [], started: [],
    agedPromoted: 0, starvationForced: 0, metrics: null,
  };
  const runnerFn = runner === undefined ? state.runner : (typeof runner === 'function' ? runner : null);
  const probeFn = probeBlocked === undefined ? state.probeBlocked : (typeof probeBlocked === 'function' ? probeBlocked : null);
  try {
    // 0) 运行期任务生命周期过期收尾 + released 临时锁文件低频清理（60s 节流；启动恢复前 resumeOrphanedTasks 另有一次同步清扫）。
    if (!state.lastExpireSweepAt || now - state.lastExpireSweepAt >= 60000) {
      state.lastExpireSweepAt = now;
      try {
        const sweep = await expireStaleTasks({ now });
        if (sweep && Array.isArray(sweep.expired)) result.expired = sweep.expired;
      } catch (e) { state.lastError = String((e && e.message) || e).slice(0, 200); }
      try {
        const cleaned = cleanupReleasedLockArtifacts({ dir: path.join(ROOT, 'output'), now });
        if (cleaned && (cleaned.removed || cleaned.failed)) {
          result.releasedArtifacts = cleaned;
          appendJsonLog(path.join(ROOT, 'output', 'scheduler.log'), {
            ts: new Date(now).toISOString(), action: 'released-artifact-sweep', removed: cleaned.removed, failed: cleaned.failed,
          }, { rootDir: path.join(ROOT, 'output') });
        }
      } catch (e) { state.lastError = String((e && e.message) || e).slice(0, 200); }
    }
    // 1) 租约接管 + 周期孤儿扫描（发送前 retrying / 已发送分流 / 心跳与 owner 存活复核）。
    try {
      result.tookOver = await takeoverExpiredLeases({ now, deadMs: cfg.deadOwnerLeaseMs, silentMs: cfg.silentLeaseMs });
      if (result.tookOver.length) recordAction('lease-takeover');
    } catch (e) { state.lastError = String((e && e.message) || e).slice(0, 200); }
    const skipIdsNow = typeof state.skipTaskIds === 'function' ? (state.skipTaskIds() || []) : [];
    if (!state.lastOrphanScanAt || now - state.lastOrphanScanAt >= 15000) {
      try {
        const orphaned = await scanOrphansPeriodic({ localTasks: skipIdsNow, heartbeatPeriodMs: Math.max(30000, cfg.heartbeatIntervalMs), now });
        if (orphaned.length) recordAction('orphan-scan');
        state.lastOrphanScanAt = now;
      } catch (e) { state.lastError = String((e && e.message) || e).slice(0, 200); }
    }

    // 2) 硬超时（含 blocked 阻塞期间）：进入 timeout 终态，返回 hard-timeout。
    let tasksObj = {};
    try { tasksObj = readTasks().tasks || {}; } catch (e) { state.lastError = String((e && e.message) || e).slice(0, 200); }
    for (const t of Object.values(tasksObj)) {
      if (!t || TERMINAL_STATES.includes(normalizeTaskStatus(t.status))) continue;
      // 0.12.0 复审 P1-2：Provider 图+文挂起等待 SVG 重委托超时 → dead_letter（delegator_timeout）
      if (normalizeTaskStatus(t.status) === 'suspended' && t.pendingAction === 'RENDER_SVG_REDELEGATE') {
        try {
          const ex = expireSvgTask(t, { now });
          if (ex && ex.ok) {
            const updated = await updateTask(t.taskId, ex.patch, { recovery: true }).catch(() => null);
            if (updated) {
              result.providerSvgExpired = result.providerSvgExpired || [];
              result.providerSvgExpired.push(t.taskId);
              recordAction('provider-delegator-timeout');
            }
          }
        } catch (e) { state.lastError = String((e && e.message) || e).slice(0, 200); }
        continue;
      }
      const hard = Number(t.hardTimeoutSec) || 0;
      if (hard <= 0) continue;
      const created = Date.parse(t.createdAt || '') || 0;
      if (!created || now - created < hard * 1000) continue;
      const diagRes = await writeDiagnostic({
        taskId: t.taskId, event: 'hard-timeout', agentId: t.agentId, kind: t.kind, version: t.version, batch: t.batch,
        phase: t.phase, status: t.status, attempt: t.attempt, retryAttempts: t.retryAttempts,
        errorCode: 'hard-timeout', decision: 'hard-timeout', recoveryAction: 'timeout',
        page: { baseline: t.latestBaseline || { userMsgBaseline: t.userMsgBaseline, assistantMsgBaseline: t.assistantMsgBaseline } },
      });
      const fin = await finalizeTask(t.taskId, 'timeout', '', 'hard-timeout', { errorCode: 'hard-timeout' }).catch(() => null);
      if (fin && fin.ok) {
        result.timedOut.push(t.taskId);
        recordAction('hard-timeout', diagRes.diagId || '');
        if (diagRes.ok) {
          await updateTask(t.taskId, { diagnostics: { ...(t.diagnostics || {}), lastDiagId: diagRes.diagId, lastErrorClass: 'hard-timeout' } }).catch(() => {});
        }
      }
    }

    // 3) blocked 轻量探测入口（由调用方注册；不占执行槽）。
    if (probeFn) {
      tasksObj = readTasks().tasks || {};
      for (const t of Object.values(tasksObj)) {
        if (!t || normalizeTaskStatus(t.status) !== 'blocked') continue;
        result.probed++;
        try { await probeFn({ ...t }, { now, cfg }); } catch (e) {
          appendJsonLog(path.join(ROOT, 'output', 'scheduler.log'), { action: 'blocked-probe-error', taskId: t.taskId, error: String((e && e.message) || e).slice(0, 160) }, { rootDir: path.join(ROOT, 'output') });
        }
      }
    }

    // 4) prune 维护 tick：默认每 pruneIntervalSec；只清终态，活跃/引用保护。
    const due = forcePrune || (!skipPrune && (!state.lastPruneAt || now - state.lastPruneAt >= cfg.pruneIntervalSec * 1000));
    if (due && !noClaim) {
      try {
        const pr = await pruneTasks(cfg.taskRetentionDays, { undeliveredDoneRetentionDays: cfg.undeliveredDoneRetentionDays, now });
        result.pruned = pr && Number(pr.removed) ? Number(pr.removed) : 0;
        state.lastPruneAt = now;
      } catch (e) { state.lastError = String((e && e.message) || e).slice(0, 200); }
    }

    // 5) 选择/认领可调度任务（优先级 aging + 饥饿保护 + 每 agent 串行）。
    tasksObj = readTasks().tasks || {};
    const skipTaskIds = skipIdsNow;
    let sel = null;
    let rustMetrics = null;
    try {
      // 0.10.2 R5 Rust scheduler core：任务未变（storage path + cache revision 未变）时复用 Rust 缓存投影，
      // 实测 430 任务稳态 0.088ms vs JS 0.34ms（约 3.8×）；native 不可用/异常回退 JS 选择与指标。
      const cacheKey = taskStoragePath() + ':' + taskCacheRevision();
      const rp = planScheduleRust(tasksObj, { now, cfg, skipTaskIds, cacheKey });
      if (rp && Array.isArray(rp.picked)) {
        sel = {
          picked: rp.picked.map((row) => ({
            taskId: String(row.taskId || ''), agentId: String(row.agentId || ''), eff: Number(row.eff) || 0,
            forced: !!row.forced, aged: !!row.aged, waitSec: Number(row.waitSec) || 0, createdAtMs: Number(row.createdAtMs) || 0,
            task: tasksObj[String(row.taskId || '')],
          })),
          eligible: [],
          agedPromoted: Number(rp.agedPromoted) || 0,
          starvationForced: Number(rp.starvationForced) || 0,
        };
        if (rp.metrics && typeof rp.metrics === 'object') rustMetrics = rp.metrics;
      }
    } catch { sel = null; rustMetrics = null; }
    if (!sel) sel = selectNextTasks(tasksObj, { now, cfg, skipTaskIds });
    result.selected = sel.picked.map((r) => ({ taskId: r.taskId, agentId: r.agentId, eff: r.eff, forced: r.forced, taskIdKey: r.taskId }));
    result.agedPromoted = sel.agedPromoted;
    result.starvationForced = sel.starvationForced;
    state.agedPromoted = sel.agedPromoted;
    state.starvationForced = sel.starvationForced;
    state.lastSelection = result.selected;
    if (runnerFn && !noClaim) {
      for (const row of sel.picked) {
        const claimed = await claimTask(row.taskId, { ownerPid: process.pid, ttlMs: cfg.leaseTtlMs, now }).catch(() => null);
        if (!claimed) continue;
        result.started.push(row.taskId);
        Promise.resolve().then(() => runnerFn(claimed)).catch(async (e) => {
          state.lastError = String((e && e.message) || e).slice(0, 200);
          try {
            await markTaskRetry(row.taskId, { reason: 'runner-error', errorCode: 'runner-error', error: String((e && e.message) || e) }).catch(() => {});
          } catch { /* ignore */ }
        });
      }
    }
    const metrics = rustMetrics || computeQueueMetrics(readTasks().tasks || {}, now, cfg);
    result.metrics = metrics;
    state.lastTickAt = now;
    state.heartbeatAt = now;
    try { state.currentMetrics = metrics; } catch { /* ignore */ }
    return result;
  } finally {
    state.ticking = false;
  }
}

export async function schedulerHealth() {
  const cfg = readSchedulerConfig();
  let metrics;
  try { metrics = computeQueueMetrics(readTasks().tasks || {}, Date.now(), cfg); } catch {
    metrics = { queueDepth: 0, oldestQueuedSec: 0, activeTasks: 0, retryingTasks: 0, blockedTasks: 0, retryQueued: 0, agedPromoted: 0 };
  }
  const ds = getDiagnosticsStats();
  return {
    running: !!state.running,
    intervalMs: state.intervalMs || cfg.schedulerIntervalMs,
    heartbeatAt: state.heartbeatAt ? new Date(state.heartbeatAt).toISOString() : '',
    lastTickAt: state.lastTickAt ? new Date(state.lastTickAt).toISOString() : '',
    queueDepth: metrics.queueDepth,
    oldestQueuedSec: metrics.oldestQueuedSec,
    activeTasks: metrics.activeTasks,
    retryingTasks: metrics.retryingTasks,
    blockedTasks: metrics.blockedTasks,
    retryQueued: metrics.retryQueued,
    agedPromoted: state.agedPromoted,
    starvationForced: state.starvationForced,
    diagLockFailures: ds.diagLockFailures,
    diagCleanupSkipped: ds.diagCleanupSkipped,
    diagWriteRejected: Number(ds.diagWriteRejected || 0),
    lastRecoveryAction: state.lastRecoveryAction,
    lastError: state.lastError,
    lastDiagId: state.lastDiagId,
  };
}

export function startSchedulerLoop({ runner = null, probeBlocked = null, skipTaskIds = null, root = ROOT } = {}) {
  if (state.running) return false;
  if (!isSingleSchedulerInstance(root)) return false;
  if (typeof runner === 'function') state.runner = runner;
  if (typeof probeBlocked === 'function') state.probeBlocked = probeBlocked;
  state.skipTaskIds = typeof skipTaskIds === 'function' ? skipTaskIds : null;
  const cfg = readSchedulerConfig();
  state.intervalMs = cfg.schedulerIntervalMs;
  state.running = true;
  state.lastTickAt = Date.now();
  state.heartbeatAt = state.lastTickAt;
  setImmediate(() => { runSchedulerTick().catch((e) => { state.lastError = String((e && e.message) || e).slice(0, 160); }); });
  state.timer = setInterval(() => {
    runSchedulerTick().catch((e) => { state.lastError = String((e && e.message) || e).slice(0, 160); });
  }, cfg.schedulerIntervalMs);
  if (state.timer.unref) state.timer.unref();
  return true;
}

export function stopSchedulerLoop() {
  if (state.timer) { try { clearInterval(state.timer); } catch { /* ignore */ } }
  state.timer = null;
  state.running = false;
  if (notifyTimer) { try { clearTimeout(notifyTimer); } catch { /* ignore */ } notifyTimer = null; }
}

export function schedulerTestState() {
  return { running: state.running, intervalMs: state.intervalMs, lastSelection: state.lastSelection.slice(), lastPruneAt: state.lastPruneAt, lastDiagId: state.lastDiagId, lastRecoveryAction: state.lastRecoveryAction };
}
export function diagnosticsHealthBytes() { return diagnosticsBytes(); }
export const SCHEDULER_DEFAULTS = DEFAULTS;
