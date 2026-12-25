// 0.11.4 调度器硬化纯函数：漂移/可见性/Chrome flapping/上传时限常量（可单测）
export function clampUploadTimeoutSec(v, def = 600) {
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return Math.min(1800, Math.max(30, Number(def) || 600));
  return Math.min(1800, Math.max(30, Math.round(n)));
}

export function buildPageDrift({ expectedCid = '', currentCid = '', targetId = '', stage = 'wait', action = 'readonly-recover', recoverable = false, cause = '' } = {}) {
  return {
    at: new Date().toISOString(),
    stage: String(stage || 'wait').slice(0, 32),
    expectedCid: String(expectedCid || '').slice(0, 64),
    currentCid: String(currentCid || '').slice(0, 64),
    targetId: String(targetId || '').slice(0, 64),
    action: String(action || 'readonly-recover').slice(0, 64),
    recoverable: !!recoverable,
    cause: String(cause || '').slice(0, 120),
  };
}

export function classifyDriftFailure(msg = '') {
  const text = String(msg || '');
  if (/no target with given id|session with given id|target.*?(not|isn.?t).*found/i.test(text)) return 'transient';
  if (/not.?found|不存在|无效|invalid|no.?such|conversation.?missing|已失效/i.test(text)) return 'permanent';
  if (/chrome|cdp|ECONN|target.?closed|target.?crashed|page.?crashed|session.?closed|execution context|browser|websocket|disconnect|timeout|timed out/i.test(text)) return 'transient';
  return 'transient';
}

export function recordRestartHistory(history = [], atMs = Date.now(), windowMs = 600000) {
  const arr = (Array.isArray(history) ? history : []).map((x) => Number(x)).filter((x) => Number.isFinite(x) && atMs - x < windowMs);
  arr.push(Number(atMs));
  return computeFlapping(arr, atMs + 1, windowMs, 3).recent;
}

export function computeFlapping(history = [], nowMs = Date.now(), windowMs = 600000, threshold = 3) {
  const arr = (Array.isArray(history) ? history : []).map((x) => Number(x)).filter((x) => Number.isFinite(x) && x <= nowMs && nowMs - x < windowMs).sort((a, b) => a - b);
  return { recent: arr, count: arr.length, flapping: arr.length >= threshold };
}

export function decideDriftRecovery({ attempt = 1, limit = 5, recoverSucceeded = false, causeKind = 'permanent', nowMs = Date.now(), endMs = Infinity } = {}) {
  if (recoverSucceeded && attempt <= limit && nowMs < endMs) return { action: 'continue', blocked: false, noResend: true, errorCode: 'conversation-drift', recoveryAction: 'readonly-recover' };
  if (causeKind === 'transient' && attempt < limit && nowMs < endMs) return { action: 'retry', blocked: false, noResend: true, errorCode: 'conversation-drift', recoveryAction: 'readonly-recover' };
  return { action: 'blocked', blocked: true, noResend: true, errorCode: 'conversation-drift', recoveryAction: 'manual' };
}

export function decidePageActivation({ configFlag = false, activated = false, pages = [], targetId = '' } = {}) {
  if (configFlag !== true) return { allow: false, reason: 'default-off' };
  if (!targetId) return { allow: false, reason: 'no-target' };
  if (activated) return { allow: false, reason: 'once-per-task' };
  const external = (Array.isArray(pages) ? pages : []).some((x) => x && x.type === 'page' && String(x.id || '') !== String(targetId) && !/chatglm\.cn/i.test(String(x.url || '')));
  if (external) return { allow: false, reason: 'external-page' };
  return { allow: true, reason: 'ok' };
}

export function summarizeTaskPage(t, nowMs = Date.now()) {
  const x = t && typeof t === 'object' ? t : {};
  const heartbeatMs = Date.parse(x.heartbeatAt || x.updatedAt || x.createdAt || '') || 0;
  const cid = String(x.cid || x.conversationId || '');
  return {
    state: String(x.phase || x.status || ''),
    pageDrift: x.pageDrift && typeof x.pageDrift === 'object' ? x.pageDrift : null,
    lastErrorCode: String(x.errorCode || ''),
    heartbeatAgeSec: heartbeatMs ? Math.max(0, Math.round((nowMs - heartbeatMs) / 1000)) : null,
    conversationUrl: cid ? ('https://chatglm.cn/chat/general/' + encodeURIComponent(cid)) : '',
  };
}
