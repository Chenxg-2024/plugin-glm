// 0.10.1 autoRecovery 账本：阻塞自动恢复退避、耗尽、重武装与防抖动（纯函数，离线可测）。
export const CHROME_RECOVERY_CODES = ['chrome-unavailable', 'chrome-start-failed', 'cdp-timeout', 'chrome-port-foreign', 'cdp-down', 'chrome-down'];
export const UPLOAD_RECOVERY_CODES = ['upload-failed', 'upload-timeout'];
export const PAGE_RECOVERY_CODES = ['page-budget', 'page-budget-full'];
export const RECOVERABLE_RUNTIME_CODES = [...CHROME_RECOVERY_CODES, ...UPLOAD_RECOVERY_CODES, ...PAGE_RECOVERY_CODES];
export const CHROME_BACKOFF = [5, 10, 30, 60];
export const UPLOAD_BACKOFF = [15, 30, 60, 120, 300];
export const CHROME_TOTAL_MAX = 20;
export const UPLOAD_MAX_COUNT = 5;
export const RECOVERY_FLAP_WINDOW_MS = 10 * 60 * 1000;
export const RECOVERY_FLAP_THRESHOLD = 3;

export const LEGACY_ERROR_CODE_MAP = {
  'page-budget-full': 'page-budget',
  'port-foreign': 'chrome-port-foreign',
  'cdp-down': 'cdp-timeout',
  'chrome-down': 'chrome-unavailable',
  'conversation-drift-during-wait': 'conversation-drift',
  'upload-card-missing': 'upload-failed',
  'chrome-starting': '',
};

export const CLOSED_ERROR_CODES = [
  'chrome-unavailable', 'chrome-start-failed', 'cdp-timeout', 'chrome-port-foreign',
  'upload-failed', 'upload-timeout', 'page-budget', 'recovery-flapping', 'duplicate-merged', 'invalid-agent',
  'invalid-files', 'login-required', 'model-unavailable', 'resume-uncertain', 'answer-stopped',
  'page-recovery-required', 'reply-timeout', 'conversation-drift', 'no-content', 'canceled',
  'page-user-interference', 'empty-result', 'task-not-found', 'invalid-request', 'invalid-target-task',
  'candidate-unavailable', 'generating-unknown', 'send-lost', 'page-not-writable', 'concurrency-timeout',
  'page-budget-timeout', 'hard-timeout', 'lease-takeover', 'runner-error', 'task-error', 'glm-unavailable',
  'platform-waf-blocked',
];
const CLOSED_SET = new Set(CLOSED_ERROR_CODES);

export function normalizeLegacyErrorCode(code) {
  const raw = String(code == null ? '' : code).trim();
  if (!raw) return '';
  return LEGACY_ERROR_CODE_MAP[raw] || raw;
}

export function isClosedErrorCode(code) {
  return CLOSED_SET.has(normalizeLegacyErrorCode(code));
}

export function recoveryClass(errorCode) {
  const c = normalizeLegacyErrorCode(errorCode);
  if (c === 'page-budget' || c === 'page-budget-timeout') return 'page';
  if (UPLOAD_RECOVERY_CODES.includes(c)) return 'upload';
  if (['chrome-unavailable', 'chrome-start-failed', 'cdp-timeout', 'chrome-port-foreign'].includes(c)) return 'chrome';
  return '';
}

export function initialAutoRecovery() {
  return { count: 0, lastAt: '', nextAt: '', backoffSec: 0, exhausted: false, totalCount: 0, flapCount: 0 };
}

export function normalizeAutoRecovery(raw) {
  const base = initialAutoRecovery();
  const ar = raw && typeof raw === 'object' ? raw : {};
  return {
    count: Math.max(0, Number(ar.count) || 0),
    lastAt: String(ar.lastAt || ''),
    nextAt: String(ar.nextAt || ''),
    backoffSec: Math.max(0, Number(ar.backoffSec) || 0),
    exhausted: !!ar.exhausted,
    totalCount: Math.max(0, Number(ar.totalCount) || 0),
    flapCount: Math.max(0, Number(ar.flapCount) || 0),
  };
}

export function isExhaustedAutoRecovery(ar) {
  return !!(ar && ar.exhausted === true);
}

// 进入可恢复阻塞时更新账本：Chrome 类按 totalCount 达 20 即耗尽（阈值，重下单不重置可超过 20）；
// 上传/页面类按 count 达 5 即耗尽。耗尽后停止自动 requeue，nextAt 清空。
export function onBlocked(prev, errorCode, now = Date.now()) {
  const norm = normalizeLegacyErrorCode(errorCode);
  const cls = recoveryClass(norm);
  const ar = normalizeAutoRecovery(prev);
  if (!cls) return { autoRecovery: ar, cls: '', exhausted: ar.exhausted };
  ar.count += 1;
  ar.totalCount += 1;
  ar.lastAt = new Date(now).toISOString();
  let backoff = 0;
  if (cls === 'chrome') {
    if (ar.totalCount >= CHROME_TOTAL_MAX) ar.exhausted = true;
    else backoff = CHROME_BACKOFF[Math.min(CHROME_BACKOFF.length - 1, Math.max(0, ar.count - 1))];
  } else {
    if (ar.count >= UPLOAD_MAX_COUNT) ar.exhausted = true;
    else backoff = UPLOAD_BACKOFF[Math.min(UPLOAD_BACKOFF.length - 1, Math.max(0, ar.count - 1))];
  }
  ar.backoffSec = ar.exhausted ? 0 : backoff;
  ar.nextAt = ar.exhausted ? '' : new Date(now + backoff * 1000).toISOString();
  return { autoRecovery: ar, cls, exhausted: ar.exhausted };
}

// 是否允许本轮自动恢复尝试（探测定时到点/不因耗尽禁用）。
export function canAutoRetry(task, now = Date.now()) {
  if (!task || String(task.status || '') !== 'blocked') return false;
  if (task.resumeUncertain === true) return false;
  const code = normalizeLegacyErrorCode(task.errorCode || task.reason || '');
  const cls = recoveryClass(code);
  if (!cls) return false;
  const ar = normalizeAutoRecovery(task.autoRecovery);
  if (ar.exhausted) return false;
  if (!ar.nextAt) return true;
  const at = Date.parse(ar.nextAt) || 0;
  return !at || now >= at;
}

export function retryAfterSecOf(task, now = Date.now()) {
  const ar = normalizeAutoRecovery(task && task.autoRecovery);
  if (ar.exhausted || !ar.nextAt) return 0;
  const at = Date.parse(ar.nextAt) || 0;
  return at ? Math.max(0, Math.ceil((at - now) / 1000)) : 0;
}

// 用户显式重下单/重新武装：只重置 count/exhausted/nextAt，保留 totalCount（(b) 语义）。
export function rearmForUser(prev, now = Date.now()) {
  const ar = normalizeAutoRecovery(prev);
  return { ...ar, count: 0, exhausted: false, backoffSec: 0, nextAt: new Date(now).toISOString() };
}

// 外部状态变化（Chrome 新代际/登录 out→in/模型恢复/新任务）：重置 count 与 totalCount。
export function rearmForExternalChange(prev, now = Date.now()) {
  const ar = normalizeAutoRecovery(prev);
  return { ...ar, count: 0, totalCount: 0, exhausted: false, backoffSec: 0, nextAt: new Date(now).toISOString() };
}

// 防抖动：同一任务 10 分钟内相同恢复迁移键 ≥3 次 → 判 recovery-flapping，停止自动恢复。
export function detectFlapping(task, key = 'recover-requeue', now = Date.now()) {
  const hist = Array.isArray(task && task.recoveryHistory) ? task.recoveryHistory : [];
  const k = String(key || '');
  const recent = hist.filter((h) => h && (String(h.action || '') === k || String(h.reason || '') === k || String(h.to || '').startsWith(k)) && now - (Date.parse(h.at || '') || 0) <= RECOVERY_FLAP_WINDOW_MS);
  const ar = normalizeAutoRecovery(task && task.autoRecovery);
  if (recent.length + 1 >= RECOVERY_FLAP_THRESHOLD) {
    return { flapping: true, autoRecovery: { ...ar, flapCount: ar.flapCount + 1, exhausted: true, nextAt: '', backoffSec: 0 } };
  }
  return { flapping: false, autoRecovery: ar };
}

// 环境类阻塞恢复成功时调用：保留 count/totalCount（上传/页面类需跨 requeue 累计到 5 才耗尽；Chrome 类由 totalCount 阈值兜底）；
// 仅清空下次重试排期并记录 lastAt。外部状态变化/用户重下单分别通过 rearmForExternalChange / rearmForUser 重置。
export function onRecovered(prev, now = Date.now()) {
  const ar = normalizeAutoRecovery(prev);
  return { ...ar, backoffSec: 0, nextAt: '', lastAt: new Date(now).toISOString() };
}

export function exhaustedNextAction(errorCode) {
  const c = normalizeLegacyErrorCode(errorCode);
  if (recoveryClass(c) === 'chrome') {
    return '自动恢复已达上限；Chrome/环境/登录状态变化后将重置并自动继续，或取消后重新下单/传 duplicatePolicy:"new" 新建';
  }
  return '自动恢复已暂停（连续重试达到上限）；环境恢复后或用户重新下单/取消后重新下单将自动继续';
}

export function autoRecoverySummary(ar) {
  const a = normalizeAutoRecovery(ar);
  return { count: a.count, totalCount: a.totalCount, exhausted: a.exhausted, nextAt: a.nextAt, backoffSec: a.backoffSec, flapCount: a.flapCount };
}
