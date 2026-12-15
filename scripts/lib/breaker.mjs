// 0.8.9 熔断状态机：closed → open → half-open → closed/open；无零实例豁免。
export function createBreaker(store = {}, opts = {}) {
  const maxFailures = Math.max(1, Number(opts.maxFailures) || 3);
  const cooldownMs = Math.max(1000, Number(opts.cooldownMs) || 60000);
  const now = typeof opts.now === 'function' ? opts.now : Date.now;
  if (!store || typeof store !== 'object') store = {};
  if (!['closed', 'open', 'half-open'].includes(store.state)) store.state = 'closed';
  if (!Number.isFinite(Number(store.failures))) store.failures = 0;
  if (store.openedAt === undefined) store.openedAt = null;

  return {
    state() { return store.state; },
    snapshot() { return { ...store }; },
    onSuccess() {
      store.state = 'closed';
      store.failures = 0;
      store.openedAt = null;
      return store.state;
    },
    onFailure() {
      store.failures = Number(store.failures || 0) + 1;
      if (store.failures >= maxFailures) {
        store.state = 'open';
        store.openedAt = now();
      }
      return store.state;
    },
    canAttempt() {
      if (store.state === 'closed') return true;
      if (store.state === 'open') {
        const opened = Number(store.openedAt) || 0;
        if (opened && now() - opened >= cooldownMs) {
          store.state = 'half-open';
          return true;
        }
        return false;
      }
      return false; // half-open 只允许一次，失败回 open，成功 close
    },
    onAttempt() {
      store.lastAttemptAt = now();
      if (store.state === 'half-open') store.halfOpenAttemptedAt = now();
    },
  };
}
