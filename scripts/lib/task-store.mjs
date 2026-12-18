// 0.8.8 任务台账：tasks.json 原子读写；taskId 永不复用。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { putResult, markDelivered as markCacheDelivered } from './task-result-cache.mjs';
import { acquireFileLock } from './file-lock.mjs';
import { appendJsonLog } from './log-rotate.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
let FILE = path.join(ROOT, 'output', 'tasks.json');
let LOG = path.join(ROOT, 'output', 'scheduler.log');
export function configureTaskStorage({ file = '', logFile = '' } = {}) {
  if (file) FILE = path.resolve(ROOT, file);
  if (logFile) LOG = path.resolve(ROOT, logFile);
}
function lockFile() { return FILE + '.lock'; }

function logEvent(event) {
  try {
    appendJsonLog(LOG, event, { rootDir: path.dirname(LOG) });
  } catch { /* ignore */ }
}
let chain = Promise.resolve();
let BOOT_RECOVERED = false;

function readUnsafe() {
  try {
    const d = JSON.parse(fs.readFileSync(FILE, 'utf8').replace(/^\uFEFF/, ''));
    if (!d || typeof d !== 'object' || !d.tasks || typeof d.tasks !== 'object' || Array.isArray(d.tasks)) {
      throw new Error('tasks-read-failed：tasks 字段缺失或非法');
    }
    return d;
  } catch (e) {
    if (e && e.code === 'ENOENT') return { version: 1, tasks: {} };
    throw new Error('tasks-read-failed：' + String((e && e.message) || e));
  }
}

function writeUnsafe(data) {
  fs.mkdirSync(path.dirname(FILE), { recursive: true });
  try { if (fs.existsSync(FILE)) fs.copyFileSync(FILE, FILE + '.bak'); } catch { /* ignore */ }
  const tmp = FILE + '.' + process.pid + '.' + Date.now() + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', 'utf8');
  let renamed = false;
  let lastErr = null;
  for (let i = 0; i < 6; i++) {
    try {
      fs.renameSync(tmp, FILE);
      renamed = true;
      break;
    } catch (e) {
      lastErr = e;
      const code = String((e && e.code) || '');
      if (!['EPERM', 'EACCES', 'EBUSY', 'ENOENT'].includes(code)) break;
      try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 40); }
      catch { const end = Date.now() + 40; while (Date.now() < end) { /* spin */ } }
    }
  }
  if (!renamed) {
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    throw lastErr || new Error('tasks.json 写入重命名失败');
  }
}

export function readTasks() { return readUnsafe(); }

export function mutateTasks(fn) {
  const run = () => {
    const lf = lockFile();
    const release = acquireFileLock({
      lockPath: lf,
      label: 'tasks.json',
      timeoutMs: 2000,
      retryMs: 100,
      staleMs: 10000,
      deadPidTakeover: false,
      log: logEvent,
      timeoutMessage: 'lock-busy：tasks.json 写入锁获取失败',
      busyReason: 'tasks.json.lock 获取失败',
    });
    try {
      const data = readUnsafe();
      const result = fn(data);
      writeUnsafe(data);
      return result;
    } finally { release(); }
  };
  const next = chain.then(run, run);
  chain = next.catch(() => {});
  return next;
}

export function newTaskId() {
  return 'task-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);
}

export const TASK_STATES = ['queued', 'running', 'done', 'failed', 'timeout', 'canceled', 'abandoned'];
export const TERMINAL_STATES = ['done', 'failed', 'timeout', 'canceled', 'abandoned'];

const ALLOWED_TRANSITIONS = {
  queued: ['running', 'failed', 'timeout', 'canceled', 'abandoned'],
  running: ['done', 'failed', 'timeout', 'canceled', 'abandoned'],
  failed: ['queued', 'abandoned'],
  timeout: ['queued', 'abandoned'],
  canceled: ['queued', 'abandoned'],
  abandoned: ['queued'],
  done: [],
};

// 0.8.9 状态机白名单：排队超时落 queued→timeout/failed；启动恢复专用迁移必须带 recovery=true。
export function validateTaskTransition(from, to, reason = '', ctx = {}) {
  const a = normalizeTaskStatus(from);
  const b = normalizeTaskStatus(to);
  const r = String(reason || '');
  const recovery = !!ctx.recovery;
  if (a === b) return 'ok';
  if (a === 'queued' && b === 'running') return 'ok';
  if (a === 'queued' && ['canceled', 'abandoned'].includes(b)) return 'ok';
  if (a === 'queued' && b === 'timeout' && ['page-budget-timeout', 'concurrency-timeout'].includes(r)) return 'ok';
  if (a === 'queued' && b === 'failed' && ['window-full', 'chrome-unavailable', 'request-file-changed', 'preflight-failed'].includes(r)) return 'ok';
  if (a === 'running' && ['done', 'failed', 'timeout', 'canceled', 'abandoned'].includes(b)) return 'ok';
  if (a === 'running' && b === 'queued' && recovery && r === 'interrupted') return 'ok';
  if (['failed', 'timeout', 'canceled'].includes(a) && b === 'queued' && r === 'retry') return 'ok';
  if (a === 'failed' && b === 'abandoned') return 'ok';
  return 'illegal';
}

export function canTransition(from, to, reason = '', ctx = {}) {
  return validateTaskTransition(from, to, reason, ctx) === 'ok';
}

export function normalizeTaskStatus(raw) {
  const s = String(raw || '').trim().toLowerCase();
  if (['killed', 'kill', 'aborted', 'abort', 'cancelled'].includes(s)) return 'canceled';
  if (['abandon', 'discarded', 'discard', 'dropped'].includes(s)) return 'abandoned';
  if (['complete', 'completed', 'success', 'succeeded'].includes(s)) return 'done';
  if (['in_progress', 'executing', 'working'].includes(s)) return 'running';
  if (['pending', 'waiting', 'received'].includes(s)) return 'queued';
  if (s === 'retried') return 'queued';
  if (['error', 'errored'].includes(s)) return 'failed';
  return TASK_STATES.includes(s) ? s : s || 'queued';
}

export function displayTaskState(task = {}, now = Date.now(), hungAfterSec = 180) {
  const status = normalizeTaskStatus(task.status);
  if (status !== 'running') return status;
  const beat = Date.parse(task.heartbeatAt || task.updatedAt || task.startedAt || task.createdAt || '') || 0;
  if (beat && now - beat > Math.max(30, Number(hungAfterSec) || 180) * 1000) return 'hung';
  return 'running';
}

export function taskAgeSec(task = {}, now = Date.now()) {
  const t = Date.parse(task.createdAt || '') || 0;
  return t ? Math.max(0, Math.round((now - t) / 1000)) : 0;
}

export function heartbeatAgeSec(task = {}, now = Date.now()) {
  const t = Date.parse(task.heartbeatAt || task.updatedAt || task.startedAt || task.createdAt || '') || 0;
  return t ? Math.max(0, Math.round((now - t) / 1000)) : 0;
}

export async function createTask(patch = {}) {
  const taskId = patch.taskId || newTaskId();
  const now = new Date().toISOString();
  const status = normalizeTaskStatus(patch.status || 'queued');
  const task = {
    taskId,
    promptId: String(patch.promptId || taskId),
    agentId: String(patch.agentId || 'default'),
    requestedAgentId: String(patch.requestedAgentId || ''),
    kind: String(patch.kind || 'ask'),
    version: String(patch.version || ''),
    batch: String(patch.batch || ''),
    title: String(patch.title || ''),
    conversationId: String(patch.conversationId || ''),
    windowId: Number(patch.windowId || 0),
    prompt: String(patch.prompt || ''),
    instruction: String(patch.instruction || ''),
    files: Array.isArray(patch.files) ? patch.files : [],
    requestFiles: Array.isArray(patch.requestFiles) ? patch.requestFiles : [],
    inputRepairs: Array.isArray(patch.inputRepairs) ? patch.inputRepairs.slice(0, 50) : [],
    status,
    phase: String(patch.phase || 'received'),
    reason: String(patch.reason || ''),
    attempt: Number(patch.attempt || 1),
    doneRequested: !!patch.doneRequested,
    doneApplyClaim: patch.doneApplyClaim && typeof patch.doneApplyClaim === 'object' ? patch.doneApplyClaim : null,
    dedupHits: Number(patch.dedupHits || 0),
    lastDedupAt: String(patch.lastDedupAt || ''),
    conversationUserCount: Number(patch.conversationUserCount || 0),
    contextUnverified: !!patch.contextUnverified,
    resultMeta: patch.resultMeta && typeof patch.resultMeta === 'object' ? patch.resultMeta : {},
    queuedAt: now,
    startedAt: status === 'running' ? now : '',
    finishedAt: ['done', 'failed', 'timeout', 'canceled', 'abandoned'].includes(status) ? now : '',
    heartbeatAt: now,
    eligibleAt: now,
    userMsgBaseline: 0,
    assistantMsgBaseline: 0,
    deliveryState: 'pending',
    availableAt: '',
    deliveredAt: '',
    lastPolledAt: '',
    pollCount: 0,
    dispatchedAt: '',
    monitor: { lastCheckAt: '', pageState: 'missing', answerState: 'none', unknownSince: null, pageMissingTicks: 0, resumeAttempts: 0, lastError: '' },
    createdAt: now,
    updatedAt: now,
    result: String(patch.result || ''),
    lateResult: String(patch.lateResult || ''),
    error: String(patch.error || ''),
  };
  let created = true;
  await mutateTasks((d) => {
    const existing = d.tasks[taskId];
    if (existing) {
      created = false;
      // 0.8.9 幂等：只补字段，不重置状态/结果/创建时间，避免同步→异步重复建任务。
      const merge = {};
      for (const k of ['prompt', 'instruction', 'files', 'version', 'batch', 'title', 'agentId', 'requestedAgentId', 'inputRepairs', 'kind', 'attempt']) {
        if (patch[k] !== undefined) merge[k] = task[k];
      }
      // queued 状态允许补 reason/queue-wait，保证 gate 满排队崩溃后 resume 过滤能命中。
      if (normalizeTaskStatus(existing.status) === 'queued') {
        if (patch.reason !== undefined && !existing.reason) merge.reason = task.reason;
        if (patch.phase !== undefined && (!existing.phase || existing.phase === 'received')) merge.phase = task.phase;
      }
      Object.assign(existing, merge, { updatedAt: now });
      return;
    }
    d.tasks[taskId] = task;
  });
  logEvent({ taskId, agentId: task.agentId, status: task.status, phase: task.phase, version: task.version, batch: task.batch, action: created ? 'create' : 'create-idempotent' });
  if (String(task.result || '').trim()) { try { putResult(task); } catch { /* ignore */ } }
  return created ? task : (getTask(taskId) || task);
}

// 0.8.9 哈希幂等建任务：done 且未过期 → 回放；queued/running → 挂载；否则新建。
export async function createTaskDedup(patch = {}, { requestHash = '', ttlSec = 120, allowDone = true } = {}) {
  const taskId = patch.taskId || newTaskId();
  const now = new Date().toISOString();
  const status = normalizeTaskStatus(patch.status || 'queued');
  const task = {
    taskId,
    promptId: String(patch.promptId || taskId),
    agentId: String(patch.agentId || 'default'),
    requestedAgentId: String(patch.requestedAgentId || ''),
    kind: String(patch.kind || 'ask'),
    version: String(patch.version || ''),
    batch: String(patch.batch || ''),
    title: String(patch.title || ''),
    conversationId: String(patch.conversationId || ''),
    windowId: Number(patch.windowId || 0),
    prompt: String(patch.prompt || ''),
    instruction: String(patch.instruction || ''),
    files: Array.isArray(patch.files) ? patch.files : [],
    requestFiles: Array.isArray(patch.requestFiles) ? patch.requestFiles : [],
    inputRepairs: Array.isArray(patch.inputRepairs) ? patch.inputRepairs.slice(0, 50) : [],
    status,
    phase: String(patch.phase || 'received'),
    reason: String(patch.reason || ''),
    attempt: Number(patch.attempt || 1),
    requestHash: String(requestHash || ''),
    dedupHits: 0,
    doneRequested: !!patch.doneRequested,
    doneApplyClaim: null,
    lastDedupAt: '',
    conversationUserCount: 0,
    contextUnverified: false,
    resultMeta: {},
    queuedAt: now,
    startedAt: status === 'running' ? now : '',
    finishedAt: ['done', 'failed', 'timeout', 'canceled', 'abandoned'].includes(status) ? now : '',
    heartbeatAt: now,
    eligibleAt: now,
    userMsgBaseline: 0,
    assistantMsgBaseline: 0,
    deliveryState: 'pending',
    availableAt: '',
    deliveredAt: '',
    lastPolledAt: '',
    pollCount: 0,
    dispatchedAt: '',
    monitor: { lastCheckAt: '', pageState: 'missing', answerState: 'none', unknownSince: null, pageMissingTicks: 0, resumeAttempts: 0, lastError: '' },
    createdAt: now,
    updatedAt: now,
    result: String(patch.result || ''),
    lateResult: String(patch.lateResult || ''),
    error: String(patch.error || ''),
  };
  let result = null;
  await mutateTasks((d) => {
    if (patch.promptId) {
      const samePrompt = Object.values(d.tasks)
        .filter((t) => t && String(t.agentId || '') === task.agentId && String(t.promptId || '') === String(patch.promptId))
        .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
      const hit = samePrompt[0];
      if (hit && hit.requestHash && requestHash && hit.requestHash !== requestHash) {
        result = { task: { ...hit }, dedup: 'conflict' };
        return;
      }
    }
    if (requestHash) {
      const same = Object.values(d.tasks).filter((t) => t
        && t.requestHash === requestHash
        && String(t.agentId || '') === task.agentId
        && String(t.kind || '') === task.kind
        && String(t.version || '') === task.version
        && String(t.batch || '') === task.batch);
      const ttlMs = Math.max(0, Number(ttlSec) || 0) * 1000;
      const done = allowDone && ttlMs > 0 ? same
        .filter((t) => normalizeTaskStatus(t.status) === 'done' && String(t.result || '').trim())
        .filter((t) => {
          const at = Date.parse(t.finishedAt || t.updatedAt || '') || 0;
          return at && Date.now() - at <= ttlMs;
        })
        .sort((a, b) => String(b.finishedAt || '').localeCompare(String(a.finishedAt || '')))[0] : null;
      if (done) {
        done.dedupHits = Number(done.dedupHits || 0) + 1;
        done.lastDedupAt = now;
        result = { task: { ...done }, dedup: 'done' };
        return;
      }
      const active = same
        .filter((t) => ['queued', 'running'].includes(normalizeTaskStatus(t.status)))
        .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')))[0];
      if (active) {
        active.dedupHits = Number(active.dedupHits || 0) + 1;
        active.lastDedupAt = now;
        active.updatedAt = now;
        result = { task: { ...active }, dedup: 'active' };
        return;
      }
    }
    d.tasks[taskId] = task;
    result = { task: { ...task }, dedup: 'new' };
  });
  logEvent({
    taskId: result.task.taskId, agentId: result.task.agentId, status: result.task.status,
    phase: result.task.phase, version: result.task.version, batch: result.task.batch,
    action: 'dedup-' + result.dedup, requestHash: requestHash.slice(0, 23),
  });
  return result;
}

// 0.8.9 完成写 done：同一锁内读取 doneRequested，避免 attach 与 worker 竞态。
export async function completeTask(taskId, patch = {}) {
  let out = null;
  let needsDone = false;
  const now = new Date().toISOString();
  await mutateTasks((d) => {
    const t = d.tasks[taskId];
    if (!t) return;
    const from = normalizeTaskStatus(t.status);
    if (from === 'done' && String(t.result || '').trim()) {
      out = { ...t };
      needsDone = !!t.doneRequested;
      return;
    }
    if (!['queued', 'running', 'done'].includes(from)) { out = { ...t }; needsDone = !!t.doneRequested; return; }
    Object.assign(t, patch, {
      status: 'done', phase: String(patch.phase || 'replied'), finishedAt: now, updatedAt: now, heartbeatAt: now,
    });
    // B3：仅 done 且 result 非空才可取；空结果终态不得标记 available。
    const hasResult = !!String(t.result || '').trim();
    t.deliveryState = hasResult ? 'available' : 'expired';
    t.availableAt = now;
    needsDone = !!t.doneRequested;
    out = { ...t };
  });
  if (out) logEvent({
    taskId, agentId: out.agentId, status: out.status, phase: out.phase,
    version: out.version, batch: out.batch, action: 'complete', needsDone,
  });
  if (out && normalizeTaskStatus(out.status) === 'done' && String(out.result || '').trim()) {
    try { putResult(out); } catch { /* ignore */ }
  }
  return { task: out, needsDone };
}

export async function requestDone(taskId, done = false) {
  let needsDone = false;
  const now = new Date().toISOString();
  await mutateTasks((d) => {
    const t = d.tasks[taskId];
    if (!t) return;
    if (done) t.doneRequested = true;
    t.updatedAt = now;
    needsDone = !!done && normalizeTaskStatus(t.status) === 'done' && !!t.doneRequested;
  });
  return { needsDone };
}

export async function claimDoneApply(taskId, nonce, nowMs = Date.now()) {
  let ok = false;
  await mutateTasks((d) => {
    const t = d.tasks[taskId];
    if (!t || !t.doneRequested) return;
    const c = t.doneApplyClaim && typeof t.doneApplyClaim === 'object' ? t.doneApplyClaim : null;
    const at = c ? Date.parse(c.at || '') || 0 : 0;
    if (c && c.nonce && nowMs - at < 60000) return;
    t.doneApplyClaim = { nonce: String(nonce), at: new Date(nowMs).toISOString() };
    t.updatedAt = new Date(nowMs).toISOString();
    ok = true;
  });
  return ok;
}

export async function renewDoneClaim(taskId, nonce, nowMs = Date.now()) {
  let ok = false;
  await mutateTasks((d) => {
    const t = d.tasks[taskId];
    if (!t || !t.doneApplyClaim || t.doneApplyClaim.nonce !== nonce) return;
    t.doneApplyClaim.at = new Date(nowMs).toISOString();
    ok = true;
  });
  return ok;
}

export async function clearDoneClaim(taskId, nonce) {
  await mutateTasks((d) => {
    const t = d.tasks[taskId];
    if (!t || !t.doneApplyClaim || t.doneApplyClaim.nonce !== nonce) return;
    t.doneApplyClaim = null;
  });
}

export async function markDoneWarning(taskId, warning) {
  const now = new Date().toISOString();
  await mutateTasks((d) => {
    const t = d.tasks[taskId];
    if (!t) return;
    t.doneApplyWarning = String(warning || '');
    t.updatedAt = now;
  });
}

// 0.8.10 唯一终态入口：CAS，接受任何非终态；取消/废弃不进入可取队列。
export async function finalizeTask(taskId, status, payload = '', reason = '') {
  const TERMINAL = ['done', 'failed', 'timeout', 'canceled', 'abandoned'];
  const target = normalizeTaskStatus(status);
  if (!TERMINAL.includes(target)) throw new Error('invalid-terminal-status');
  let out = null;
  const now = new Date().toISOString();
  await mutateTasks((d) => {
    const t = d.tasks[taskId];
    if (!t) { out = { lost: true }; return; }
    if (TERMINAL.includes(normalizeTaskStatus(t.status))) { out = { lost: true }; return; }
    t.status = target;
    t.result = String(payload || '');
    t.phase = 'terminal';
    t.errorCode = target === 'done' ? '' : String(reason || '');
    if (target === 'done' && reason) t.completionReason = String(reason);
    t.finishedAt = now;
    t.updatedAt = now;
    t.heartbeatAt = now;
    if (['canceled', 'abandoned'].includes(target) || target !== 'done' || !String(payload || '').trim()) {
      t.deliveryState = 'expired';
      t.availableAt = t.availableAt || now;
    } else {
      t.deliveryState = 'available';
      t.availableAt = now;
    }
    const queued = Object.values(d.tasks)
      .filter((x) => x && String(x.agentId || '') === String(t.agentId || '') && normalizeTaskStatus(x.status) === 'queued')
      .sort((a, b) => String(a.createdAt || '').localeCompare(String(b.createdAt || '')));
    if (queued[0]) queued[0].eligibleAt = now;
    out = { ...t, ok: true };
  });
  logEvent({ taskId, action: 'terminal', status: target, reason });
  if (out && out.ok && normalizeTaskStatus(out.status) === 'done' && String(out.result || '').trim()) {
    try { putResult(out); } catch { /* ignore */ }
  }
  return out;
}

export async function markDelivered(taskId, source = 'poll') {
  const now = new Date().toISOString();
  let out = null;
  await mutateTasks((d) => {
    const t = d.tasks[taskId];
    if (!t) return;
    t.deliveryState = 'delivered';
    t.deliveredAt = t.deliveredAt || now;
    t.lastPolledAt = now;
    t.pollCount = Number(t.pollCount || 0) + 1;
    t.deliverySource = String(source || 'poll');
    out = { ...t };
  });
  // 缓存与任务台账交付状态保持一致：已有缓存条目同步 delivered；缺失则按 done 结果补建。
  if (out && String(out.status || '') === 'done' && String(out.result || '').trim()) {
    try {
      const hit = markCacheDelivered(taskId, out.deliveredAt || now);
      if (!hit) putResult(out);
    } catch { /* 缓存失败不阻断交付台账 */ }
  }
  return out;
}

export async function migrateLegacyDeliveryFields() {
  let changed = 0;
  const now = new Date().toISOString();
  await mutateTasks((d) => {
    for (const t of Object.values(d.tasks || {})) {
      if (!t) continue;
      const st = normalizeTaskStatus(t.status);
      let dirty = false;
      if (!t.eligibleAt) { t.eligibleAt = String(t.createdAt || now); dirty = true; }
      if (!t.heartbeatAt) { t.heartbeatAt = String(t.createdAt || now); dirty = true; }
      if (t.userMsgBaseline === undefined) { t.userMsgBaseline = 0; dirty = true; }
      if (t.assistantMsgBaseline === undefined) { t.assistantMsgBaseline = 0; dirty = true; }
      if (!t.monitor) { t.monitor = { lastCheckAt: '', pageState: 'missing', answerState: 'none', unknownSince: null, pageMissingTicks: 0, resumeAttempts: 0, lastError: '' }; dirty = true; }
      if (!['queued', 'running', 'done', 'failed', 'timeout', 'canceled', 'abandoned'].includes(st)) {
        t.status = (t.dispatchedAt || /sending|sent|generating|monitor|wait-reply|retrying/i.test(String(t.phase || ''))) ? 'running' : 'queued';
        dirty = true;
      }
      if (!t.deliveryState) {
        if (String(t.result || '').trim()) { t.deliveryState = 'available'; t.availableAt = String(t.doneAt || t.finishedAt || now); }
        else if (['done', 'failed', 'timeout', 'canceled', 'abandoned'].includes(normalizeTaskStatus(t.status))) { t.deliveryState = 'expired'; t.availableAt = String(t.finishedAt || now); }
        else { t.deliveryState = 'pending'; }
        dirty = true;
      }
      if (dirty) { t.updatedAt = now; changed++; }
    }
  });
  return changed;
}

export async function updateTask(taskId, patch = {}, options = {}) {
  let out = null;
  let prev = '';
  let late = false;
  const now = new Date().toISOString();
  await mutateTasks((d) => {
    const t = d.tasks[taskId];
    if (!t) return;
    prev = t.status;
    const next = { ...patch };
    if (next.status !== undefined) next.status = normalizeTaskStatus(next.status);
    const from = normalizeTaskStatus(t.status);
    if (next.status && next.status !== from) {
      const terminalDone = options.allowTerminalDone && ['canceled', 'abandoned', 'timeout', 'failed'].includes(from) && next.status === 'done';
      if (['canceled', 'abandoned', 'timeout', 'failed'].includes(from) && next.status === 'done' && !terminalDone) {
        t.lateResult = String(patch.result || '');
        t.phase = 'late-reply';
        t.updatedAt = now;
        t.heartbeatAt = now;
        late = true;
        out = { ...t };
        return;
      }
      if (!terminalDone) {
        const verdict = validateTaskTransition(from, next.status, patch.reason, { recovery: !!options.recovery });
        if (verdict !== 'ok') {
          logEvent({ taskId, agentId: t.agentId, from, to: next.status, reason: String(patch.reason || ''), action: 'illegal-transition' });
          throw new Error(`illegal-transition：${from} → ${next.status}`);
        }
      }
      if (next.status === 'queued') { t.queuedAt = now; t.eligibleAt = now; }
      if (next.status === 'running') t.startedAt = now;
      t.finishedAt = ['done', 'failed', 'timeout', 'canceled', 'abandoned'].includes(next.status) ? now : '';
    }
    const onlyMonitor = Object.keys(next).length > 0 && Object.keys(next).every((k) => k === 'monitor' || k === 'phase');
    Object.assign(t, next, { updatedAt: now, heartbeatAt: onlyMonitor && t.heartbeatAt ? t.heartbeatAt : now });
    if (t.status === 'running' && !t.startedAt) t.startedAt = now;
    if (['done', 'failed', 'timeout', 'canceled', 'abandoned'].includes(t.status)) t.finishedAt = t.finishedAt || now;
    out = { ...t };
  });
  if (out) logEvent({
    taskId,
    agentId: out.agentId,
    status: out.status,
    phase: out.phase,
    version: out.version,
    batch: out.batch,
    action: late ? 'late-reply' : (prev !== out.status ? 'transition' : 'update'),
    from: prev,
    reason: out.reason || '',
    error: out.error,
  });
  if (out && normalizeTaskStatus(out.status) === 'done' && String(out.result || '').trim()) { try { putResult(out); } catch { /* ignore */ } }
  return out;
}

export async function touchTask(taskId) {
  const now = new Date().toISOString();
  await mutateTasks((d) => {
    const t = d.tasks[taskId];
    if (!t) return;
    t.heartbeatAt = now;
    t.updatedAt = now;
  });
}

export function getTask(taskId) {
  return readUnsafe().tasks[String(taskId || '')] || null;
}

export function findTaskByPrompt(promptId, agentId = '') {
  if (!promptId) return null;
  const id = String(agentId || '');
  const list = Object.values(readUnsafe().tasks)
    .filter((t) => t && t.promptId === promptId)
    .filter((t) => !id || String(t.agentId || '') === id)
    .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
  return list[0] || null;
}

export function latestTaskForAgent(agentId) {
  const id = String(agentId || '');
  if (!id) return null;
  const list = Object.values(readUnsafe().tasks).filter((t) => String(t.agentId || '') === id);
  const withResult = list.filter((t) => String(t.result || '').trim());
  const pool = withResult.length ? withResult : list;
  return pool.sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')))[0] || null;
}

export function recentTaskResults({ agentId = '', maxAgeSec = 900, limit = 50 } = {}) {
  const now = Date.now();
  const ttl = Math.max(0, Number(maxAgeSec) || 900) * 1000;
  const id = String(agentId || '');
  return Object.values(readUnsafe().tasks)
    .filter((t) => String(t.result || '').trim())
    .filter((t) => !id || String(t.agentId || '') === id)
    .filter((t) => {
      const ts = Date.parse(t.updatedAt || t.finishedAt || t.createdAt || '') || 0;
      return ts && now - ts <= ttl;
    })
    .sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')))
    .slice(0, Math.max(1, Number(limit) || 50));
}

export async function recoverInterruptedTasks() {
  if (BOOT_RECOVERED) return [];
  BOOT_RECOVERED = true;
  const recovered = [];
  const now = new Date().toISOString();
  await mutateTasks((d) => {
    for (const t of Object.values(d.tasks)) {
      if (!t) continue;
      const st = normalizeTaskStatus(t.status);
      if (st === 'queued') {
        // 服务重启时仍处于 queued 的任务没有 worker，必须标记恢复，否则会永久卡在 queued。
        if (!t.reason) {
          t.reason = 'interrupted';
          t.resumePhase = String(t.phase || '');
          t.recoveredAt = now;
          recovered.push(t.taskId);
        }
        t.queuedAt = now;
        t.eligibleAt = now;
        t.updatedAt = now;
        t.heartbeatAt = now;
        continue;
      }
      if (st !== 'running') continue;
      const phase = String(t.phase || '');
      const cid = String(t.cid || t.conversationId || '');
      if (/sending|sent|generating|monitor|wait-reply|retrying|recover-wait/i.test(phase)) {
        if (cid && !/^sending$/i.test(phase)) {
          // 0.9.0 P0：已发送且有 cid 的任务重启后不再放弃，改 recover-wait 由收集 worker 按 cid 重开取回（不重发）。
          t.status = 'running';
          t.phase = 'recover-wait';
          t.reason = 'interrupted';
          t.resumePhase = /^recover-wait$/i.test(phase) ? String(t.resumePhase || 'sent') : phase;
          t.error = '';
          t.heartbeatAt = now;
          t.updatedAt = now;
          t.monitor = {
            ...(t.monitor || {}),
            unknownSince: null,
            recoveredAt: now,
            pageMissingTicks: 0,
            lastRecoverError: '',
          };
        } else {
          t.status = 'timeout';
          t.phase = 'timeout';
          t.reason = 'resume-uncertain';
          t.error = '进程重启：原 attempt 可能已发送，禁止重发；请用户本人确认会话';
          t.deliveryState = 'expired';
          t.expiredAt = now;
          t.finishedAt = now;
        }
      } else {
        t.resumePhase = phase;
        t.status = 'queued';
        t.phase = 'queued';
        t.reason = 'interrupted';
        t.startedAt = '';
        t.finishedAt = '';
        t.queuedAt = now;
        t.eligibleAt = now;
      }
      t.updatedAt = now;
      t.heartbeatAt = now;
      recovered.push(t.taskId);
    }
  });
  for (const id of recovered) logEvent({ taskId: id, action: 'recover-interrupted', reason: 'startup' });
  return recovered;
}

export async function reconcileOrphansAtStart() {
  return recoverInterruptedTasks();
}

export async function scanOrphansPeriodic({ localTasks = [], heartbeatPeriodMs = 30000, now = Date.now() } = {}) {
  const local = new Set(localTasks || []);
  const list = Object.values(readUnsafe().tasks).filter((t) => {
    if (normalizeTaskStatus(t.status) !== 'running') return false;
    if (local.has(t.taskId)) return false;
    return heartbeatAgeSec(t, now) * 1000 > 2 * Math.max(1000, Number(heartbeatPeriodMs) || 30000);
  });
  const out = [];
  for (const t of list) {
    try {
      await updateTask(t.taskId, {
        status: 'failed', phase: 'failed', reason: 'orphan', error: '周期孤儿扫描：无 worker 心跳',
      }, { recovery: true });
      out.push(t.taskId);
    } catch { /* ignore */ }
  }
  return out;
}

export function pruneTasks(days = 7) {
  const cutoff = Date.now() - days * 24 * 3600 * 1000;
  return mutateTasks((d) => {
    for (const [id, t] of Object.entries(d.tasks)) {
      if (!['done', 'failed', 'timeout', 'canceled', 'abandoned'].includes(normalizeTaskStatus(t.status))) continue;
      const ts = Date.parse(t.finishedAt || t.updatedAt || t.createdAt || '') || 0;
      if (ts && ts < cutoff) delete d.tasks[id];
    }
  });
}
