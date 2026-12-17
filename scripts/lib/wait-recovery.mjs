// v8：等待回复的页面丢失/漂移恢复；不重发，只重开原会话继续等原 baseline。
export function isRecoverableWaitError(e) {
  const code = String((e && e.code) || '');
  if (['cdp-disconnected', 'target-closed', 'page-closed', 'conversation-drift-during-wait'].includes(code)) return true;
  const msg = String((e && e.message) || e || '');
  return /cdp-disconnected|conversation-drift-during-wait|websocket.*(?:closed|error)|target (?:closed|not found)|page.*(?:closed|crash)/i.test(msg);
}

// maxAttempts = 恢复次数；总等待次数 = 1 + maxAttempts。
export async function waitWithPageRecovery({ waitOnce, recoverPage, deadline = 0, maxAttempts = 2, log = () => {} } = {}) {
  if (typeof waitOnce !== 'function') throw new Error('waitOnce required');
  if (typeof recoverPage !== 'function') throw new Error('recoverPage required');
  let attempt = 0;
  let lastError = null;
  for (;;) {
    const remainingSec = deadline ? Math.max(1, Math.ceil((deadline - Date.now()) / 1000)) : 0;
    try {
      return await waitOnce({ attempt: attempt + 1, remainingSec });
    } catch (e) {
      lastError = e;
      if (!isRecoverableWaitError(e)) throw e;
      if (attempt >= maxAttempts) break;
      if (deadline && Date.now() >= deadline - 1000) break;
      attempt += 1;
      try { log({ attempt, error: e }); } catch { /* ignore */ }
      try {
        await recoverPage(attempt, e);
      } catch (recoverError) {
        try { log({ attempt, error: recoverError, recover: true }); } catch { /* ignore */ }
        throw e;
      }
    }
  }
  throw lastError || new Error('wait-recovery-failed');
}
