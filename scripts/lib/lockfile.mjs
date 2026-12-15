// 0.8.9 跨进程锁：wx 原子创建 + PID/启动时间校验 + 续租 + 超时拒绝。
import fs from 'node:fs';
import path from 'node:path';

export function selfOwner() {
  return {
    pid: process.pid,
    processStartTime: Math.round(Date.now() - process.uptime() * 1000),
  };
}

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

function alive(pid) {
  try { process.kill(Number(pid), 0); return true; } catch (e) { return e && (e.code === 'EPERM' || e.code === 'EACCES'); }
}

function sameOwner(info, owner) {
  if (!info || Number(info.pid) !== Number(owner.pid)) return false;
  const a = Number(info.processStartTime) || 0;
  const b = Number(owner.processStartTime) || 0;
  if (!a || !b) return false;
  return Math.abs(a - b) <= 2000;
}

export async function acquire(lockPath, owner = selfOwner(), opts = {}) {
  const ttlMs = Math.max(1000, Number(opts.ttlMs) || 180000);
  const renewMs = Math.max(1000, Number(opts.renewMs) || 10000);
  const waitMs = Math.max(0, Number(opts.waitMs) || 200000);
  const doSleep = typeof opts.sleep === 'function' ? opts.sleep : sleep;
  const now = typeof opts.now === 'function' ? opts.now : Date.now;
  const nonce = String(opts.nonce || (process.pid + '-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8)));
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  const deadline = now() + waitMs;
  let timer = null;

  const write = () => {
    const at = new Date(now()).toISOString();
    fs.writeFileSync(lockPath, JSON.stringify({
      pid: owner.pid,
      processStartTime: owner.processStartTime,
      at,
      renewAt: at,
      nonce,
    }), { encoding: 'utf8', flag: 'wx' });
  };
  const touch = () => {
    try {
      const info = JSON.parse(fs.readFileSync(lockPath, 'utf8').replace(/^\uFEFF/, ''));
      if (info && info.nonce === nonce) {
        info.renewAt = new Date(now()).toISOString();
        const tmp = lockPath + '.' + process.pid + '.tmp';
        fs.writeFileSync(tmp, JSON.stringify(info), 'utf8');
        fs.renameSync(tmp, lockPath);
      }
    } catch { /* ignore */ }
  };

  for (;;) {
    try {
      write();
      timer = setInterval(touch, renewMs);
      if (timer.unref) timer.unref();
      return {
        nonce,
        lockPath,
        renew: touch,
        release() {
          if (timer) { clearInterval(timer); timer = null; }
          try {
            const info = JSON.parse(fs.readFileSync(lockPath, 'utf8').replace(/^\uFEFF/, ''));
            if (info && info.nonce === nonce) fs.unlinkSync(lockPath);
          } catch { /* ignore */ }
        },
      };
    } catch (e) {
      if (!e || e.code !== 'EEXIST') throw e;
      let info = null;
      try { info = JSON.parse(fs.readFileSync(lockPath, 'utf8').replace(/^\uFEFF/, '')); } catch { info = null; }
      const age = info ? (now() - Date.parse(info.renewAt || info.at || '')) : Infinity;
      const stale = !info || !alive(info.pid) || age > ttlMs;
      if (stale) {
        try { fs.unlinkSync(lockPath); } catch { /* ignore */ }
        continue;
      }
      if (now() >= deadline) {
        const err = new Error('lock-timeout');
        err.code = 'lock-timeout';
        throw err;
      }
      await doSleep(100);
    }
  }
}

export function lockInfo(lockPath) {
  try { return JSON.parse(fs.readFileSync(lockPath, 'utf8').replace(/^\uFEFF/, '')); }
  catch { return null; }
}
