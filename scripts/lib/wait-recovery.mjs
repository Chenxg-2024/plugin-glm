// v8：等待回复的页面丢失/漂移恢复；不重发，只重开原会话继续等原 baseline。
export function isRecoverableWaitError(e) {
  const code = String((e && e.code) || '');
  if (['cdp-disconnected', 'target-closed', 'page-closed', 'conversation-drift-during-wait', 'send-lost-during-wait'].includes(code)) return true;
  const msg = String((e && e.message) || e || '');
  return /cdp-disconnected|conversation-drift-during-wait|send-lost-during-wait|websocket.*(?:closed|error)|target (?:closed|not found)|page.*(?:closed|crash)/i.test(msg);
}

// maxAttempts = 恢复次数；总等待次数 = 1 + maxAttempts。
export async function waitWithPageRecovery({ waitOnce, recoverPage, deadline = 0, maxAttempts = 2, log = () => {} } = {}) {
  if (typeof waitOnce !== 'function') throw new Error('waitOnce required');
  if (typeof recoverPage !== 'function') throw new Error('recoverPage required');
  let attempt = 0;
  let lastError = null;
  let finalProbeUsed = false;
  let totalRecoveries = 0;
  const hardCap = Math.max(8, Number(maxAttempts) * 4);
  for (;;) {
    const remainingSec = deadline ? Math.max(1, Math.ceil((deadline - Date.now()) / 1000)) : 0;
    try {
      return await waitOnce({ attempt: attempt + 1, remainingSec });
    } catch (e) {
      lastError = e;
      if (!isRecoverableWaitError(e)) throw e;
      // R5：页内 send-lost 只是“待核查”信号——只有 recoverPage 入口探测确认（lostConfirmed=true）才可上抛；
      // 未确认的 send-lost 继续走 recoverPage(expectedCid) 复核。
      const isSendLost = String((e && e.code) || '') === 'send-lost-during-wait';
      if (isSendLost && e.lostConfirmed === true) throw e;
      if (attempt >= maxAttempts) {
        if (isSendLost && !finalProbeUsed) {
          finalProbeUsed = true;
          attempt += 1;
          try {
            await recoverPage(attempt, e);
          } catch (recoverError) {
            try { log({ attempt, error: recoverError, recover: true }); } catch { /* ignore */ }
            if (recoverError && recoverError.lostConfirmed === true) throw recoverError;
            throw e;
          }
          continue;
        }
        break;
      }
      if (deadline && Date.now() >= deadline - 1000) break;
      if (totalRecoveries >= hardCap) break; // 全局恢复次数硬上限（无 deadline 时也绝不无限循环）
      attempt += 1;
      totalRecoveries += 1;
      try { log({ attempt, error: e }); } catch { /* ignore */ }
      try {
        const rr = await recoverPage(attempt, e);
        // 仅当 recoverPage 明确回报已确认落地（landedConfirmed）才复位连续失败计数；仍受 hardCap 与 deadline 双重约束。
        if (rr && rr.landedConfirmed === true && totalRecoveries < hardCap) { attempt = 0; finalProbeUsed = false; }
      } catch (recoverError) {
        try { log({ attempt, error: recoverError, recover: true }); } catch { /* ignore */ }
        // 0.11.3：恢复入口探测确认无本轮新增 → 立即上抛 send-lost，不再无限 recover-wait。
        if (recoverError && String(recoverError.code || '') === 'send-lost-during-wait' && recoverError.lostConfirmed === true) throw recoverError;
        throw e;
      }
    }
  }
  throw lastError || new Error('wait-recovery-failed');
}
