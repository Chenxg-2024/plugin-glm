// 0.8.8 任务台账：tasks.json 原子读写；taskId 永不复用。
// 0.10.1：新增 blocked/retrying 状态机、租约 CAS、优先级/重发/诊断字段与 schemaVersion:2。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { putResult, markDelivered as markCacheDelivered } from './task-result-cache.mjs';
import { acquireFileLock } from './file-lock.mjs';
import { appendJsonLog, redactText } from './log-rotate.mjs';
import { initialAutoRecovery, normalizeAutoRecovery, onBlocked as onRecoveryBlocked, normalizeLegacyErrorCode, exhaustedNextAction, autoRecoverySummary, rearmForUser, rearmForExternalChange } from './auto-recovery.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
let FILE = path.join(ROOT, 'output', 'tasks.json');
let LOG = path.join(ROOT, 'output', 'scheduler.log');
export const TASK_SCHEMA_VERSION = 2;
// 0.10.1：进程内解析缓存（mtimeMs+ctimeMs+size；不依赖 Windows ino）。外部直改且 size/mtime/ctime 均不变时
// 无法察觉——提供 configureTaskStorage({cache:false}) 关闭或 invalidateTaskCache() 手动失效。
let CACHE_ENABLED = true;
let CACHE = { sig: '', data: null };
let CACHE_REV = 1;
let READ_CACHE_STATS = { hits: 0, misses: 0, parses: 0 };
export function taskCacheRevision() { return CACHE_REV; }
let DIR_READY = false;
let BAK_READY = false;
export function configureTaskStorage({ file = '', logFile = '', cache = undefined } = {}) {
  if (file) FILE = path.resolve(ROOT, file);
  if (logFile) LOG = path.resolve(ROOT, logFile);
  if (cache !== undefined) CACHE_ENABLED = cache !== false;
  invalidateTaskCache();
  BOOT_RECOVERED = false;
}
export function invalidateTaskCache() { CACHE = { sig: '', data: null }; CACHE_REV++; }
export function cacheTaskStorage(enabled = true) { CACHE_ENABLED = enabled !== false; invalidateTaskCache(); }
export function taskCacheStats() { return { enabled: CACHE_ENABLED, ...READ_CACHE_STATS }; }
function fileSig() {
  try {
    const st = fs.statSync(FILE);
    return 'f:' + st.size + ':' + st.mtimeMs + ':' + st.ctimeMs;
  } catch (e) {
    if (e && e.code === 'ENOENT') return 'missing';
    return 'err:' + String((e && e.code) || 'stat');
  }
}
export function taskStoragePath() { return FILE; }
function lockFile() { return FILE + '.lock'; }

// 启动自愈：仅清理死 pid/损坏/本进程残留的 tasks.json.lock；存活其他进程的锁保留。
export function healTaskStorageLockOnStartup(lockPath = lockFile()) {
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

function logEvent(event) {
  try {
    appendJsonLog(LOG, event, { rootDir: path.dirname(LOG) });
  } catch { /* ignore */ }
}
let chain = Promise.resolve();
let BOOT_RECOVERED = false;

function readRaw() {
  try {
    let text = fs.readFileSync(FILE, 'utf8');
    if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1);
    const d = JSON.parse(text);
    if (!d || typeof d !== 'object' || !d.tasks || typeof d.tasks !== 'object' || Array.isArray(d.tasks)) {
      throw new Error('tasks-read-failed：tasks 字段缺失或非法');
    }
    if (!d.schemaVersion) d.schemaVersion = 1;
    READ_CACHE_STATS.parses++;
    return d;
  } catch (e) {
    if (e && e.code === 'ENOENT') return { version: 1, schemaVersion: TASK_SCHEMA_VERSION, tasks: {} };
    throw new Error('tasks-read-failed：' + String((e && e.message) || e));
  }
}

function readUnsafe() {
  const sig = fileSig();
  if (CACHE_ENABLED && CACHE.data && CACHE.sig === sig) {
    READ_CACHE_STATS.hits++;
    return CACHE.data;
  }
  if (CACHE_ENABLED) READ_CACHE_STATS.misses++;
  const data = readRaw();
  if (CACHE_ENABLED && sig !== 'missing' && !sig.startsWith('err:')) CACHE = { sig: fileSig(), data };
  else if (CACHE_ENABLED && sig === 'missing') CACHE = { sig: 'missing', data };
  else CACHE = { sig: '', data: null };
  CACHE_REV++;
  return data;
}

function writeUnsafe(data) {
  if (!DIR_READY) { fs.mkdirSync(path.dirname(FILE), { recursive: true }); DIR_READY = true; }
  data.schemaVersion = TASK_SCHEMA_VERSION;
  // 备份仅在缺失时生成（原子写+rename 为一致性主保障；避免每次写盘都复制 5MB .bak）。
  try { if (!BAK_READY && fs.existsSync(FILE) && !fs.existsSync(FILE + '.bak')) { fs.copyFileSync(FILE, FILE + '.bak'); BAK_READY = true; } } catch { /* ignore */ }
  const tmp = FILE + '.' + process.pid + '.' + Date.now() + '.tmp';
  // 0.10.1：紧凑 JSON 写盘（避免 pretty 空白与额外字符串拼接拷贝）。
  fs.writeFileSync(tmp, JSON.stringify(data), 'utf8');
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
    CACHE = { sig: '', data: null };
    throw lastErr || new Error('tasks.json 写入重命名失败');
  }
  if (CACHE_ENABLED) CACHE = { sig: fileSig(), data };
  else CACHE = { sig: '', data: null };
  CACHE_REV++;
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
      // 0.10.1：写路径优先复用与磁盘 sig 一致的缓存对象（避免每次写盘重复 read+parse 5MB）；
      // 任何异常/校验失败在 catch 清空缓存（磁盘未被污染，下次重读原始文件恢复）。
      const sigBefore = CACHE_ENABLED ? fileSig() : '';
      const data = (CACHE_ENABLED && CACHE.data && CACHE.sig === sigBefore) ? CACHE.data : readRaw();
      const result = fn(data);
      if (result && result.__noWrite === true) {
        if (CACHE_ENABLED) CACHE = { sig: fileSig(), data };
        return result;
      }
      writeUnsafe(data);
      return result;
    } catch (e) {
      CACHE = { sig: '', data: null };
      CACHE_REV++;
      throw e;
    } finally { release(); }
  };
  const next = chain.then(run, run);
  chain = next.catch(() => {});
  return next;
}

export function newTaskId() {
  return 'task-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);
}

export const TASK_STATES = ['queued', 'running', 'suspended', 'blocked', 'done', 'failed', 'timeout', 'canceled', 'abandoned'];
export const TERMINAL_STATES = ['done', 'failed', 'timeout', 'canceled', 'abandoned'];
export const NON_SUCCESS_TERMINAL_STATES = ['failed', 'timeout', 'canceled', 'abandoned'];

// §4.2 状态-允许阶段对应表（R3c）。非法组合拒绝写入并记 invalid-state-phase。
export const PHASE_BY_STATUS = {
  queued: ['received', 'queued', 'awaiting-duplicate-decision', 'page-wait', 'rebind-requeue'],
  running: ['claimed', 'preparing', 'uploading', 'sending', 'sent', 'generating', 'waiting_answer', 'retrying', 'recovering_page', 'recover-wait', 'answer_stopped', 'queue-wait', 'page-wait'],
  suspended: ['suspended'],
  blocked: ['blocked_login', 'blocked_model', 'blocked_runtime', 'blocked_page-interference', 'blocked_rebuild_breaker'],
  done: ['completed'],
  timeout: ['timeout'],
  canceled: ['canceled'],
  failed: ['failed'],
  abandoned: ['abandoned'],
};

export function validateStatePhase(status, phase) {
  const st = normalizeTaskStatus(status);
  const allowed = PHASE_BY_STATUS[st] || [];
  return allowed.includes(String(phase || ''));
}

function defaultPhaseForStatus(status) {
  const st = normalizeTaskStatus(status);
  if (st === 'queued') return 'received';
  if (st === 'running') return 'claimed';
  if (st === 'suspended') return 'suspended';
  if (st === 'blocked') return 'blocked_runtime';
  if (st === 'done') return 'completed';
  if (st === 'canceled') return 'canceled';
  return st;
}

// 旧任务/旧调用的历史 phase 归一化（只用于读取迁移；新写入必须严格符合 PHASE_BY_STATUS）。
export function normalizeLegacyPhase(status, phase) {
  const st = normalizeTaskStatus(status);
  const p = String(phase || '').trim();
  if (validateStatePhase(st, p)) return p;
  if (st === 'done') return 'completed';
  if (st === 'timeout') return 'timeout';
  if (st === 'failed') return 'failed';
  if (st === 'canceled') return 'canceled';
  if (st === 'abandoned') return 'abandoned';
  if (st === 'blocked') {
    if (/login/i.test(p)) return 'blocked_login';
    if (/model/i.test(p)) return 'blocked_model';
    if (/interfer/i.test(p)) return 'blocked_page-interference';
    return 'blocked_runtime';
  }
  if (st === 'queued') {
    if (p === 'awaiting-duplicate-decision') return p;
    if (p === 'received') return 'received';
    return 'queued';
  }
  if (st === 'running') {
    if (/sending/i.test(p)) return 'sending';
    if (/upload/i.test(p)) return 'uploading';
    if (/prepar/i.test(p)) return 'preparing';
    if (/recover/i.test(p)) return 'recovering_page';
    if (/retry/i.test(p)) return 'retrying';
    if (/sent/i.test(p)) return 'sent';
    if (/generat|answer|replied|monitor|wait/i.test(p)) return 'waiting_answer';
    if (/queue/i.test(p)) return 'queue-wait';
    return 'claimed';
  }
  return defaultPhaseForStatus(st);
}

export function validateTaskTransition(from, to, reason = '', ctx = {}) {
  const a = normalizeTaskStatus(from);
  const b = normalizeTaskStatus(to);
  const r = String(reason || '');
  const recovery = !!ctx.recovery;
  if (a === b) return 'ok';
  if (a === 'queued' && b === 'running') return 'ok';
  if (a === 'queued' && ['canceled', 'abandoned'].includes(b)) return 'ok';
  if (a === 'queued' && b === 'blocked') return 'ok';
  if (a === 'queued' && b === 'timeout' && ['page-budget-timeout', 'concurrency-timeout', 'hard-timeout'].includes(r)) return 'ok';
  if (a === 'queued' && b === 'failed' && ['window-full', 'chrome-unavailable', 'request-file-changed', 'preflight-failed', 'no-content', 'glm-unavailable'].includes(r)) return 'ok';
  if (a === 'running' && ['done', 'failed', 'timeout', 'canceled', 'abandoned', 'blocked'].includes(b)) return 'ok';
  if (a === 'running' && b === 'queued' && recovery && ['interrupted', 'retry', 'requeue'].includes(r)) return 'ok';
  if (a === 'blocked' && ['running', 'queued', 'canceled', 'abandoned', 'failed', 'timeout', 'done'].includes(b)) return 'ok';
  if (['failed', 'timeout'].includes(a) && b === 'queued' && r === 'retry') return 'ok';
  if (a === 'failed' && b === 'abandoned') return 'ok';
  if (['queued', 'running', 'blocked'].includes(a) && b === 'suspended') return 'ok';
  if (a === 'suspended' && ['queued', 'canceled', 'timeout'].includes(b)) return 'ok';
  if (a === 'suspended' && b === 'failed' && ['suspended-corrupt', 'invalid-state'].includes(r)) return 'ok';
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
  if (s === 'block') return 'blocked';
  return TASK_STATES.includes(s) ? s : 'queued';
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

function normalizePriority(v, fallback = 0) {
  const n = Number(v);
  if (!Number.isInteger(n)) return fallback;
  return Math.max(0, Math.min(9, n));
}

function buildTask(patch = {}, taskIdArg = '') {
  const taskId = taskIdArg || patch.taskId || newTaskId();
  const now = new Date().toISOString();
  const status = normalizeTaskStatus(patch.status || 'queued');
  const rawPhase = patch.phase === undefined ? defaultPhaseForStatus(status) : String(patch.phase || '');
  const phase = validateStatePhase(status, rawPhase) ? rawPhase : normalizeLegacyPhase(status, rawPhase);
  const userMsgBaseline = Number(patch.userMsgBaseline || 0);
  const assistantMsgBaseline = Number(patch.assistantMsgBaseline || 0);
  const latest = patch.latestBaseline && typeof patch.latestBaseline === 'object'
    ? { ...patch.latestBaseline }
    : { userMsgBaseline, assistantMsgBaseline };
  const task = {
    taskId,
    promptId: String(patch.promptId || taskId),
    agentId: String(patch.agentId || 'default'),
    requestedAgentId: String(patch.requestedAgentId || ''),
    root: String(patch.root || ''),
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
    fileDigests: Array.isArray(patch.fileDigests) ? patch.fileDigests : [],
    inputRepairs: Array.isArray(patch.inputRepairs) ? patch.inputRepairs.slice(0, 50) : [],
    status,
    phase,
    reason: String(patch.reason || ''),
    errorCode: normalizeLegacyErrorCode(patch.errorCode),
    attempt: Number(patch.attempt || 1),
    retryAttempts: Number(patch.retryAttempts || 0),
    doneRequested: !!patch.doneRequested,
    doneApplyClaim: patch.doneApplyClaim && typeof patch.doneApplyClaim === 'object' ? patch.doneApplyClaim : null,
    allowExternal: !!patch.allowExternal,
    timeoutSec: Math.max(0, Number(patch.timeoutSec) || 0),
    isolate: !!patch.isolate,
    resultPayload: patch.resultPayload && typeof patch.resultPayload === 'object' ? patch.resultPayload : null,
    dedupHits: Number(patch.dedupHits || 0),
    lastDedupAt: String(patch.lastDedupAt || ''),
    conversationUserCount: Number(patch.conversationUserCount || 0),
    contextUnverified: !!patch.contextUnverified,
    resultMeta: patch.resultMeta && typeof patch.resultMeta === 'object' ? patch.resultMeta : {},
    queuedAt: String(patch.queuedAt || now),
    startedAt: status === 'running' ? String(patch.startedAt || now) : String(patch.startedAt || ''),
    finishedAt: TERMINAL_STATES.includes(status) ? String(patch.finishedAt || now) : '',
    heartbeatAt: String(patch.heartbeatAt || now),
    eligibleAt: String(patch.eligibleAt || now),
    userMsgBaseline,
    assistantMsgBaseline,
    latestBaseline: latest,
    resendCount: Number(patch.resendCount || 0),
    resendHistory: Array.isArray(patch.resendHistory) ? patch.resendHistory.slice(-50) : [],
    priority: normalizePriority(patch.priority, 0),
    effectivePriority: normalizePriority(patch.effectivePriority, normalizePriority(patch.priority, 0)),
    lease: patch.lease && typeof patch.lease === 'object' ? patch.lease : null,
    resumePhase: String(patch.resumePhase || ''),
    resumeUncertain: !!patch.resumeUncertain,
    resumeConfirmed: !!patch.resumeConfirmed,
    resumeConfirmedBy: String(patch.resumeConfirmedBy || ''),
    blockedAt: String(patch.blockedAt || ''),
    hardTimeoutSec: Math.max(0, Number(patch.hardTimeoutSec) || 0),
    duplicateOf: String(patch.duplicateOf || ''),
    duplicatePolicy: ['reuse', 'ask', 'new'].includes(String(patch.duplicatePolicy || '')) ? String(patch.duplicatePolicy) : 'reuse',
    duplicateCandidates: Array.isArray(patch.duplicateCandidates) ? patch.duplicateCandidates.slice(0, 10) : [],
    targetTaskId: String(patch.targetTaskId || ''),
    mergedInto: String(patch.mergedInto || ''),
    nextAction: String(patch.nextAction || ''),
    diagnostics: patch.diagnostics && typeof patch.diagnostics === 'object' ? patch.diagnostics : {},
    lastRecoveryAction: String(patch.lastRecoveryAction || ''),
    deliveryState: String(patch.deliveryState || 'pending'),
    availableAt: String(patch.availableAt || ''),
    deliveredAt: String(patch.deliveredAt || ''),
    lastPolledAt: String(patch.lastPolledAt || ''),
    pollCount: Number(patch.pollCount || 0),
    dispatchedAt: String(patch.dispatchedAt || ''),
    monitor: patch.monitor && typeof patch.monitor === 'object'
      ? patch.monitor
      : { lastCheckAt: '', pageState: 'missing', answerState: 'none', unknownSince: null, pageMissingTicks: 0, resumeAttempts: 0, lastError: '' },
    createdAt: String(patch.createdAt || now),
    updatedAt: String(patch.updatedAt || now),
    result: String(patch.result || ''),
    lateResult: String(patch.lateResult || ''),
    lateReplyAt: String(patch.lateReplyAt || ''),
    error: String(patch.error || ''),
    // 0.10.1 P1-1：发送提交正向标记（在 startPrompt 前落盘）；sending 且无该标记/无 sendBinding/无审计发送事件才视为肯定未发送。
    sendSubmitAt: String(patch.sendSubmitAt || ''),
    progress: patch.progress && typeof patch.progress === 'object' ? patch.progress : { stage: 'received', updatedAt: now },
    upload: patch.upload && typeof patch.upload === 'object' ? patch.upload : null,
    autoRecovery: normalizeAutoRecovery(patch.autoRecovery),
    recoveryHistory: Array.isArray(patch.recoveryHistory) ? patch.recoveryHistory.slice(-20) : [],
    recentEvents: Array.isArray(patch.recentEvents) ? patch.recentEvents.slice(-10) : [],
    sendBinding: patch.sendBinding && typeof patch.sendBinding === 'object' ? patch.sendBinding : null,
    rebindCount: Number(patch.rebindCount || 0),
    rebindHistory: Array.isArray(patch.rebindHistory) ? patch.rebindHistory.slice(-20) : [],
    chainId: String(patch.chainId || taskId),
    // 0.12.0 Provider 解耦字段（旧任务/旧配置默认 GLM + sticky 兼容 r2 行为）
    providerId: String(patch.providerId || 'glm'),
    providerModel: String(patch.providerModel || ''),
    providerThinking: String(patch.providerThinking || ''),
    providerWorkMode: String(patch.providerWorkMode || ''),
    memoryPolicy: String(patch.memoryPolicy || 'sticky'),
    providerPlan: patch.providerPlan && typeof patch.providerPlan === 'object' ? patch.providerPlan : null,
    providerConfigSnapshot: patch.providerConfigSnapshot && typeof patch.providerConfigSnapshot === 'object' ? patch.providerConfigSnapshot : null,
    providerHistory: Array.isArray(patch.providerHistory) ? patch.providerHistory.slice(-20) : [],
    attemptId: String(patch.attemptId || ''),
    epoch: Math.max(1, Number(patch.epoch) || 1),
    providerWebMemory: String(patch.providerWebMemory || ''),
    imageBlockPolicy: patch.imageBlockPolicy && typeof patch.imageBlockPolicy === 'object' ? patch.imageBlockPolicy : null,
    cancelSource: String(patch.cancelSource || ''),
    cancelEvidence: String(patch.cancelEvidence || ''),
    suspendReason: String(patch.suspendReason || ''),
    suspendedAt: String(patch.suspendedAt || ''),
    suspendExpiresAt: String(patch.suspendExpiresAt || ''),
    resumeCount: Number(patch.resumeCount || 0),
    resumeHistory: Array.isArray(patch.resumeHistory) ? patch.resumeHistory.slice(-20) : [],
    draft: String(patch.draft || ''),
    lastProgress: patch.lastProgress && typeof patch.lastProgress === 'object' ? patch.lastProgress : null,
    resumedFromSuspend: !!patch.resumedFromSuspend,
    rebindExempt: !!patch.rebindExempt,
    rebindProbe: !!patch.rebindProbe,
  };
  if (String(patch.requestHash || '')) task.requestHash = String(patch.requestHash);
  if (TERMINAL_STATES.includes(status)) {
    task.finishedAt = task.finishedAt || now;
    if (status !== 'done') task.deliveryState = String(patch.deliveryState || 'expired');
  }
  return task;
}

export async function createTask(patch = {}) {
  const task = buildTask(patch);
  const taskId = task.taskId;
  const status = task.status;
  const now = new Date().toISOString();
  let created = true;
  await mutateTasks((d) => {
    const existing = d.tasks[taskId];
    if (existing) {
      created = false;
      // 0.8.9 幂等：只补字段，不重置状态/结果/创建时间，避免同步→异步重复建任务。
      const merge = {};
      for (const k of ['prompt', 'instruction', 'files', 'requestFiles', 'fileDigests', 'version', 'batch', 'title', 'agentId', 'requestedAgentId', 'inputRepairs', 'kind', 'attempt', 'requestHash', 'priority', 'hardTimeoutSec', 'duplicateOf', 'duplicatePolicy']) {
        if (patch[k] !== undefined) merge[k] = task[k];
      }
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
  return created ? { ...task } : (getTask(taskId) || { ...task });
}

// 0.8.9 哈希幂等建任务：done 且未过期 → 回放；queued/running/blocked → 挂载；否则新建。
export async function createTaskDedup(patch = {}, { requestHash = '', ttlSec = 120, allowDone = true } = {}) {
  const task = buildTask({ ...patch, requestHash: String(requestHash || patch.requestHash || '') });
  const taskId = task.taskId;
  const now = new Date().toISOString();
  let result = null;
  await mutateTasks((d) => {
    if (patch.promptId) {
      const samePrompt = Object.values(d.tasks)
        .filter((t) => t && String(t.agentId || '') === task.agentId && String(t.promptId || '') === String(patch.promptId))
        .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
      const hit = samePrompt[0];
      if (hit && hit.requestHash && requestHash && hit.requestHash !== requestHash) {
        result = { task: { ...hit }, dedup: 'conflict', candidates: [] };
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
        result = { task: { ...done }, dedup: 'done', candidates: [{ taskId: done.taskId, relation: 'exact' }] };
        return;
      }
      const active = same
        .filter((t) => ['queued', 'running', 'blocked'].includes(normalizeTaskStatus(t.status)) && String(t.phase || '') !== 'awaiting-duplicate-decision')
        .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')))[0];
      if (active) {
        active.dedupHits = Number(active.dedupHits || 0) + 1;
        active.lastDedupAt = now;
        active.updatedAt = now;
        result = { task: { ...active }, dedup: 'active', candidates: [{ taskId: active.taskId, relation: 'exact' }] };
        return;
      }
    }
    d.tasks[taskId] = task;
    result = { task: { ...task }, dedup: 'new', candidates: [] };
  });
  logEvent({
    taskId: result.task.taskId, agentId: result.task.agentId, status: result.task.status,
    phase: result.task.phase, version: result.task.version, batch: result.task.batch,
    action: 'dedup-' + result.dedup, requestHash: requestHash.slice(0, 23),
  });
  return result;
}

// 0.8.9 完成写 done：同一锁内读取 doneRequested，避免 attach 与 worker 竞态。
// 0.10.1：空结果/非 done 组合 fail-closed；phase 统一 completed。
export async function completeTask(taskId, patch = {}) {
  let out = null;
  let needsDone = false;
  let error = '';
  const now = new Date().toISOString();
  await mutateTasks((d) => {
    const t = d.tasks[taskId];
    if (!t) { error = 'task-not-found'; return; }
    const from = normalizeTaskStatus(t.status);
    if (from === 'done' && String(t.result || '').trim()) {
      out = { ...t };
      needsDone = !!t.doneRequested && !t.doneAppliedAt;
      return;
    }
    if (TERMINAL_STATES.includes(from)) { out = { ...t }; needsDone = !!t.doneRequested && !t.doneAppliedAt; error = 'already-terminal'; return; }
    const resultText = patch.result !== undefined ? String(patch.result || '') : String(t.result || '');
    if (!resultText.trim()) {
      // 结果落盘失败/为空时不得标 done，保持未完成态。
      out = { ...t };
      needsDone = !!t.doneRequested && !t.doneAppliedAt;
      error = 'empty-result';
      return;
    }
    // 任何非终态（含 blocked）在取回完整结果后可转 done，phase 统一为 completed。
    Object.assign(t, patch, {
      status: 'done', phase: 'completed', result: resultText, finishedAt: now, updatedAt: now, heartbeatAt: now,
      lease: null, errorCode: '', error: '',
      deliveryState: 'available', availableAt: now,
    });
    needsDone = !!t.doneRequested && !t.doneAppliedAt;
    out = { ...t };
  });
  if (out) logEvent({
    taskId, agentId: out.agentId, status: out.status, phase: out.phase,
    version: out.version, batch: out.batch, action: error === 'empty-result' ? 'complete-rejected' : 'complete', needsDone,
  });
  if (out && normalizeTaskStatus(out.status) === 'done' && String(out.result || '').trim()) {
    try { putResult(out); } catch { /* ignore */ }
  }
  return { task: out, needsDone, error };
}

export async function requestDone(taskId, done = false) {
  let needsDone = false;
  const now = new Date().toISOString();
  await mutateTasks((d) => {
    const t = d.tasks[taskId];
    if (!t) return;
    if (done) t.doneRequested = true;
    t.updatedAt = now;
    needsDone = !!done && normalizeTaskStatus(t.status) === 'done' && !!t.doneRequested && !t.doneAppliedAt;
  });
  return { needsDone };
}

export async function claimDoneApply(taskId, nonce, nowMs = Date.now()) {
  let ok = false;
  await mutateTasks((d) => {
    const t = d.tasks[taskId];
    if (!t || !t.doneRequested || t.doneAppliedAt) return;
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

export async function markDoneApplied(taskId, nonce, result = 'applied') {
  let ok = false;
  await mutateTasks((d) => {
    const t = d.tasks[taskId];
    if (!t) return;
    if (t.doneApplyClaim && t.doneApplyClaim.nonce && String(t.doneApplyClaim.nonce) !== String(nonce)) return;
    t.doneApplyClaim = null;
    t.doneAppliedAt = new Date().toISOString();
    t.doneApplyResult = String(result || 'applied').slice(0, 80);
    t.doneApplyWarning = '';
    ok = true;
  });
  return ok;
}

export async function markDoneWarning(taskId, warning) {
  const now = new Date().toISOString();
  await mutateTasks((d) => {
    const t = d.tasks[taskId];
    if (!t) return;
    t.doneApplyWarning = redactText(String(warning || ''), 300);
    t.updatedAt = now;
  });
}

// 0.8.10 终态入口：0.10.1 CAS、严格状态-阶段、空结果不得 done。
export async function finalizeTask(taskId, status, payload = '', reason = '', options = {}) {
  const target = normalizeTaskStatus(status);
  if (!TERMINAL_STATES.includes(target)) throw new Error('invalid-terminal-status');
  const phase = target; // failed/timeout/canceled/abandoned/done→completed
  const targetPhase = target === 'done' ? 'completed' : phase;
  let out = null;
  const now = new Date().toISOString();
  await mutateTasks((d) => {
    const t = d.tasks[taskId];
    if (!t) { out = { lost: true }; return; }
    if (TERMINAL_STATES.includes(normalizeTaskStatus(t.status))) { out = { ...t, lost: true }; return; }
    const text = String(payload || '');
    if (target === 'done' && !text.trim()) {
      out = { ...t, ok: false, error: 'empty-result' };
      return;
    }
    t.status = target;
    t.phase = targetPhase;
    t.result = target === 'done' ? text : '';
    t.errorCode = target === 'done' ? '' : String(options.errorCode || (target === 'timeout' && reason === 'hard-timeout' ? 'hard-timeout' : reason) || target);
    if (target === 'done' && reason) t.completionReason = String(reason);
    if (target !== 'done' && reason) t.reason = String(reason);
    if (options.nextAction !== undefined && options.nextAction !== null) t.nextAction = String(options.nextAction || '').slice(0, 500);
    t.lease = null;
    t.finishedAt = now;
    t.updatedAt = now;
    t.heartbeatAt = now;
    if (target !== 'done') t.recoverWaitSince = '';
    if (target !== 'done') {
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
  logEvent({ taskId, action: 'terminal', status: target, phase: targetPhase, reason, errorCode: out && out.errorCode ? out.errorCode : '' });
  if (out && out.ok && normalizeTaskStatus(out.status) === 'done' && String(out.result || '').trim()) {
    try { putResult(out); } catch { /* ignore */ }
  }
  return out;
}

// 显式取消（glm_cancel）：非终态→canceled，清半截结果/租约；已终态幂等。
export async function cancelTask(taskId, { reason = 'agent-cancel', diagId = '' } = {}) {
  let out = null;
  const now = new Date().toISOString();
  await mutateTasks((d) => {
    const t = d.tasks[taskId];
    if (!t) { out = null; return; }
    if (TERMINAL_STATES.includes(normalizeTaskStatus(t.status))) {
      out = { task: { ...t }, canceled: false, alreadyTerminal: true };
      return;
    }
    t.status = 'canceled';
    t.phase = 'canceled';
    t.reason = String(reason || 'user-cancel');
    t.errorCode = 'canceled';
    t.result = '';
    t.lateResult = '';
    t.lease = null;
    t.finishedAt = now;
    t.updatedAt = now;
    t.heartbeatAt = now;
    t.canceledAt = now;
    t.canceledBy = 'glm_cancel';
    if (diagId) t.diagnostics = { ...(t.diagnostics || {}), lastDiagId: diagId };
    t.deliveryState = 'expired';
    t.availableAt = t.availableAt || now;
    out = { task: { ...t }, canceled: true, alreadyTerminal: false };
  });
  logEvent({ taskId, action: 'cancel', from: out && out.task ? out.task.status : '', reason, diagId });
  return out;
}

// 0.11.6：挂起（非终态，24h 到期由 expireStaleTasks 转 timeout(suspended-expired)）
export async function suspendTask(taskId, options = {}) {
  const { reason = 'user-cancel', draft = undefined, diagId = '', nextAction = '', now = Date.now(), maxAgeSec = 0 } = options || {};
  let out = null;
  const nowIso = new Date(now).toISOString();
  let maxAge = Number(maxAgeSec) || 0;
  if (!maxAge) {
    try { const c = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8').replace(/^\uFEFF/, '')); maxAge = Number(c.suspendMaxAgeSec) || 86400; } catch { maxAge = 86400; }
  }
  await mutateTasks((d) => {
    const t = d.tasks[taskId];
    if (!t) { out = { ok: false, reason: 'not-found' }; return; }
    if (TERMINAL_STATES.includes(normalizeTaskStatus(t.status))) { out = { ok: false, reason: 'terminal', task: { ...t } }; return; }
    const prevReason = String(t.suspendReason || '');
    const wasSuspended = normalizeTaskStatus(t.status) === 'suspended';
    const baseMs = wasSuspended && t.suspendedAt ? (Date.parse(t.suspendedAt) || now) : now;
    t.status = 'suspended';
    t.phase = 'suspended';
    t.reason = String(reason || 'user-cancel');
    t.suspendReason = String(reason || 'user-cancel');
    t.suspendedAt = t.suspendedAt || nowIso;
    // 到期时间以首次 suspendedAt 为基准（重复挂起不续期，B-01）
    t.suspendExpiresAt = new Date(baseMs + maxAge * 1000).toISOString();
    if (options.cancelSource !== undefined) t.cancelSource = String(options.cancelSource || '');
    if (options.cancelEvidence !== undefined) t.cancelEvidence = String(options.cancelEvidence || '');
    t.lease = null;
    t.resumeUncertain = false;
    t.lastRecoveryAction = 'suspended:' + String(reason || 'user-cancel');
    if (draft !== undefined) t.draft = String(draft || '').slice(0, 20000);
    if (nextAction) t.nextAction = redactText(String(nextAction), 300);
    if (diagId) t.diagnostics = { ...(t.diagnostics || {}), lastDiagId: diagId };
    t.resumeHistory = Array.isArray(t.resumeHistory) ? t.resumeHistory.slice(-20) : [];
    t.resumeHistory.push({ at: nowIso, action: 'suspended', reason: String(reason || ''), prevReason });
    t.updatedAt = nowIso;
    out = { ok: true, task: { ...t } };
  });
  if (out) logEvent({ taskId, action: 'suspend', reason, diagId, ok: out.ok });
  return out;
}

// 0.11.6：恢复挂起任务（suspended → queued；仅此入口可把 suspended 送回队列）
export async function resumeTask(taskId, { source = 'same-request', diagId = '', now = Date.now() } = {}) {
  let out = null;
  const nowIso = new Date(now).toISOString();
  await mutateTasks((d) => {
    const t = d.tasks[taskId];
    if (!t) { out = { ok: false, reason: 'not-found' }; return; }
    if (normalizeTaskStatus(t.status) !== 'suspended') { out = { ok: false, reason: 'not-suspended', task: { ...t } }; return; }
    t.status = 'queued';
    t.phase = 'queued';
    t.reason = 'resume';
    t.availableAt = nowIso;
    t.lease = null;
    t.resumeCount = Number(t.resumeCount || 0) + 1;
    // 0.11.6 B-01：恢复后允许重生成（重置 regenCount）并在原会话重开时触发重发生成分支；rebind-exhausted 恢复重置 rebindCount
    t.resumedFromSuspend = true;
    t.regenCount = 0;
    if (String(t.suspendReason || '') === 'rebind-exhausted') t.rebindCount = 0;
    t.resumeHistory = Array.isArray(t.resumeHistory) ? t.resumeHistory.slice(-20) : [];
    t.resumeHistory.push({ at: nowIso, action: 'resumed', source: String(source || ''), from: 'suspended' });
    if (diagId) t.diagnostics = { ...(t.diagnostics || {}), lastDiagId: diagId };
    t.updatedAt = nowIso;
    out = { ok: true, task: { ...t } };
  });
  if (out) logEvent({ taskId, action: 'resume', source, diagId, ok: out.ok });
  return out;
}

// 租约：claim（queued→running/claimed 或 running/retrying eligible→claimed）CAS。
export async function claimTask(taskId, { ownerPid = process.pid, ttlMs = 30000, now = Date.now(), attempt = null, confirmResumeUncertain = false, confirmedBy = '' } = {}) {
  let claimed = null;
  const nowIso = new Date(now).toISOString();
  await mutateTasks((d) => {
    const t = d.tasks[taskId];
    if (!t) return;
    if (t.mergedInto) return;
    if (t.resumeUncertain === true && confirmResumeUncertain !== true) return;
    const st = normalizeTaskStatus(t.status);
    const phase = String(t.phase || '');
    if (attempt != null && Number(t.attempt || 1) !== Number(attempt)) return;
    let can = false;
    if (st === 'queued' && phase !== 'awaiting-duplicate-decision') can = true;
    else if (st === 'running' && phase === 'retrying') {
      const elig = Date.parse(t.eligibleAt || '') || 0;
      if (!elig || elig <= now) can = true;
    }
    if (!can) return;
    const wasUncertain = t.resumeUncertain === true || t.resumeConfirmed === true;
    t.status = 'running';
    t.phase = 'claimed';
    t.reason = '';
    t.resumePhase = '';
    t.resumeUncertain = false;
    if (wasUncertain) {
      t.resendCount = Number(t.resendCount || 0) + 1;
      t.resendHistory = [
        ...(Array.isArray(t.resendHistory) ? t.resendHistory.slice(-49) : []),
        { at: nowIso, phase: 'confirmed-claim', confirmedBy: String(confirmedBy || t.resumeConfirmedBy || 'explicit') },
      ];
    }
    t.resumeConfirmed = false;
    t.resumeConfirmedBy = '';
    t.lease = { ownerPid: Number(ownerPid), claimedAt: nowIso, heartbeatAt: nowIso, expiresAt: new Date(now + Math.max(1000, Number(ttlMs) || 30000)).toISOString() };
    if (!t.startedAt) t.startedAt = nowIso;
    t.heartbeatAt = nowIso;
    t.updatedAt = nowIso;
    t.eligibleAt = nowIso;
    claimed = { ...t };
  });
  if (claimed) logEvent({ taskId, action: 'claim', ownerPid, phase: claimed.phase });
  return claimed;
}

export async function renewTaskLease(taskId, { ownerPid = process.pid, attempt = null, ttlMs = 30000, now = Date.now() } = {}) {
  let ok = false;
  const nowIso = new Date(now).toISOString();
  await mutateTasks((d) => {
    const t = d.tasks[taskId];
    if (!t) return;
    const lease = t.lease && typeof t.lease === 'object' ? t.lease : null;
    if (!lease || Number(lease.ownerPid) !== Number(ownerPid)) return;
    if (attempt != null && Number(t.attempt || 1) !== Number(attempt)) return;
    if (TERMINAL_STATES.includes(normalizeTaskStatus(t.status))) return;
    t.lease = { ...lease, heartbeatAt: nowIso, expiresAt: new Date(now + Math.max(1000, Number(ttlMs) || 30000)).toISOString() };
    t.heartbeatAt = nowIso;
    t.updatedAt = nowIso;
    ok = true;
  });
  return ok;
}

function pidAlive(pid) {
  const n = Number(pid);
  if (!Number.isFinite(n) || n <= 0) return false;
  if (n === process.pid) return true;
  try { process.kill(n, 0); return true; } catch (e) { return !!(e && (e.code === 'EPERM' || e.code === 'EACCES')); }
}

// 租约接管：持有者进程已退出→30s 到期接管；持有者存活但连续 120s 无心跳→接管。
// 0.10.2 P1-A：markTaskSending 在 uploadAndAsk 之前写 phase=sending，sendSubmitAt 仅在 onBeforeSubmit（上传完成、点击发送前）落盘；
// 因此 sending 且无 sendSubmitAt/sendBinding 属于上传/发送前窗口，视同 pre-send 可安全重排（即使复用会话页已有 cid/baseline>0）。
function sendingWithoutSubmitMark(t, phase) {
  return String(phase || '').toLowerCase() === 'sending' && !(t && (t.sendSubmitAt || t.sendBinding));
}

export async function takeoverExpiredLeases({ now = Date.now(), deadMs = 30000, silentMs = 120000 } = {}) {
  const taken = [];
  const nowIso = new Date(now).toISOString();
  await mutateTasks((d) => {
    for (const t of Object.values(d.tasks || {})) {
      if (!t || normalizeTaskStatus(t.status) !== 'running') continue;
      const phase = normalizeLegacyPhase('running', t.phase);
      if (['retrying', 'recover-wait', 'answer_stopped'].includes(phase)) continue;
      const lease = t.lease && typeof t.lease === 'object' ? t.lease : null;
      const ownerPid = lease ? Number(lease.ownerPid) : 0;
      const heartbeatMs = Date.parse((lease && lease.heartbeatAt) || t.heartbeatAt || t.updatedAt || '') || 0;
      const expiresMs = Date.parse((lease && lease.expiresAt) || '') || 0;
      const alive = ownerPid ? pidAlive(ownerPid) : false;
      let shouldTake = false;
      let why = '';
      if (ownerPid && ownerPid !== process.pid) {
        if (!alive) {
          const ref = Math.min(heartbeatMs || now, expiresMs || now);
          if (now - ref >= Math.max(1000, Number(deadMs) || 30000)) { shouldTake = true; why = 'owner-dead-lease-expired'; }
        } else if (heartbeatMs && now - heartbeatMs >= Math.max(1000, Number(silentMs) || 120000)) {
          shouldTake = true; why = 'owner-silent-120s';
        }
      }
      if (!shouldTake) continue;
      const cid = String(t.cid || t.conversationId || '');
      const preSend = ['claimed', 'preparing', 'uploading', 'queue-wait'].includes(phase) || sendingWithoutSubmitMark(t, phase);
      t.lease = null;
      t.reason = 'lease-takeover';
      t.takeoverFrom = { ownerPid, why: '', at: nowIso };
      t.updatedAt = nowIso;
      t.heartbeatAt = nowIso;
      if (preSend) {
        // 发送前阶段：安全重排，写 resumePhase 且标记非不确定。
        t.status = 'running'; t.phase = 'retrying'; t.errorCode = 'lease-takeover';
        t.lastRecoveryAction = 'lease-takeover-requeue';
        t.resumePhase = phase; t.resumeUncertain = false;
        t.eligibleAt = nowIso;
        t.takeoverFrom.why = why + ':lease-takeover-requeue';
      } else if (cid && phase !== 'sending' && /^(sent|generating|waiting_answer|recovering_page)$/.test(phase)) {
        // 已发送且有 cid：只按 cid 恢复等待，不重发。
        t.status = 'running'; t.phase = 'recover-wait'; t.errorCode = 'page-recovery-required';
        t.lastRecoveryAction = 'lease-takeover-recover-wait';
        t.resumePhase = phase; t.resumeUncertain = false;
        t.eligibleAt = nowIso;
        t.takeoverFrom.why = why + ':lease-takeover-recover-wait';
      } else {
        // sending / 无 cid / 未知已发送：不能确认则不重发，blocked_runtime + resume-uncertain。
        t.status = 'blocked'; t.phase = 'blocked_runtime'; t.errorCode = 'resume-uncertain';
        t.lastRecoveryAction = 'lease-takeover-resume-uncertain-blocked';
        t.blockedAt = t.blockedAt || nowIso;
        t.resumePhase = phase; t.resumeUncertain = true;
        t.nextAction = '请确认页面会话中是否已出现本次请求的用户消息；确认后请调用 glm_cancel 取消并在新会话重新提交（系统不会自动重发）';
        t.takeoverFrom.why = why + ':lease-takeover-resume-uncertain';
      }
      taken.push(t.taskId);
    }
  });
  for (const id of taken) logEvent({ taskId: id, action: 'lease-takeover' });
  return taken;
}

export function computeRetryBackoffMs(retryAttempts = 0) {
  const n = Math.max(0, Number(retryAttempts) || 0);
  return Math.min(30000, 1000 * Math.pow(2, Math.min(5, n)));
}

// 可恢复错误：同一任务进入 running/retrying（释放资源，按 eligibleAt 重新调度），不判死。
export async function markTaskRetry(taskId, { reason = '', errorCode = '', error = '', eligibleAt = '', backoffMs = null, diagId = '', recoveryAction = '', confirmResumeUncertain = false, confirmedBy = '', resendLost = false, expectedAttempt = undefined } = {}) {
  let out = null;
  const now = Date.now();
  const nowIso = new Date(now).toISOString();
  await mutateTasks((d) => {
    const t = d.tasks[taskId];
    if (!t) return;
    const st = normalizeTaskStatus(t.status);
    const phase = normalizeLegacyPhase(st, t.phase);
    if (TERMINAL_STATES.includes(st)) { out = { ...t }; return; }
    if (st === 'suspended') { out = { ...t }; return; } // 0.11.6：挂起任务不得被重试改回 running
    if (st === 'canceled') { out = { ...t }; return; }
    if (st === 'queued' && phase === 'awaiting-duplicate-decision') { out = { ...t }; return; }
    if (st === 'running' && (phase === 'recover-wait' || phase === 'answer_stopped' || /^recovering_page$/i.test(phase))) { out = { ...t }; return; }
    // R7：幂等+代次隔离对全部重试分支生效（不只 resendLost）：已 retrying 不重复计数；旧尝试回调不改写任务。
    if (st === 'running' && phase === 'retrying') { out = { ...t }; return; }
    if (expectedAttempt !== undefined && Number(t.attempt || 0) !== Number(expectedAttempt)) { out = { ...t }; return; }
    if (resendLost === true) {
      // 0.11.3：发送未落地（页面回落/恢复页无历史）→ 清除失效 cid 与发送证据，走 retrying 正常重排重发，不进 recover-wait。
      const retryAttemptsL = Number(t.retryAttempts || 0) + 1;
      const delayL = backoffMs != null ? Math.max(0, Number(backoffMs) || 0) : computeRetryBackoffMs(retryAttemptsL - 1);
      t.status = 'running'; t.phase = 'retrying';
      t.reason = redactText(String(reason || errorCode || 'send-lost-during-wait'), 200);
      t.errorCode = redactText(String(errorCode || reason || 'send-lost-during-wait'), 120);
      t.error = redactText(String(error || ''), 500);
      t.cid = ''; t.conversationId = '';
      t.sendSubmitAt = ''; t.sendBinding = null;
      t.upload = null; t.monitor = null; t.progress = { stage: 'resend-queued', updatedAt: nowIso };
      t.resumePhase = ''; t.resumeUncertain = false;
      t.userMsgBaseline = 0; t.assistantMsgBaseline = 0;
      t.latestBaseline = { userMsgBaseline: 0, assistantMsgBaseline: 0 };
      t.retryAttempts = retryAttemptsL; t.lease = null; t.recoverWaitSince = '';
      t.eligibleAt = eligibleAt || new Date(now + delayL).toISOString();
      t.lastRecoveryAction = String(recoveryAction || 'resend-after-send-lost');
      t.updatedAt = nowIso;
      if (diagId) t.diagnostics = { ...(t.diagnostics || {}), lastDiagId: diagId };
      out = { ...t };
      return;
    }
    if (st === 'blocked' && String(t.cid || t.conversationId || '')) {
      // 有 cid 的非终态任务（含 blocked_*）不得经 retrying 重发：一律按已发送分流 recover-wait，由 collector 按原会话取回。
      const retryAttemptsB = Number(t.retryAttempts || 0) + 1;
      t.status = 'running'; t.phase = 'recover-wait';
      t.reason = redactText(String(reason || errorCode || 'blocked-cid-recover'), 200);
      t.errorCode = redactText(String(errorCode || reason || 'page-recovery-required'), 120);
      t.error = redactText(String(error || ''), 500);
      t.retryAttempts = retryAttemptsB; t.lease = null;
      t.eligibleAt = nowIso;
      t.recoverWaitSince = String(t.recoverWaitSince || nowIso);
      t.lastRecoveryAction = String(recoveryAction || 'recover-wait');
      t.resumePhase = 'sent'; t.resumeUncertain = false;
      t.updatedAt = nowIso;
      if (diagId) t.diagnostics = { ...(t.diagnostics || {}), lastDiagId: diagId };
      out = { ...t, recoveryRouted: 'recover-wait' };
      return;
    }
    if (st === 'blocked' && t.resumeUncertain === true && confirmResumeUncertain !== true) {
      out = { ...t, needsConfirm: true };
      return;
    }
    // 0.10.2 P1-1：sending 阶段仅在已落盘正向提交标记（sendSubmitAt/sendBinding）时才视为可能已发送；
    // 否则（上传失败/发送前崩溃/页面丢失）继续走下方 retrying 安全重排，避免 markTaskRetry 直接打成 resume-uncertain。
    const mayHaveSentPhase = /^(sent|generating|waiting_answer)$/i.test(phase) || (String(phase || '').toLowerCase() === 'sending' && !!(t.sendSubmitAt || t.sendBinding));
    if (st === 'running' && mayHaveSentPhase) {
      // 已发送/可能已发送阶段禁止经 retrying 重发：按 cid 分流 recover-wait 或 blocked_runtime/resume-uncertain。
      const cid = String(t.cid || t.conversationId || '');
      const retryAttempts = Number(t.retryAttempts || 0) + 1;
      if (cid && phase !== 'sending') {
        t.status = 'running'; t.phase = 'recover-wait';
        t.reason = redactText(String(reason || errorCode || phase), 200);
        t.errorCode = redactText(String(errorCode || reason || 'page-recovery-required'), 120);
        t.error = redactText(String(error || ''), 500);
        t.retryAttempts = retryAttempts; t.lease = null;
        t.eligibleAt = new Date(now).toISOString();
        t.recoverWaitSince = String(t.recoverWaitSince || nowIso);
        t.lastRecoveryAction = String(recoveryAction || 'recover-wait');
        t.resumePhase = phase; t.resumeUncertain = false;
        t.updatedAt = nowIso;
        if (diagId) t.diagnostics = { ...(t.diagnostics || {}), lastDiagId: diagId };
        out = { ...t, recoveryRouted: 'recover-wait' };
        return;
      }
      t.status = 'blocked'; t.phase = 'blocked_runtime';
      t.reason = 'resume-uncertain'; t.errorCode = 'resume-uncertain';
      t.error = redactText(String(error || ''), 500);
      t.retryAttempts = retryAttempts; t.lease = null;
      t.blockedAt = t.blockedAt || nowIso;
      t.resumePhase = phase; t.resumeUncertain = true;
      t.nextAction = '请确认页面会话中是否已出现本次请求的用户消息；确认后请调用 glm_cancel 取消并在新会话重新提交（系统不会自动重发）';
      t.lastRecoveryAction = 'retry-blocked-resume-uncertain';
      t.updatedAt = nowIso; t.heartbeatAt = nowIso;
      if (diagId) t.diagnostics = { ...(t.diagnostics || {}), lastDiagId: diagId };
      out = { ...t, recoveryRouted: 'blocked_runtime' };
      return;
    }
    const wasUncertain = st === 'blocked' && t.resumeUncertain === true;
    const retryAttempts = Number(t.retryAttempts || 0) + 1;
    const delay = backoffMs != null ? Math.max(0, Number(backoffMs) || 0) : computeRetryBackoffMs(retryAttempts - 1);
    t.status = 'running';
    t.phase = 'retrying';
    t.reason = redactText(String(reason || errorCode || 'retry'), 200);
    t.errorCode = redactText(String(errorCode || reason || 'retry'), 120);
    t.error = redactText(String(error || ''), 500);
    t.resumePhase = ['claimed', 'preparing', 'uploading', 'queue-wait'].includes(phase) ? phase : '';
    t.resumeUncertain = false;
    if (wasUncertain) {
      // 计数点统一在实际确认认领（claimTask）：此处仅记“已确认待认领”，不提前增加 resendCount。
      t.resumeConfirmed = true;
      t.resumeConfirmedBy = String(confirmedBy || 'explicit');
    }
    t.retryAttempts = retryAttempts;
    t.lease = null;
    t.recoverWaitSince = '';
    t.eligibleAt = eligibleAt || new Date(now + delay).toISOString();
    t.lastRecoveryAction = String(recoveryAction || 'retry-scheduled');
    t.updatedAt = nowIso;
    if (diagId) t.diagnostics = { ...(t.diagnostics || {}), lastDiagId: diagId };
    out = { ...t };
  });
  if (out) {
    const sig = [out.recoveryRouted || '', out.phase || '', out.errorCode || '', String(out.retryAttempts || ''), String(out.eligibleAt || '')].join('|');
    if (taskStoreLastRetrySig.get(taskId) !== sig) {
      taskStoreLastRetrySig.set(taskId, sig);
      if (taskStoreLastRetrySig.size > 500) taskStoreLastRetrySig.delete(taskStoreLastRetrySig.keys().next().value);
      logEvent({ taskId, action: out.recoveryRouted ? 'recovery-rerouted' : 'retry-scheduled', phase: out.phase, errorCode: out.errorCode, retryAttempts: out.retryAttempts, eligibleAt: out.eligibleAt });
    }
  }
  return out;
}

const taskStoreLastRetrySig = new Map();

// 外部阻塞：blocked_*（不占执行槽、页面/写锁/gate 由调用方释放；轻量探测后恢复）。
export async function markTaskBlocked(taskId, phase = 'blocked_runtime', { reason = '', errorCode = '', error = '', diagId = '', nextAction = '', recoveryAction = '', resumeUncertain = undefined } = {}) {
  const valid = PHASE_BY_STATUS.blocked.includes(String(phase));
  if (!valid) throw new Error('invalid-state-phase：blocked phase=' + phase);
  let out = null;
  let exhaustedEvt = null;
  const nowIso = new Date().toISOString();
  await mutateTasks((d) => {
    const t = d.tasks[taskId];
    if (!t) return;
    const prevStatus = normalizeTaskStatus(t.status);
    const prevPhase = normalizeLegacyPhase(prevStatus, t.phase);
    if (TERMINAL_STATES.includes(prevStatus)) { out = { ...t }; return; }
    // 0.10.1：进入 blocked 时保留阻塞前的运行阶段（resumePhase），供恢复分流（collector/worker/uncertain）使用；
    // blocked_* → blocked_* 的重分类不覆盖已保存的 resumePhase。
    if (prevStatus !== 'blocked' && prevPhase && !/^blocked_/i.test(prevPhase)) {
      // queued/retrying 状态携带的 resumePhase（如 interrupted 时保存的 sent）优先于其占位 phase。
      if (!(prevStatus === 'queued' && String(t.resumePhase || ''))) t.resumePhase = String(prevPhase);
    }
    const normCode = normalizeLegacyErrorCode(errorCode || reason || phase);
    t.status = 'blocked';
    t.phase = String(phase);
    t.reason = redactText(String(reason || normCode || phase), 200);
    t.errorCode = redactText(normCode || '', 120);
    t.error = redactText(String(error || ''), 500);
    t.lease = null;
    t.blockedAt = t.blockedAt || nowIso;
    t.eligibleAt = nowIso;
    t.nextAction = redactText(String(nextAction || ''), 300);
    t.lastRecoveryAction = String(recoveryAction || ('blocked:' + phase));
    t.autoRecovery = normalizeAutoRecovery(t.autoRecovery);
    t.recoveryHistory = Array.isArray(t.recoveryHistory) ? t.recoveryHistory.slice(-20) : [];
    if (resumeUncertain !== undefined) t.resumeUncertain = !!resumeUncertain;
    // 0.10.1 autoRecovery 账本：仅在“运行态→blocked_runtime 可恢复错误”首次进入时计数/排期；
    // blocked_* 重分类（如 blocked_login→blocked_model）不重复计数。
    if (phase === 'blocked_runtime' && prevStatus !== 'blocked') {
      const rec = onRecoveryBlocked(t.autoRecovery, normCode, Date.parse(nowIso) || Date.now());
      t.autoRecovery = rec.autoRecovery;
      if (rec.cls && rec.autoRecovery.exhausted) {
        t.nextAction = redactText(exhaustedNextAction(normCode), 300);
        t.recoveryHistory.push({ at: nowIso, from: String(prevPhase || prevStatus), to: 'exhausted', reason: normCode, action: 'recovery-exhausted' });
        exhaustedEvt = { taskId, errorCode: normCode, totalCount: rec.autoRecovery.totalCount, count: rec.autoRecovery.count };
      } else if (rec.cls) {
        t.recoveryHistory.push({ at: nowIso, from: String(prevPhase || prevStatus), to: 'blocked_runtime', reason: normCode, action: 'auto-recovery-scheduled' });
      }
    }
    // 进度阶段闭合（progress.stage）
    const stage = phase === 'blocked_login' ? 'login-required'
      : (phase === 'blocked_model' ? 'model-required'
        : (t.resumeUncertain === true || normCode === 'resume-uncertain' ? 'resume-uncertain' : 'recover-wait'));
    t.progress = { ...(t.progress && typeof t.progress === 'object' ? t.progress : {}), stage, updatedAt: nowIso };
    t.updatedAt = nowIso;
    if (diagId) t.diagnostics = { ...(t.diagnostics || {}), lastDiagId: diagId };
    out = { ...t };
  });
  if (out) logEvent({ taskId, action: 'blocked', phase: out.phase, errorCode: out.errorCode, diagId, autoRecovery: autoRecoverySummary(out.autoRecovery) });
  if (exhaustedEvt) logEvent({ ...exhaustedEvt, action: 'recovery-exhausted' });
  return out;
}

// 0.10.1 CAS 迁移：在 tasks.json 写锁内比对 from 快照（status/phase/errorCode?/updatedAt?），匹配才写入。
// 0.10.1 旧 blocked 任务豁免：from.status==='blocked' 时只校验 status/phase（不强制 updatedAt/errorCode）。
// 返回 {ok:true,task} 或 {ok:false,reason:'stale-state'}（不写盘，记 recovery-skipped 事件）。
export async function transitionTask(taskId, { from = {}, to = {}, reason = '' } = {}) {
  const id = String(taskId || '');
  const t0 = getTask(id);
  if (!t0) return { ok: false, reason: 'task-not-found' };
  const fStatus = normalizeTaskStatus(from.status !== undefined ? from.status : t0.status);
  const fPhase = String(from.phase !== undefined ? from.phase : t0.phase);
  // 仅对“旧式调用”（from 未带 updatedAt/errorCode 的 blocked 快照）豁免；新调用必须传 updatedAt/errorCode 以关闭 ABA 窗口。
  const legacyBlockedExempt = fStatus === 'blocked' && from.updatedAt === undefined && from.errorCode === undefined;
  const fErr = from.errorCode !== undefined ? normalizeLegacyErrorCode(from.errorCode) : undefined;
  const fUpdatedAt = from.updatedAt !== undefined ? String(from.updatedAt || '') : undefined;
  let skipped = '';
  let outTask = null;
  await mutateTasks((d) => {
    const t = d.tasks[id];
    if (!t) { skipped = 'task-missing'; return { __noWrite: true, ok: false, reason: 'task-not-found' }; }
    const curStatus = normalizeTaskStatus(t.status);
    const curPhase = normalizeLegacyPhase(curStatus, t.phase);
    const curErr = normalizeLegacyErrorCode(t.errorCode);
    if (curStatus !== fStatus || curPhase !== fPhase) { skipped = 'stale-state'; return { __noWrite: true, ok: false, reason: 'stale-state', current: { status: curStatus, phase: curPhase } }; }
    if (!legacyBlockedExempt) {
      if (fErr !== undefined && curErr !== fErr) { skipped = 'stale-state'; return { __noWrite: true, ok: false, reason: 'stale-state', current: { errorCode: curErr } }; }
      if (fUpdatedAt !== undefined && String(t.updatedAt || '') !== fUpdatedAt) { skipped = 'stale-state'; return { __noWrite: true, ok: false, reason: 'stale-state', current: { updatedAt: String(t.updatedAt || '') } }; }
    }
    const next = { ...(to && typeof to === 'object' ? to : {}) };
    const nowIso = new Date().toISOString();
    if (next.status !== undefined) next.status = normalizeTaskStatus(next.status);
    let finalStatus = next.status !== undefined ? next.status : curStatus;
    let finalPhase;
    if (next.phase !== undefined) finalPhase = String(next.phase || '');
    else if (next.status !== undefined && next.status !== curStatus) finalPhase = defaultPhaseForStatus(finalStatus);
    else finalPhase = curPhase;
    if (next.status !== undefined && next.status !== curStatus) {
      const verdict = validateTaskTransition(curStatus, finalStatus, reason || String(next.reason || ''), { recovery: true });
      if (verdict !== 'ok') return { __noWrite: true, ok: false, reason: 'illegal-transition' };
      if (finalStatus === 'queued') { next.queuedAt = nowIso; next.eligibleAt = nowIso; }
      if (finalStatus === 'running') next.startedAt = nowIso;
      if (TERMINAL_STATES.includes(finalStatus)) next.finishedAt = nowIso;
    }
    if (!validateStatePhase(finalStatus, finalPhase)) {
      if (next.phase === undefined && next.status !== undefined) finalPhase = defaultPhaseForStatus(finalStatus);
      else return { __noWrite: true, ok: false, reason: 'invalid-state-phase' };
    }
    next.phase = finalPhase;
    if (next.errorCode !== undefined) next.errorCode = normalizeLegacyErrorCode(next.errorCode);
    if (next.error !== undefined) next.error = redactText(String(next.error || ''), 500);
    if (next.nextAction !== undefined) next.nextAction = redactText(String(next.nextAction || ''), 300);
    Object.assign(t, next, { updatedAt: nowIso, heartbeatAt: nowIso });
    if (finalStatus === 'running' && !t.startedAt) t.startedAt = nowIso;
    if (TERMINAL_STATES.includes(finalStatus)) t.finishedAt = t.finishedAt || nowIso;
    t.recoveryHistory = Array.isArray(t.recoveryHistory) ? t.recoveryHistory.slice(-19) : [];
    t.recoveryHistory.push({ at: nowIso, from: curStatus + '/' + curPhase, to: finalStatus + '/' + finalPhase, reason: String(reason || next.reason || '').slice(0, 120), action: 'transition' });
    outTask = { ...t };
  });
  if (skipped) {
    logEvent({ taskId: id, action: 'recovery-skipped', reason: skipped });
    return { ok: false, reason: skipped === 'task-missing' ? 'task-not-found' : skipped };
  }
  if (!outTask) return { ok: false, reason: 'rejected' };
  logEvent({ taskId: id, action: 'transition', from: fStatus, to: outTask.status, phase: outTask.phase, reason: String(reason || ''), recovery: true });
  return { ok: true, task: outTask };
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

function migrateOneTask(t, now) {
  let dirty = false;
  if (!t.eligibleAt) { t.eligibleAt = String(t.createdAt || now); dirty = true; }
  if (!t.heartbeatAt) { t.heartbeatAt = String(t.createdAt || now); dirty = true; }
  if (t.userMsgBaseline === undefined) { t.userMsgBaseline = 0; dirty = true; }
  if (t.assistantMsgBaseline === undefined) { t.assistantMsgBaseline = 0; dirty = true; }
  if (!t.latestBaseline || typeof t.latestBaseline !== 'object') {
    t.latestBaseline = { userMsgBaseline: Number(t.userMsgBaseline || 0), assistantMsgBaseline: Number(t.assistantMsgBaseline || 0) };
    dirty = true;
  }
  if (t.retryAttempts === undefined) { t.retryAttempts = 0; dirty = true; }
  if (t.priority === undefined) { t.priority = 0; dirty = true; }
  if (t.effectivePriority === undefined) { t.effectivePriority = Number(t.priority) || 0; dirty = true; }
  if (t.resendCount === undefined) { t.resendCount = 0; dirty = true; }
  if (!Array.isArray(t.resendHistory)) { t.resendHistory = []; dirty = true; }
  if (t.lease === undefined) { t.lease = null; dirty = true; }
  if (t.resumePhase === undefined) { t.resumePhase = ''; dirty = true; }
  if (t.resumeUncertain === undefined) { t.resumeUncertain = false; dirty = true; }
  if (t.resumeConfirmed === undefined) { t.resumeConfirmed = false; dirty = true; }
  if (t.resumeConfirmedBy === undefined) { t.resumeConfirmedBy = ''; dirty = true; }
  if (t.blockedAt === undefined) { t.blockedAt = ''; dirty = true; }
  if (!t.diagnostics || typeof t.diagnostics !== 'object') { t.diagnostics = {}; dirty = true; }
  if (t.errorCode === undefined) { t.errorCode = ''; dirty = true; }
  if (t.hardTimeoutSec === undefined) { t.hardTimeoutSec = 0; dirty = true; }
  if (!t.duplicatePolicy) { t.duplicatePolicy = 'reuse'; dirty = true; }
  if (t.duplicateOf === undefined) { t.duplicateOf = ''; dirty = true; }
  if (t.mergedInto === undefined) { t.mergedInto = ''; dirty = true; }
  if (t.nextAction === undefined) { t.nextAction = ''; dirty = true; }
  if (t.lastRecoveryAction === undefined) { t.lastRecoveryAction = ''; dirty = true; }
  if (!t.monitor) { t.monitor = { lastCheckAt: '', pageState: 'missing', answerState: 'none', unknownSince: null, pageMissingTicks: 0, resumeAttempts: 0, lastError: '' }; dirty = true; }
  if (t.lateResult === undefined) { t.lateResult = ''; dirty = true; }
  if (t.lateReplyAt === undefined) { t.lateReplyAt = ''; dirty = true; }
  if (!t.autoRecovery || typeof t.autoRecovery !== 'object') { t.autoRecovery = initialAutoRecovery(); dirty = true; }
  if (!Array.isArray(t.recoveryHistory)) { t.recoveryHistory = []; dirty = true; }
  if (!Array.isArray(t.recentEvents)) { t.recentEvents = []; dirty = true; }
  if (!t.progress || typeof t.progress !== 'object') { t.progress = { stage: 'received', updatedAt: now }; dirty = true; }
  if (t.upload === undefined) { t.upload = null; dirty = true; }
  if (t.sendBinding === undefined) { t.sendBinding = null; dirty = true; }
  if (t.errorCode) {
    const oldErr = t.errorCode;
    const normErr = normalizeLegacyErrorCode(t.errorCode);
    if (normErr !== t.errorCode) {
      t.errorCode = normErr;
      dirty = true;
      if (oldErr === 'chrome-starting') {
        t.progress = { ...(t.progress && typeof t.progress === 'object' ? t.progress : {}), stage: 'waiting-chrome', retryAfterSec: 5, updatedAt: now };
      }
    }
  }
  const rawLower = String(t.status || '').trim().toLowerCase();
  const knownRaw = TASK_STATES.includes(rawLower) || ['killed', 'kill', 'aborted', 'abort', 'cancelled', 'abandon', 'discarded', 'discard', 'dropped', 'complete', 'completed', 'success', 'succeeded', 'in_progress', 'executing', 'working', 'pending', 'waiting', 'received', 'retried', 'error', 'errored', 'block'].includes(rawLower);
  if (rawLower && !knownRaw) {
    t.status = (t.dispatchedAt || /sending|sent|generating|monitor|wait-reply|retrying/i.test(String(t.phase || ''))) ? 'running' : 'queued';
    dirty = true;
  } else {
    const stNorm = normalizeTaskStatus(t.status);
    if (t.status !== stNorm) { t.status = stNorm; dirty = true; }
  }
  const st = normalizeTaskStatus(t.status);
  const fixedPhase = normalizeLegacyPhase(st, t.phase);
  if (fixedPhase !== String(t.phase || '')) { t.phase = fixedPhase; dirty = true; }
  if (!t.deliveryState) {
    if (st === 'done' && String(t.result || '').trim()) { t.deliveryState = 'available'; t.availableAt = String(t.doneAt || t.finishedAt || now); }
    else if (TERMINAL_STATES.includes(st)) { t.deliveryState = 'expired'; t.availableAt = String(t.finishedAt || now); }
    else { t.deliveryState = 'pending'; }
    dirty = true;
  }
  return dirty;
}

export async function migrateLegacyDeliveryFields() {
  let changed = 0;
  const now = new Date().toISOString();
  await mutateTasks((d) => {
    for (const t of Object.values(d.tasks || {})) {
      if (!t) continue;
      if (migrateOneTask(t, now)) { t.updatedAt = now; changed++; }
    }
    d.schemaVersion = TASK_SCHEMA_VERSION;
  });
  return changed;
}

// 0.10.1 启动一次性迁移（legacyMergeDone）：旧 errorCode 归一 + 同 requestHash 的“肯定未发送”blocked 重复任务合并
// （保留最早一条，其余 canceled/mergedInto；不限定隔离条件；无法判断的、page-interference 不合并）。
export async function runLegacyBlockedMigration({ now = Date.now(), force = false } = {}) {
  const nowIso = new Date(now).toISOString();
  let merged = 0;
  let normalized = 0;
  let healed = 0;
  let ran = false;
  const healedIds = [];
  await mutateTasks((d) => {
    const tasks = Object.values(d.tasks || {}).filter(Boolean);
    if (!d.legacyMergeDone || force) {
      ran = true;
      const groups = new Map();
      for (const t of tasks) {
        if (t.errorCode) {
          const n = normalizeLegacyErrorCode(t.errorCode);
          if (n && n !== t.errorCode) { t.errorCode = n; normalized++; t.updatedAt = nowIso; }
        }
        const st = normalizeTaskStatus(t.status);
        if (st !== 'blocked') continue;
        if (String(t.errorCode || '') === 'page-user-interference' || String(t.phase || '') === 'blocked_page-interference') continue;
        if (!t.requestHash) continue;
        if (String(t.result || '').trim()) continue;
        const cid = String(t.cid || t.conversationId || '');
        const lb = t.latestBaseline && typeof t.latestBaseline === 'object' ? t.latestBaseline : {};
        const users = Number(lb.userMsgBaseline ?? t.userMsgBaseline ?? 0) || 0;
        const answers = Number(lb.assistantMsgBaseline ?? t.assistantMsgBaseline ?? 0) || 0;
        const rp = String(t.resumePhase || '').toLowerCase();
        const unsent = !cid && users === 0 && answers === 0 && (!rp || ['received', 'queued', 'claimed', 'preparing', 'uploading', 'queue-wait', 'retrying', ''].includes(rp));
        if (!unsent) continue;
        const arr = groups.get(t.requestHash) || [];
        arr.push(t);
        groups.set(t.requestHash, arr);
      }
      for (const arr of groups.values()) {
        if (arr.length < 2) continue;
        arr.sort((a, b) => String(a.createdAt || '').localeCompare(String(b.createdAt || '')));
        const keep = arr[0];
        for (const t of arr.slice(1)) {
          if (String(t.mergedInto || '')) continue;
          t.status = 'canceled';
          t.phase = 'canceled';
          t.reason = 'duplicate-merged';
          t.errorCode = 'duplicate-merged';
          t.mergedInto = String(keep.taskId);
          t.result = '';
          t.finishedAt = t.finishedAt || nowIso;
          t.updatedAt = nowIso;
          t.deliveryState = 'expired';
          t.availableAt = t.availableAt || nowIso;
          merged++;
        }
      }
      d.legacyMergeDone = true;
      d.legacyMergeAt = nowIso;
    }
    // 0.10.2 P2-10：一次性修复历史 resume-uncertain 死锁——无 cid、无正向提交标记、resumePhase 不在已发送阶段 → 肯定未发送，重排恢复。
    if (!d.legacyResumeUncertainFixDone) {
      for (const t of tasks) {
        if (normalizeTaskStatus(t.status) !== 'blocked') continue;
        if (String(t.errorCode || '') !== 'resume-uncertain') continue;
        if (String(t.cid || t.conversationId || '')) continue;
        if (t.sendSubmitAt || t.sendBinding) continue;
        if (String(t.result || '').trim()) continue;
        const rpHeal = String(t.resumePhase || '').toLowerCase();
        if (rpHeal && ['sent', 'generating', 'waiting_answer', 'recovering_page', 'recover-wait', 'answer_stopped'].includes(rpHeal)) continue;
        t.status = 'queued';
        t.phase = 'queued';
        t.reason = 'interrupted';
        t.errorCode = '';
        t.error = '';
        t.resumePhase = '';
        t.resumeUncertain = false;
        t.nextAction = '';
        t.lease = null;
        t.eligibleAt = nowIso;
        t.updatedAt = nowIso;
        t.lastRecoveryAction = 'legacy-unsent-healed';
        healed++;
        healedIds.push(t.taskId);
      }
      d.legacyResumeUncertainFixDone = true;
      d.legacyResumeUncertainFixAt = nowIso;
    }
  });
  if (ran) logEvent({ action: 'legacy-blocked-migration', merged, normalized });
  if (healed) logEvent({ action: 'legacy-resume-uncertain-healed', count: healed, taskIds: healedIds });
  return { ran, merged, normalized, healed };
}

// 重新武装 autoRecovery：用户显式重下单仅重置 count/exhausted（保留 totalCount）；外部状态变化重置 totalCount。
export async function rearmTaskRecovery(taskId, { external = false, now = Date.now() } = {}) {
  let out = null;
  await mutateTasks((d) => {
    const t = d.tasks[taskId];
    if (!t) return;
    t.autoRecovery = external ? rearmForExternalChange(t.autoRecovery, now) : rearmForUser(t.autoRecovery, now);
    if (external && String(t.errorCode || '') === 'recovery-flapping' && t.flappingFrom) {
      // 外部状态变化解除 flapping：恢复原错误码（等待下一轮 probe 正常重试/耗尽判断）。
      t.errorCode = String(t.flappingFrom);
      t.reason = 'recovery-flapping-rearmed';
      t.flappingFrom = '';
      t.nextAction = '';
    }
    t.updatedAt = new Date(now).toISOString();
    out = { ...t };
  });
  if (out) logEvent({ taskId, action: 'recovery-rearmed', external: !!external, autoRecovery: autoRecoverySummary(out.autoRecovery) });
  return out;
}

const STRICT_PHASE_REQUIRED = true;
function assertStatePhase(task, nextStatus, nextPhase) {
  if (!validateStatePhase(nextStatus, nextPhase)) {
    logEvent({ taskId: task && task.taskId, action: 'invalid-state-phase', status: nextStatus, phase: nextPhase });
    throw new Error(`invalid-state-phase：${normalizeTaskStatus(nextStatus)} + ${nextPhase}`);
  }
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
    const fromPhase = normalizeLegacyPhase(from, t.phase);
    if (t.phase !== fromPhase) t.phase = fromPhase;
    if (next.status && next.status !== from) {
      const terminalDone = options.allowTerminalDone && ['canceled', 'abandoned', 'timeout', 'failed'].includes(from) && next.status === 'done';
      if (['canceled', 'abandoned', 'timeout', 'failed'].includes(from) && next.status === 'done' && !terminalDone) {
        t.lateResult = String(patch.result || '');
        t.lateReplyAt = now;
        t.phase = fromPhase || defaultPhaseForStatus(from);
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
      const prevEligQueued = Date.parse(t.eligibleAt || '') || 0;
      if (next.status === 'queued') { t.queuedAt = now; t.eligibleAt = now; }
      if (next.status === 'queued' && (Date.parse(now) || 0) <= prevEligQueued) {
        const qi = new Date(prevEligQueued + 1).toISOString();
        t.queuedAt = qi; t.eligibleAt = qi;
      }
      if (next.status === 'running') t.startedAt = now;
      t.finishedAt = TERMINAL_STATES.includes(next.status) ? now : '';
    }
    // 计算最终 status/phase 并做状态-阶段校验（R3c）。
    const finalStatus = next.status !== undefined ? next.status : from;
    let finalPhase;
    if (next.phase !== undefined) finalPhase = String(next.phase || '');
    else if (next.status !== undefined && next.status !== from) finalPhase = defaultPhaseForStatus(finalStatus);
    else if (next.status !== undefined && from === 'done') finalPhase = 'completed';
    else finalPhase = fromPhase;
    if (next.status !== undefined && from === 'done' && !next.phase) finalPhase = 'completed';
    if (next.status === 'done' && next.phase === undefined) finalPhase = 'completed';
    if (finalStatus !== from || next.phase !== undefined || next.status !== undefined) {
      if (!validateStatePhase(finalStatus, finalPhase)) {
        // 兼容：调用方仅改 status 时自动取默认阶段；显式非法 phase 才拒绝。
        if (next.phase === undefined && next.status !== undefined) finalPhase = defaultPhaseForStatus(finalStatus);
        else {
          logEvent({ taskId, agentId: t.agentId, action: 'invalid-state-phase', status: finalStatus, phase: finalPhase });
          throw new Error(`invalid-state-phase：${normalizeTaskStatus(finalStatus)} + ${finalPhase}`);
        }
      }
      assertStatePhase(t, finalStatus, finalPhase);
    }
    if (finalStatus === 'done') {
      const finalText = String(next.result !== undefined ? next.result : (t.result || ''));
      if (!finalText.trim()) {
        logEvent({ taskId, agentId: t.agentId, status: 'done', action: 'complete-rejected', reason: 'empty-result' });
        throw new Error('empty-result：done 需要非空 result');
      }
      if (next.deliveryState === undefined) next.deliveryState = 'available';
      if (next.availableAt === undefined) next.availableAt = now;
    }
    if (next.error !== undefined) next.error = redactText(String(next.error || ''), 500);
    next.phase = finalPhase;
    const onlyMonitor = Object.keys(next).length > 0 && Object.keys(next).every((k) => k === 'monitor' || k === 'phase');
    Object.assign(t, next, { updatedAt: now, heartbeatAt: onlyMonitor && t.heartbeatAt ? t.heartbeatAt : now });
    if ((patch.userMsgBaseline !== undefined || patch.assistantMsgBaseline !== undefined) && patch.latestBaseline === undefined) {
      t.latestBaseline = {
        ...(t.latestBaseline && typeof t.latestBaseline === 'object' ? t.latestBaseline : {}),
        userMsgBaseline: Number(t.userMsgBaseline || 0) || 0,
        assistantMsgBaseline: Number(t.assistantMsgBaseline || 0) || 0,
      };
    }
    if (t.status === 'running' && !t.startedAt) t.startedAt = now;
    if (TERMINAL_STATES.includes(t.status)) t.finishedAt = t.finishedAt || now;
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
  const t = readUnsafe().tasks[String(taskId || '')] || null;
  // P2-8：返回浅拷贝，调用方持有的旧快照不会因后续 mutate/update 更改缓存对象而被同步改写。
  return t ? { ...t } : null;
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

// 启动恢复：不判死；可恢复/阻塞/重试/排队统一保留待调度；已在执行的租约由 takeoverExpiredLeases 接管。
export async function recoverInterruptedTasks({ force = false } = {}) {
  if (BOOT_RECOVERED && !force) return [];
  const recovered = [];
  const now = new Date().toISOString();
  const nowMs = Date.now();
  try {
    await mutateTasks((d) => {
    for (const t of Object.values(d.tasks)) {
      if (!t) continue;
      migrateOneTask(t, now);
      const st = normalizeTaskStatus(t.status);
      if (TERMINAL_STATES.includes(st)) continue;
      if (st === 'queued') {
        const curPhase = normalizeLegacyPhase('queued', t.phase);
        if (curPhase === 'awaiting-duplicate-decision') { recovered.push(t.taskId); continue; }
        t.resumePhase = curPhase;
        t.resumeUncertain = false;
        if (!t.reason) {
          t.reason = 'interrupted';
          t.recoveredAt = now;
        }
        t.phase = 'queued';
        const prevEligRec = Date.parse(t.eligibleAt || t.createdAt || '') || 0;
        t.phase = 'queued';
        t.queuedAt = now; t.eligibleAt = now;
        if ((Date.parse(now) || 0) <= prevEligRec) {
          const qi = new Date(prevEligRec + 1).toISOString();
          t.queuedAt = qi; t.eligibleAt = qi;
        }
        t.updatedAt = now;
        t.heartbeatAt = now;
        recovered.push(t.taskId);
        continue;
      }
      if (st === 'blocked') {
        t.lease = null;
        t.updatedAt = now;
        t.blockedAt = t.blockedAt || now;
        recovered.push(t.taskId);
        continue;
      }
      if (st === 'running') {
        const phase = normalizeLegacyPhase('running', t.phase);
        const cid = String(t.cid || t.conversationId || '');
        if (phase === 'answer_stopped') {
          t.phase = 'answer_stopped';
          t.lease = null;
          if (!t.reason) t.reason = 'answer-stopped';
          t.lastRecoveryAction = 'restart-answer-stopped-kept';
          t.heartbeatAt = now;
          t.updatedAt = now;
          recovered.push(t.taskId);
          continue;
        }
        if (phase === 'retrying') {
          t.lease = null;
          t.eligibleAt = new Date(nowMs).toISOString();
          t.recoveredAt = now;
          t.updatedAt = now;
          t.heartbeatAt = now;
          recovered.push(t.taskId);
          continue;
        }
        if (phase === 'recover-wait' || phase === 'recovering_page') {
          t.lease = null;
          t.phase = 'recover-wait';
          t.reason = 'interrupted';
          t.updatedAt = now;
          recovered.push(t.taskId);
          continue;
        }
        if (['claimed', 'preparing', 'uploading'].includes(phase) || sendingWithoutSubmitMark(t, phase) || !/sending|sent|generating|waiting_answer|answer_stopped|monitor|wait-reply/i.test(phase)) {
          // 发送前阶段：安全重排队。
          t.resumePhase = phase;
          t.resumeUncertain = false;
          t.status = 'queued';
          t.phase = 'queued';
          t.reason = 'interrupted';
          t.lease = null;
          t.startedAt = '';
          t.finishedAt = '';
          t.queuedAt = now;
          t.eligibleAt = now;
          t.recoveredAt = now;
          t.updatedAt = now;
          t.heartbeatAt = now;
          recovered.push(t.taskId);
          continue;
        }
        if (cid && !/^sending$/i.test(phase)) {
          // 已发送且有 cid：recover-wait，由恢复收集器按 cid 重开取回（不重发）。
          t.status = 'running';
          t.phase = 'recover-wait';
          t.reason = 'interrupted';
          t.resumePhase = /^recover-wait$/i.test(phase) ? String(t.resumePhase || 'sent') : phase;
          t.error = '';
          t.errorCode = '';
          t.lease = null;
          t.heartbeatAt = now;
          t.updatedAt = now;
          t.monitor = { ...(t.monitor || {}), unknownSince: null, recoveredAt: now, pageMissingTicks: 0, lastRecoverError: '' };
          recovered.push(t.taskId);
        } else {
          // 发送中/未知是否已发送：不能确认则不重发，也不判死；进入 blocked_runtime + resume-uncertain。
          t.status = 'blocked';
          t.phase = 'blocked_runtime';
          t.reason = 'resume-uncertain';
          t.errorCode = 'resume-uncertain';
          t.resumePhase = phase;
          t.resumeUncertain = true;
          t.blockedAt = t.blockedAt || now;
          t.lease = null;
          t.nextAction = '请确认页面会话中是否已出现本次请求的用户消息；确认后请调用 glm_cancel 取消并在新会话重新提交（系统不会自动重发）';
          t.lastRecoveryAction = 'resume-uncertain-blocked';
          t.updatedAt = now;
          t.heartbeatAt = now;
          t.monitor = { ...(t.monitor || {}), unknownSince: null, recoveredAt: now, pageMissingTicks: 0 };
          recovered.push(t.taskId);
        }
      }
    }
    d.schemaVersion = TASK_SCHEMA_VERSION;
    });
  } catch (e) {
    logEvent({ action: 'recover-interrupted-failed', error: redactText(String((e && e.message) || e), 200) });
    throw e;
  }
  BOOT_RECOVERED = true;
  for (const id of recovered) logEvent({ taskId: id, action: 'recover-interrupted', reason: 'startup' });
  return recovered;
}

export async function reconcileOrphansAtStart() {
  return recoverInterruptedTasks();
}

// 周期孤儿扫描：不判死已发送任务。发送前阶段→retrying；已发送+cid→recover-wait；
// sending/无 cid/未知 in-flight→blocked_runtime+resume-uncertain；answer_stopped 保持原 phase。
export async function scanOrphansPeriodic({ localTasks = [], heartbeatPeriodMs = 30000, now = Date.now() } = {}) {
  const local = new Set(localTasks || []);
  const list = Object.values(readUnsafe().tasks).filter((t) => {
    if (normalizeTaskStatus(t.status) !== 'running') return false;
    if (local.has(t.taskId)) return false;
    if (String(t.phase || '') === 'retrying') return false;
    const lease = t.lease && typeof t.lease === 'object' ? t.lease : null;
    const ownerPid = lease ? Number(lease.ownerPid) || 0 : 0;
    if (ownerPid && ownerPid !== process.pid && pidAlive(ownerPid)) return false;
    return heartbeatAgeSec(t, now) * 1000 > 2 * Math.max(1000, Number(heartbeatPeriodMs) || 30000);
  });
  const out = [];
  const events = [];
  const nowIso = new Date(now).toISOString();
  await mutateTasks((d) => {
    for (const t of list) {
      const cur = d.tasks[t.taskId];
      if (!cur || normalizeTaskStatus(cur.status) !== 'running') continue;
      const phase = normalizeLegacyPhase('running', cur.phase);
      // 锁内重查：过滤后到加锁之间可能已被重试/重新认领/续心跳，避免误标 resume-uncertain。
      if (phase === 'retrying') continue;
      if (heartbeatAgeSec(cur, now) * 1000 <= 2 * Math.max(1000, Number(heartbeatPeriodMs) || 30000)) continue;
      const leaseNow = cur.lease && typeof cur.lease === 'object' ? cur.lease : null;
      const ownerNow = leaseNow ? Number(leaseNow.ownerPid) || 0 : 0;
      if (ownerNow && ownerNow !== process.pid && pidAlive(ownerNow)) continue;
      const cid = String(cur.cid || cur.conversationId || '');
      if (phase === 'answer_stopped') {
        cur.phase = 'answer_stopped';
        cur.lease = null;
        cur.lastRecoveryAction = 'orphan-watchdog-answer-stopped-kept';
        cur.updatedAt = nowIso;
        cur.heartbeatAt = nowIso;
        out.push(cur.taskId);
        events.push({ taskId: cur.taskId, action: 'orphan-answer-stopped-kept' });
        continue;
      }
      if (['claimed', 'preparing', 'uploading', 'queue-wait'].includes(phase) || sendingWithoutSubmitMark(cur, phase)) {
        cur.phase = 'retrying';
        cur.resumePhase = phase;
        cur.resumeUncertain = false;
        cur.reason = 'orphan-watchdog';
        cur.errorCode = 'page-recovery-required';
        cur.retryAttempts = Number(cur.retryAttempts || 0) + 1;
        cur.lease = null;
        cur.eligibleAt = nowIso;
        cur.lastRecoveryAction = 'orphan-watchdog-requeue';
        cur.updatedAt = nowIso;
        out.push(cur.taskId);
        events.push({ taskId: cur.taskId, action: 'orphan-requeue', phase: 'retrying' });
        continue;
      }
      if (cid && phase !== 'sending' && /^(sent|generating|waiting_answer|recovering_page|recover-wait)$/.test(phase)) {
        cur.phase = 'recover-wait';
        cur.reason = 'orphan-watchdog';
        cur.errorCode = 'page-recovery-required';
        cur.lease = null;
        cur.lastRecoveryAction = 'orphan-watchdog-recover-wait';
        cur.updatedAt = nowIso;
        cur.heartbeatAt = nowIso;
        out.push(cur.taskId);
        events.push({ taskId: cur.taskId, action: 'orphan-recover-wait', phase: 'recover-wait' });
        continue;
      }
      cur.status = 'blocked';
      cur.phase = 'blocked_runtime';
      cur.reason = 'resume-uncertain';
      cur.errorCode = 'resume-uncertain';
      cur.resumePhase = phase;
      cur.resumeUncertain = true;
      cur.blockedAt = cur.blockedAt || nowIso;
      cur.lease = null;
      cur.nextAction = '请确认页面会话中是否已出现本次请求的用户消息；确认后请调用 glm_cancel 取消并在新会话重新提交（系统不会自动重发）';
      cur.lastRecoveryAction = 'orphan-watchdog-resume-uncertain-blocked';
      cur.updatedAt = nowIso;
      cur.heartbeatAt = nowIso;
      out.push(cur.taskId);
      events.push({ taskId: cur.taskId, action: 'orphan-resume-uncertain-blocked', phase: 'blocked_runtime' });
    }
  });
  for (const ev of events) logEvent({ ...ev, reason: 'periodic-scan' });
  return out;
}

// 保留期裁剪：只清终态；活跃/重试/阻塞/待决策永不清理；待决策引用的候选/旧任务不清理。
export async function pruneTasks(days = 7, { undeliveredDoneRetentionDays = 30, now = Date.now() } = {}) {
  const retention = Math.max(0, Number(days) || 0);
  if (!retention) return { removed: 0, removedIds: [] };
  const nowMs = Number.isFinite(Number(now)) ? Number(now) : Date.now();
  const cutoff = nowMs - retention * 24 * 3600 * 1000;
  const undelivDays = Math.max(retention, Number(undeliveredDoneRetentionDays) || 30);
  const undelivCutoff = nowMs - undelivDays * 24 * 3600 * 1000;
  return mutateTasks((d) => {
    const protectedIds = new Set();
    for (const t of Object.values(d.tasks || {})) {
      if (!t) continue;
      if (String(t.phase || '') === 'awaiting-duplicate-decision') {
        if (t.targetTaskId) protectedIds.add(String(t.targetTaskId));
        if (t.duplicateOf) protectedIds.add(String(t.duplicateOf));
        for (const c of (Array.isArray(t.duplicateCandidates) ? t.duplicateCandidates : [])) {
          if (c && c.taskId) protectedIds.add(String(c.taskId));
        }
      }
    }
    const removedIds = [];
    let expiredUndelivered = 0;
    for (const [id, t] of Object.entries(d.tasks)) {
      if (!t) continue;
      const st = normalizeTaskStatus(t.status);
      if (!TERMINAL_STATES.includes(st)) continue;
      if (protectedIds.has(String(id))) continue;
      if (String(t.phase || '') === 'awaiting-duplicate-decision') continue;
      const ts = Date.parse(t.finishedAt || t.updatedAt || t.createdAt || '') || 0;
      if (st === 'done' && t.deliveryState !== 'delivered' && t.deliveryState !== 'expired') {
        // 未交付 done 有绝对保留期（默认 30 天），到期按常规裁剪删除，避免台账无界增长。
        if (!ts || ts >= undelivCutoff) continue;
        t.resultLen = String(t.result || '').length;
        t.result = '';
        t.expiredUndelivered = true;
        expiredUndelivered++;
      }
      if (ts && ts < cutoff) { delete d.tasks[id]; removedIds.push(id); }
    }
    return { removed: removedIds.length, removedIds, expiredUndelivered };
  });
}

// 0.11.2（R4 P1）：任务生命周期过期收尾——运行期（调度器 tick 节流调用）与启动恢复前都会使用。
// 默认：running/queued 总寿命 taskMaxTtlSec(3600s)；recover-wait 等待上限 recoverWaitMaxSec(1800s)；blocked 最长 staleBlockedMaxAgeSec(86400s)。
// hardTimeoutSec>0 的任务一律跳过（由调度器 hard-timeout 分支统一落终态，含 blocked）；运行期 TTL 过期要求心跳陈旧（>=60s），避免误杀活跃 runner。
export async function expireStaleTasks({ now = Date.now(), cfg = null } = {}) {
  let c = cfg;
  if (!c || typeof c !== 'object') {
    try { c = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8').replace(/^\uFEFF/, '')); } catch { c = {}; }
  }
  const ttlSec = Math.max(60, Number(c.taskMaxTtlSec) || 3600);
  const recoverSec = Math.max(30, Number(c.recoverWaitMaxSec) || 1800);
  const blockedSec = Math.max(60, Number(c.staleBlockedMaxAgeSec) || 86400);
  const expired = [];
  const tasks = readTasks().tasks || {};
  for (const t of Object.values(tasks)) {
    if (!t || t.mergedInto) continue;
    const st = normalizeTaskStatus(t.status);
    if (TERMINAL_STATES.includes(st)) continue;
    const createdMs = Date.parse(t.createdAt || '') || 0;
    if (!createdMs) continue;
    const ageSec = (now - createdMs) / 1000;
    const phase = String(t.phase || '');
    const hard = Number(t.hardTimeoutSec) || 0;
    let code = '';
    if (st === 'suspended') {
      // 0.11.6：挂起不参与通用 TTL；仅 suspendExpiresAt（24h）到期转 timeout(suspended-expired)
      const expMs = Date.parse(t.suspendExpiresAt || '') || ((Date.parse(t.suspendedAt || '') || 0) ? ((Date.parse(t.suspendedAt || '') || 0) + (Number(c.suspendMaxAgeSec) || 86400) * 1000) : 0);
      if (!(expMs && now >= expMs)) continue;
      code = 'suspended-expired';
    }
    if (hard > 0 && !code) continue; // 显式硬超时任务统一由调度器 hard-timeout 分支落终态（含 blocked），不参与通用过期
    if (st === 'blocked') {
      if (ageSec > blockedSec) code = 'blocked-stale-expired';
    } else if (st === 'suspended') {
      // code 已在前面赋值（到期）
    } else if (st === 'running' && phase === 'recover-wait') {
      const sinceMs = Date.parse(t.recoverWaitSince || '') || createdMs;
      if ((now - sinceMs) / 1000 > recoverSec) code = 'recover-wait-expired';
      if (!code && ageSec > ttlSec) code = 'task-ttl-expired';
    } else if (ageSec > ttlSec) {
      // 运行期防误杀：running 心跳仍新鲜（<60s）说明 runner 仍在工作，本轮不判死；心跳陈旧/缺失才过期。
      const hbMs = Date.parse(t.heartbeatAt || t.updatedAt || t.createdAt || '') || 0;
      if (st !== 'running' || !hbMs || now - hbMs >= 60000) code = 'task-ttl-expired';
    }
    if (!code) continue;
    const out = await finalizeTask(t.taskId, 'timeout', '', code, {
      errorCode: code,
      nextAction: code === 'suspended-expired' ? '任务挂起超时（24h）已终止；如需继续请重新发起任务（将新建会话/重新生成）' : '任务超过生命周期上限已终止（不自动重发）；如需结果请在调用方重新提交',
    }).catch(() => null);
    if (out && out.ok) {
      try {
        appendJsonLog(path.join(ROOT, 'output', 'agent-audit.log'), {
          ts: new Date(now).toISOString(), action: 'task-expired', taskId: t.taskId, agentId: t.agentId,
          errorCode: code, ageSec: Math.round(ageSec), phase,
        }, { rootDir: path.join(ROOT, 'output') });
      } catch { /* ignore */ }
      expired.push({ taskId: t.taskId, agentId: t.agentId, errorCode: code, ageSec: Math.round(ageSec) });
    } else {
      try {
        appendJsonLog(LOG, { ts: new Date(now).toISOString(), action: 'task-expire-skipped', taskId: t.taskId, errorCode: code }, { rootDir: path.join(ROOT, 'output') });
      } catch { /* ignore */ }
    }
  }
  return { ok: true, expired };
}
