// 0.8.10-fixed-v3：统一 JSON 文件锁（tasks.json / agents.json / tabs.json）。
// 正常路径 O_EXCL 建锁；删除/重命名受限时支持 rename 接管、overwrite 接管（写前重读 + 回读确认）
// 与释放失败写 released 标记，避免 safe-delete 限流下死锁。
import fs from 'node:fs';
import path from 'node:path';

function sleepSync(ms) {
  if (!ms) return;
  try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); }
  catch { const end = Date.now() + ms; while (Date.now() < end) { /* busy wait */ } }
}

function parseAtMs(at) {
  if (typeof at === 'number' && Number.isFinite(at)) return at;
  if (typeof at === 'string' && at.trim()) {
    const s = at.trim();
    if (/^\d+$/.test(s)) return Number(s);
    const t = Date.parse(s);
    return Number.isFinite(t) ? t : NaN;
  }
  return NaN;
}

function resolveFsOps(overrides) {
  if (!overrides) return fs;
  return new Proxy(fs, {
    get(target, prop) {
      const base = prop in overrides ? overrides[prop] : target[prop];
      return typeof base === 'function' ? base.bind(prop in overrides ? overrides : target) : base;
    },
  });
}

export function acquireFileLock({
  lockPath,
  label = 'lock',
  timeoutMs = 3000,
  retryMs = 20,
  staleMs = 10000,
  corruptStaleMs = staleMs,
  deadPidTakeover = true,
  samePidTakeover = true,
  maxAliveStaleMs = null,
  fsOps = null,
  log = () => {},
  timeoutMessage = '',
  busyReason = '',
  kill = null,
} = {}) {
  if (!lockPath) throw new Error('lockPath-required');
  const F = resolveFsOps(fsOps);
  const K = typeof kill === 'function' ? kill : (pid, sig) => process.kill(pid, sig);
  const emit = (event) => { try { log({ lock: label, ...event }); } catch { /* ignore */ } };
  const aliveCapMs = Math.max(1000, Number(maxAliveStaleMs) || Math.max(Number(staleMs) * 10, 60000));
  function absStale(cur) {
    if (!cur || cur.missing) return false;
    if (!(Number(cur.mtimeAge) > aliveCapMs)) return false;
    const atMs = parseAtMs(cur.info && cur.info.at);
    if (Number.isFinite(atMs) && Date.now() - atMs <= aliveCapMs) return false;
    return true;
  }

  function pidState(pid) {
    const n = Number(pid);
    if (!Number.isFinite(n) || n <= 0) return 'none';
    try { K(n, 0); return 'alive'; }
    catch (e) {
      const code = e && e.code;
      if (code === 'EPERM' || code === 'EACCES') return 'alive';
      if (code === 'ESRCH') return 'dead';
      return 'alive'; // 保守：未知错误按存活，不抢锁
    }
  }

  function readLock() {
    let st = null;
    try { st = F.statSync(lockPath); } catch (e) { return { missing: true }; }
    let info = null;
    let corrupt = false;
    try { info = JSON.parse(F.readFileSync(lockPath, 'utf8')); } catch { corrupt = true; }
    return { missing: false, info, corrupt, mtimeAge: Math.max(0, Date.now() - Number(st.mtimeMs || 0)) };
  }

  function cleanupArtifacts() {
    try {
      const dir = path.dirname(lockPath);
      const base = path.basename(lockPath);
      for (const name of F.readdirSync(dir)) {
        if (name.startsWith(base + '.takeover-') || name.startsWith(base + '.stale-')) {
          try { F.unlinkSync(path.join(dir, name)); } catch { /* best effort */ }
        }
      }
    } catch { /* best effort */ }
  }

  function makeRelease() {
    let done = false;
    return () => {
      if (done) return;
      done = true;
      // 释放前先校验归属：他人锁不删/不移；损坏锁按本进程锁释放。
      const cur = readLock();
      if (cur.missing) return;
      if (cur.corrupt) emit({ action: 'lock-release-corrupt' });
      else if (cur.info && cur.info.released !== true) {
        const pid = Number(cur.info.pid) || 0;
        if (pid && pid !== process.pid) { emit({ action: 'lock-release-foreign', pid }); return; }
      }
      try { F.unlinkSync(lockPath); cleanupArtifacts(); return; } catch (e) {
        emit({ action: 'lock-release-failed', error: String((e && e.message) || e) });
      }
      try { F.renameSync(lockPath, lockPath + '.stale-' + Date.now()); cleanupArtifacts(); return; } catch { /* fall through */ }
      const marker = JSON.stringify({ pid: 0, at: 0, released: true });
      try {
        F.writeFileSync(lockPath, marker, { flag: 'r+' });
        try { F.truncateSync(lockPath, Buffer.byteLength(marker)); } catch { /* ignore */ }
        emit({ action: 'lock-released-marker' });
      } catch (e2) {
        emit({ action: 'lock-release-marker-failed', error: String((e2 && e2.message) || e2) });
      }
    };
  }

  function tryTakeover(mode, expected) {
    const expectedInfo = expected && expected.info ? expected.info : null;
    const expPid = expectedInfo ? Number(expectedInfo.pid) || 0 : 0;
    const dst = lockPath + '.takeover-' + mode + '-' + Date.now() + '-' + Math.random().toString(36).slice(2, 6);
    let renamed = false;
    try {
      F.renameSync(lockPath, dst);
      renamed = true;
    } catch (e) {
      if (e && e.code === 'ENOENT') return { ok: true, owned: false };
    }
    if (renamed) {
      // rename 后归属复核：确认被搬走的文件确为预期锁，没有在他进程重建后被误搬；若是则归还并放弃。
      let movedInfo = null;
      let movedCorrupt = false;
      try { movedInfo = JSON.parse(F.readFileSync(dst, 'utf8')); } catch { movedCorrupt = true; }
      let movedStaleOk = false;
      if (!movedCorrupt && mode === 'stale-live') {
        try {
          const stDst = F.statSync(dst);
          movedStaleOk = absStale({ missing: false, corrupt: false, info: movedInfo, mtimeAge: Math.max(0, Date.now() - Number(stDst.mtimeMs || 0)) });
        } catch { movedStaleOk = false; }
      }
      const gotPid = movedInfo ? Number(movedInfo.pid) || 0 : 0;
      const gotAlive = gotPid > 0 && gotPid !== process.pid && pidState(gotPid) === 'alive';
      const unexpected = !movedCorrupt && gotAlive && !(mode === 'stale-live' && gotPid === expPid && movedStaleOk);
      if (unexpected) {
        try { if (!fs.existsSync(lockPath)) F.renameSync(dst, lockPath); } catch { /* best effort restore */ }
        emit({ action: 'lock-takeover-abandoned', mode: mode + '-rename', reason: 'rename-recheck', pid: gotPid });
        return { ok: false };
      }
      emit({ action: 'lock-takeover', mode });
      cleanupArtifacts();
      return { ok: true, owned: false };
    }
    // 写前重读：若锁已变成其他存活 pid（且不是超过绝对上限的 stale-live），放弃 overwrite。
    const pre = readLock();
    if (pre.missing) return { ok: true, owned: false };
    if (!pre.corrupt && pre.info && pre.info.released !== true) {
      const pid = Number(pre.info.pid) || 0;
      if (pid && pid !== process.pid && pidState(pid) === 'alive' && !(mode === 'stale-live' && absStale(pre))) {
        emit({ action: 'lock-takeover-abandoned', mode: mode + '-overwrite', pid });
        return { ok: false };
      }
    }
    const body = JSON.stringify({ pid: process.pid, at: Date.now() });
    try {
      F.writeFileSync(lockPath, body, { flag: 'r+' });
      try { F.truncateSync(lockPath, Buffer.byteLength(body)); } catch { /* ignore */ }
    } catch (e) {
      if (e && e.code === 'ENOENT') return { ok: true, owned: false };
      emit({ action: 'lock-takeover-failed', mode: mode + '-overwrite', error: String((e && e.message) || e) });
      return { ok: false };
    }
    // 延迟后两次回读确认：两次均仍属于本进程才视为持有（关闭双写者窗口）。
    sleepSync(30 + Math.floor(Math.random() * 61));
    const post = readLock();
    if (!(!post.missing && !post.corrupt && post.info && Number(post.info.pid) === process.pid)) {
      emit({ action: 'lock-takeover-lost', mode: mode + '-overwrite', pid: post.info && Number(post.info.pid), confirm: 1 });
      return { ok: false };
    }
    sleepSync(40 + Math.floor(Math.random() * 71));
    const post2 = readLock();
    if (!(!post2.missing && !post2.corrupt && post2.info && Number(post2.info.pid) === process.pid)) {
      emit({ action: 'lock-takeover-lost', mode: mode + '-overwrite', pid: post2.info && Number(post2.info.pid), confirm: 2 });
      return { ok: false };
    }
    emit({ action: 'lock-takeover', mode: mode + '-overwrite', doubleConfirm: true });
    return { ok: true, owned: true };
  }

  F.mkdirSync(path.dirname(lockPath), { recursive: true });
  const deadline = Date.now() + Math.max(0, Number(timeoutMs) || 0);
  const failTimeout = () => {
    emit({ action: 'lock-busy', reason: busyReason || timeoutMessage || (label + ' 锁超时') });
    throw new Error(timeoutMessage || (label + ' 锁超时'));
  };
  for (;;) {
    if (Date.now() >= deadline) failTimeout();
    try {
      const fd = F.openSync(lockPath, 'wx');
      try { F.writeSync(fd, JSON.stringify({ pid: process.pid, at: Date.now() })); } finally { F.closeSync(fd); }
      return makeRelease();
    } catch (e) {
      if (!e || e.code !== 'EEXIST') throw e;
    }
    const cur = readLock();
    if (cur.missing) { sleepSync(Math.max(1, Math.min(retryMs, 20))); continue; } // 首读 ENOENT/stat 异常：避免热循环，回 wx
    let mode = '';
    if (!cur.corrupt && cur.info && cur.info.released === true) mode = 'released';
    else if (cur.corrupt) {
      if (cur.mtimeAge > corruptStaleMs) mode = 'corrupt';
    } else if (cur.info) {
      const pid = Number(cur.info.pid) || 0;
      const atMs = parseAtMs(cur.info.at);
      const atAge = Number.isFinite(atMs) ? Date.now() - atMs : Infinity;
      const stale = cur.mtimeAge > staleMs || atAge > staleMs;
      if (!pid) {
        if (stale) mode = 'stale';
      } else if (pid === process.pid) {
        if (samePidTakeover) mode = 'same-pid';
      } else {
        const st = pidState(pid);
        if (st === 'dead') {
          if (deadPidTakeover || stale) mode = 'stale';
        } else if (st === 'alive' && absStale(cur)) {
          // 存活 pid 的绝对陈旧上限：避免死锁永久 busy；写前重读仍复核陈旧性。
          mode = 'stale-live';
        }
        // 存活/未知 pid 未超绝对上限：不抢（慢持有者保护），等待超时。
      }
    }
    if (mode) {
      const r = tryTakeover(mode, cur);
      if (r.owned) return makeRelease();
      if (r.ok) { sleepSync(Math.max(1, Math.min(retryMs, 10))); continue; }
    }
    if (Date.now() >= deadline) failTimeout();
    sleepSync(Math.max(1, Number(retryMs) || 20));
  }
}
