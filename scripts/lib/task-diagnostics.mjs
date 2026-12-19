// 0.10.0 诊断快照：脱敏/白名单字段、进程内串行队列、跨进程 output/diagnostics.lock、原子写与容量清理。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { acquireFileLock } from './file-lock.mjs';
import { appendJsonLog, redactText } from './log-rotate.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const DEFAULT_DIR = path.join(ROOT, 'output', 'diagnostics');
const DEFAULT_LOCK = path.join(ROOT, 'output', 'diagnostics.lock');
const DEFAULT_LOG = path.join(ROOT, 'output', 'scheduler.log');
const MAX_SNAPSHOT_BYTES = 256 * 1024;
const MAX_DIR_BYTES = 20 * 1024 * 1024;
const MAX_PER_TASK = 5;

let DIR = DEFAULT_DIR;
let LOCK = DEFAULT_LOCK;
let LOG = DEFAULT_LOG;
let seq = 0;
let queue = Promise.resolve();
const stats = { diagLockFailures: 0, diagCleanupSkipped: 0, diagWriteRejected: 0 };

export function configureDiagnosticsStorage({ dir = '', lockFile = '', logFile = '' } = {}) {
  if (dir) DIR = path.resolve(ROOT, dir);
  if (lockFile) LOCK = path.resolve(ROOT, lockFile);
  if (logFile) LOG = path.resolve(ROOT, logFile);
}
export function diagnosticsDir() { return DIR; }
export function getDiagnosticsStats() { return { ...stats }; }
export function resetDiagnosticsStats() { stats.diagLockFailures = 0; stats.diagCleanupSkipped = 0; stats.diagWriteRejected = 0; }

function logLine(event) {
  try {
    appendJsonLog(LOG, event, { rootDir: path.dirname(LOG) });
  } catch { /* 降级不抛出 */ }
}

function safeId(v) {
  return String(v || '')
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 120) || 'unknown';
}

export function newDiagId(taskId = '') {
  seq = (seq + 1) % 100000;
  return 'diag-' + safeId(taskId) + '-' + process.pid.toString(36) + '-' + Date.now().toString(36) + '-' + String(seq).padStart(3, '0');
}

// 启动自愈：diagnostics.lock 为瞬态锁；仅清理死 pid/损坏/本进程残留，存活其他进程的锁保留。
export function healDiagnosticsLockOnStartup(lockPath = LOCK) {
  try {
    if (!fs.existsSync(lockPath)) return { healed: false, missing: true };
    let info = null;
    try { info = JSON.parse(fs.readFileSync(lockPath, 'utf8')); } catch { info = null; }
    const pid = Number(info && info.pid) || 0;
    let alive = false;
    if (pid > 0 && pid !== process.pid) {
      try { process.kill(pid, 0); alive = true; }
      catch (e) { alive = !!(e && (e.code === 'EPERM' || e.code === 'EACCES')); }
    }
    if (alive) return { healed: false, alive: true, pid };
    const staleName = lockPath + '.startup-stale-' + Date.now();
    try {
      fs.renameSync(lockPath, staleName);
      try { fs.rmSync(staleName, { force: true }); } catch { /* ignore */ }
      return { healed: true, mode: 'renamed', pid };
    } catch {
      try { fs.unlinkSync(lockPath); return { healed: true, mode: 'unlinked', pid }; }
      catch (e) { return { healed: false, error: String((e && e.message) || e) }; }
    }
  } catch (e) { return { healed: false, error: String((e && e.message) || e) }; }
}

// 轻量指纹（FNV-1a，仅用于判定文本是否变化/摘要，不保存原文）。
export function textFingerprint(text) {
  const s = String(text == null ? '' : text);
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(16).padStart(8, '0') + ':' + s.length;
}

function safeUrl(u) {
  const raw = String(u || '');
  try {
    const x = new URL(raw);
    return x.origin + x.pathname;
  } catch {
    return raw.split('?')[0].split('#')[0].slice(0, 300);
  }
}

function clipText(v, n = 120) {
  return redactText(String(v == null ? '' : v).replace(/\s+/g, ' ').trim(), n);
}

// 页面快照只保留白名单分类/计数/布尔/脱敏摘要，不保留回答/请求原文、cookie 或完整页面内容。
export function sanitizePage(page = {}) {
  const p = page && typeof page === 'object' ? page : {};
  const buttons = Array.isArray(p.buttonTexts) ? p.buttonTexts : [];
  const uploads = Array.isArray(p.uploadCards) ? p.uploadCards : [];
  const answer = String(p.lastAnswer == null ? '' : p.lastAnswer);
  const thinking = String(p.thinking == null ? '' : p.thinking);
  return {
    url: safeUrl(p.url),
    loggedIn: p.loggedIn === true ? true : (p.loggedIn === false ? false : null),
    modelText: clipText(p.modelText || '', 60),
    deepModel: typeof p.deepModel === 'boolean' ? p.deepModel : null,
    userMsgCount: Number.isFinite(Number(p.userMsgCount)) ? Number(p.userMsgCount) : null,
    assistantCount: Number.isFinite(Number(p.assistantCount)) ? Number(p.assistantCount) : null,
    baseline: {
      user: Number((p.baseline && (p.baseline.user ?? p.baseline.userMsgBaseline)) ?? 0) || 0,
      assistant: Number((p.baseline && (p.baseline.assistant ?? p.baseline.assistantMsgBaseline)) ?? 0) || 0,
    },
    generating: typeof p.generating === 'boolean' ? p.generating : null,
    stopped: typeof p.stopped === 'boolean' ? p.stopped : null,
    buttonTexts: buttons.map((b) => clipText(b, 30)).slice(0, 10),
    lastAnswerLen: Number.isFinite(Number(p.lastAnswerLen)) ? Number(p.lastAnswerLen) : answer.length,
    lastAnswerFingerprint: String(p.lastAnswerFingerprint || (answer ? textFingerprint(answer) : '')),
    thinkingLen: Number.isFinite(Number(p.thinkingLen)) ? Number(p.thinkingLen) : thinking.length,
    thinkingFingerprint: String(p.thinkingFingerprint || (thinking ? textFingerprint(thinking) : '')),
    uploadCards: uploads.slice(0, 10).map((u) => ({
      name: clipText((u && (u.name || u)) || '', 60),
      sha256: String((u && u.sha256) || '').slice(0, 16),
    })),
    pageState: clipText(p.pageState || '', 40),
    errorCode: clipText(p.errorCode || '', 60),
  };
}

export function buildDiagnosticEvent(input = {}) {
  const taskId = String(input.taskId || '');
  const diagId = String(input.diagId || newDiagId(taskId));
  const page = sanitizePage(input.page || {});
  const ev = {
    ts: String(input.ts || new Date().toISOString()),
    diagId,
    event: clipText(input.event || 'diagnostic', 80),
    taskId,
    agentId: clipText(input.agentId || '', 80),
    cid: clipText(input.cid || '', 80),
    targetId: clipText(input.targetId || '', 80),
    kind: clipText(input.kind || '', 30),
    version: clipText(input.version || '', 30),
    batch: clipText(input.batch || '', 60),
    phase: clipText(input.phase || '', 40),
    status: clipText(input.status || '', 30),
    attempt: Number(input.attempt || 1) || 1,
    retryAttempts: Number(input.retryAttempts || 0) || 0,
    errorCode: clipText(input.errorCode || '', 80),
    decision: clipText(input.decision || '', 80),
    recoveryAction: clipText(input.recoveryAction || '', 80),
    nextAction: clipText(input.nextAction || '', 200),
    page,
    snapshotFile: path.relative(ROOT, path.join(DIR, safeId(diagId) + '.json')).replace(/\\/g, '/'),
  };
  if (input.detail) ev.detail = clipText(input.detail, 240);
  return ev;
}

function listSnapshots(dir) {
  let entries = [];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return []; }
  const out = [];
  for (const e of entries) {
    if (!e.isFile() || !/\.json$/i.test(e.name)) continue;
    if (e.name.startsWith('.tmp-')) continue;
    const full = path.join(dir, e.name);
    try {
      const st = fs.statSync(full);
      let taskId = '';
      let ts = st.mtimeMs;
      try {
        const j = JSON.parse(fs.readFileSync(full, 'utf8'));
        taskId = String(j.taskId || '');
        const t = Date.parse(j.ts || '') || 0;
        if (t) ts = t;
      } catch { taskId = ''; }
      out.push({ file: full, name: e.name, size: st.size, mtimeMs: st.mtimeMs, ts, taskId: taskId || 'unknown' });
    } catch { /* ignore */ }
  }
  return out;
}

function listTmpFiles(dir) {
  let entries = [];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return []; }
  const out = [];
  for (const e of entries) {
    if (!e.isFile() || !e.name.startsWith('.tmp-')) continue;
    const full = path.join(dir, e.name);
    try {
      const st = fs.statSync(full);
      out.push({ file: full, name: e.name, size: st.size, mtimeMs: st.mtimeMs, ts: st.mtimeMs, taskId: '(tmp)', tmp: true });
    } catch { /* ignore */ }
  }
  return out;
}

export function diagnosticsBytes(dir = DIR) {
  let total = 0;
  for (const e of listSnapshots(dir)) total += e.size;
  for (const e of listTmpFiles(dir)) total += e.size;
  return total;
}

export function listDiagnostics(dir = DIR) {
  return listSnapshots(dir).map((e) => ({ name: e.name, taskId: e.taskId, size: e.size, mtimeMs: e.mtimeMs }));
}

// 清理必须满足：单文件≤256KiB、每任务≤5、目录≤20MiB（含 .tmp-* 残留）；超限最旧优先删，每任务至少保留最新 1 份
// （极端预算不允许时按硬上限删除并在验收记录披露）。
export function cleanupDiagnosticsUnlocked({
  dir = DIR, maxDirBytes = MAX_DIR_BYTES, maxPerTask = MAX_PER_TASK, keepNewestOne = true,
  staleTmpMs = 10 * 60 * 1000, nowMs = Date.now(),
} = {}) {
  const removed = [];
  let skipped = 0;
  const tryRemove = (f, reason) => {
    try { fs.rmSync(f.file, { force: true }); removed.push({ file: f.name, reason, taskId: f.taskId }); return true; }
    catch { skipped++; return false; }
  };
  let files = listSnapshots(dir);
  // 崩溃残留 .tmp-*：超过 staleTmpMs 直接清理；新写入中的 tmp 暂留并计入目录字节预算。
  let tmpFiles = listTmpFiles(dir);
  tmpFiles = tmpFiles.filter((f) => {
    if (nowMs - Number(f.mtimeMs || 0) >= Math.max(1000, Number(staleTmpMs) || 600000)) {
      return !tryRemove(f, 'stale-tmp');
    }
    return true;
  });
  // 单文件超限：删除超限快照（异常产物，不应存在）。
  files = files.filter((f) => {
    if (f.size > MAX_SNAPSHOT_BYTES) return !tryRemove(f, 'oversize');
    return true;
  });
  // 每任务最多 maxPerTask 份，保留最新。
  const byTask = new Map();
  for (const f of files) {
    if (!byTask.has(f.taskId)) byTask.set(f.taskId, []);
    byTask.get(f.taskId).push(f);
  }
  const keepSet = new Set();
  for (const [taskId, arr] of byTask.entries()) {
    arr.sort((a, b) => (b.ts - a.ts) || (b.mtimeMs - a.mtimeMs) || b.name.localeCompare(a.name));
    const newest = arr.slice(0, 1);
    const keep = arr.slice(0, Math.max(1, maxPerTask));
    for (const f of keep) keepSet.add(f.file);
    const extras = arr.slice(maxPerTask);
    for (const f of extras) {
      if (keepNewestOne && newest.some((n) => n.file === f.file)) continue;
      tryRemove(f, 'per-task-limit');
    }
  }
  files = files.filter((f) => keepSet.has(f.file));
  // 目录总量 ≤ maxDirBytes：快照 + tmp 合计；最旧优先删，跳过每任务最新 1 份。
  const newestByTask = new Map();
  for (const f of files) {
    const prev = newestByTask.get(f.taskId);
    if (!prev || f.ts > prev.ts || (f.ts === prev.ts && f.mtimeMs > prev.mtimeMs)) newestByTask.set(f.taskId, f);
  }
  let total = files.reduce((a, f) => a + f.size, 0) + tmpFiles.reduce((a, f) => a + f.size, 0);
  const snapCandidates = files
    .filter((f) => !(keepNewestOne && newestByTask.get(f.taskId) && newestByTask.get(f.taskId).file === f.file))
    .sort((a, b) => (a.ts - b.ts) || (a.mtimeMs - b.mtimeMs) || a.name.localeCompare(b.name));
  const candidates = [...snapCandidates, ...tmpFiles].sort((a, b) => (a.ts - b.ts) || (a.mtimeMs - b.mtimeMs) || a.name.localeCompare(b.name));
  const removedFiles = new Set();
  for (const f of candidates) {
    if (total <= maxDirBytes) break;
    if (tryRemove(f, f.tmp ? 'dir-budget-tmp' : 'dir-budget')) { total -= f.size; removedFiles.add(f.file); }
  }
  files = files.filter((f) => !removedFiles.has(f.file));
  tmpFiles = tmpFiles.filter((f) => !removedFiles.has(f.file));
  if (total > maxDirBytes) {
    // 极端：任务数超过预算可容纳的最新份数时，仍保证目录硬上限（删除最旧，违反最少保留 1 份仅发生在预算不允许时）。
    const rest = [...files, ...tmpFiles].sort((a, b) => (a.ts - b.ts) || (a.mtimeMs - b.mtimeMs) || a.name.localeCompare(b.name));
    for (const f of rest) {
      if (total <= maxDirBytes) break;
      if (tryRemove(f, f.tmp ? 'dir-budget-hard-tmp' : 'dir-budget-hard')) { total -= f.size; removedFiles.add(f.file); }
    }
    files = files.filter((f) => !removedFiles.has(f.file));
    tmpFiles = tmpFiles.filter((f) => !removedFiles.has(f.file));
  }
  const remain = [...files, ...tmpFiles];
  return { removed, skipped, bytes: remain.reduce((a, f) => a + f.size, 0), count: files.length };
}

export function cleanupDiagnostics(opts = {}) {
  const run = () => {
    let release = null;
    let locked = false;
    try {
      release = acquireFileLock({
        lockPath: LOCK, label: 'diagnostics.lock', timeoutMs: 3000, retryMs: 25, staleMs: 10000, deadPidTakeover: true,
        log: () => {}, timeoutMessage: 'diagnostics-lock-busy',
      });
      locked = true;
    } catch (e) {
      stats.diagLockFailures++;
      logLine({ action: 'diag-capacity-degraded', taskId: '', reason: 'diag-lock-failed', error: clipText(e && e.message, 160) });
      return { ok: false, locked: false, bytes: diagnosticsBytes(DIR), removed: [], skipped: 0 };
    }
    try {
      const r = cleanupDiagnosticsUnlocked({ dir: DIR, ...opts });
      if (r.skipped) stats.diagCleanupSkipped += r.skipped;
      return { ok: true, locked, ...r };
    } catch (e) {
      stats.diagCleanupSkipped++;
      logLine({ action: 'diag-capacity-degraded', taskId: '', reason: 'diag-cleanup-failed', error: clipText(e && e.message, 160) });
      return { ok: false, locked, bytes: diagnosticsBytes(DIR), removed: [], skipped: 1 };
    } finally {
      if (locked && release) { try { release(); } catch { /* ignore */ } }
    }
  };
  const next = queue.then(run, run);
  queue = next.catch(() => {});
  return next;
}

async function writeWithLock(input) {
  let release = null;
  try {
    release = acquireFileLock({
      lockPath: LOCK, label: 'diagnostics.lock', timeoutMs: 4000, retryMs: 25, staleMs: 10000, deadPidTakeover: true,
      log: () => {}, timeoutMessage: 'diagnostics-lock-busy',
    });
  } catch (e) {
    stats.diagLockFailures++;
    const diagId = String(input.diagId || newDiagId(input.taskId));
    logLine({ action: 'diag-capacity-degraded', taskId: String(input.taskId || ''), diagId, reason: 'diag-lock-failed', error: clipText(e && e.message, 160) });
    return { ok: false, diagId, error: 'diagnostics-lock-busy' };
  }
  try {
    fs.mkdirSync(DIR, { recursive: true });
    const ev = buildDiagnosticEvent(input);
    let body = JSON.stringify(ev, null, 2) + '\n';
    let bytes = Buffer.byteLength(body, 'utf8');
    if (bytes > MAX_SNAPSHOT_BYTES) {
      // 仅保留安全字段；缩减按钮/上传摘要后仍超限则放弃写快照并降级。
      ev.page.buttonTexts = ev.page.buttonTexts.slice(0, 3);
      ev.page.uploadCards = [];
      body = JSON.stringify(ev, null, 2) + '\n';
      bytes = Buffer.byteLength(body, 'utf8');
    }
    if (bytes > MAX_SNAPSHOT_BYTES) {
      stats.diagWriteRejected++;
      logLine({ action: 'diag-capacity-degraded', taskId: ev.taskId, diagId: ev.diagId, reason: 'snapshot-oversize', bytes });
      return { ok: false, diagId: ev.diagId, error: 'snapshot-oversize' };
    }
    // 先写临时文件、fsync 后再改名；清理与写入同一把锁内，先写后清理。
    let target = path.join(DIR, safeId(ev.diagId) + '.json');
    if (fs.existsSync(target)) {
      ev.diagId = ev.diagId + '-' + Math.random().toString(36).slice(2, 6);
      ev.snapshotFile = path.relative(ROOT, path.join(DIR, safeId(ev.diagId) + '.json')).replace(/\\/g, '/');
      target = path.join(DIR, safeId(ev.diagId) + '.json');
    }
    const tmp = path.join(DIR, '.tmp-' + process.pid + '-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8));
    const fd = fs.openSync(tmp, 'w');
    try {
      fs.writeFileSync(fd, body, 'utf8');
      try { fs.fsyncSync(fd); } catch { /* fsync 失败不阻断改名，但保留原异常语义 */ }
    } finally {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
    try {
      fs.renameSync(tmp, target);
    } catch (e) {
      try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
      throw e;
    }
    try {
      const c = cleanupDiagnosticsUnlocked({ dir: DIR });
      if (c.skipped) stats.diagCleanupSkipped += c.skipped;
    } catch (ce) {
      stats.diagCleanupSkipped++;
      logLine({ action: 'diag-capacity-degraded', taskId: ev.taskId, diagId: ev.diagId, reason: 'diag-cleanup-failed', error: clipText(ce && ce.message, 160) });
    }
    return { ok: true, diagId: ev.diagId, file: target, bytes, event: ev };
  } catch (e) {
    stats.diagWriteRejected++;
    logLine({ action: 'diag-capacity-degraded', taskId: String(input.taskId || ''), reason: 'diag-write-failed', error: clipText(e && e.message, 160) });
    return { ok: false, diagId: String(input.diagId || ''), error: String(e && e.message || e).slice(0, 120) };
  } finally {
    if (release) { try { release(); } catch { /* ignore */ } }
  }
}

// 进程内排队串行 + 跨进程 diagnostics.lock；失败降级只记日志，不抛出到任务流程。
export function writeDiagnostic(input = {}) {
  const taskId = String(input.taskId || '');
  const diagId = String(input.diagId || newDiagId(taskId));
  const job = () => writeWithLock({ ...input, taskId, diagId });
  const next = queue.then(job, job);
  queue = next.catch(() => {});
  return next.catch((e) => {
    stats.diagWriteRejected++;
    logLine({ action: 'diag-capacity-degraded', taskId, diagId, reason: 'diag-queue-failed', error: clipText(e && e.message, 160) });
    return { ok: false, diagId, error: 'diagnostics-write-failed' };
  });
}

export async function waitDiagnosticsIdle() {
  try { await queue; } catch { /* ignore */ }
  return true;
}
