// 0.8.10-fixed-v3：统一 JSON 文件锁（tasks.json / agents.json / tabs.json）。
// 正常路径 O_EXCL 建锁；删除/重命名受限时支持 rename 接管、overwrite 接管（写前重读 + 回读确认）
// 与释放失败写 released 标记，避免 safe-delete 限流下死锁。
import fs from 'node:fs';
import path from 'node:path';

let lastReleaseFailLogAt = 0;
let lastMarkerLogAt = 0;

// 0.11.2（R5 P2）：低频回收 released 接管产生的过期临时锁文件（*.lock.released-*），
// 由调度器 60s 节流段调用：仅删 mtime 超过 maxAgeMs（默认 5 分钟）的普通文件、每轮最多 maxFiles 个；新鲜文件与无关文件不动。
export function cleanupReleasedLockArtifacts({ dir = '', now = Date.now(), maxAgeMs = 300000, maxFiles = 20, fsOps = null } = {}) {
  const F = fsOps || fs;
  if (!dir) return { ok: false, removed: 0, failed: 0 };
  let names = [];
  try { names = F.readdirSync(dir); } catch { return { ok: false, removed: 0, failed: 0 }; }
  const cutoff = now - Math.max(0, Number(maxAgeMs) || 300000);
  const cap = Math.max(1, Number(maxFiles) || 20);
  let removed = 0;
  let failed = 0;
  let tried = 0;
  for (const name of names) {
    if (!/\.lock\.released-/.test(name)) continue;
    if (tried >= cap) break;
    const full = path.join(dir, name);
    let st = null;
    try { st = F.statSync(full); } catch { continue; }
    if (!st || typeof st.isFile === 'function' && !st.isFile()) continue;
    if (Number(st.mtimeMs || 0) > cutoff) continue;
    tried++;
    try { F.unlinkSync(full); removed++; } catch { failed++; }
  }
  return { ok: true, removed, failed };
}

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
    // 0.11.2：不再在锁热路径批量 unlink 历史 .stale/.takeover 文件。
    // 外部 safe-delete 每轮删除限额 50 时，批量 unlink 会持续失败并刷 lock-release-failed；
    // 释放改为原地 released 标记复用，残留的历史文件不再新增、锁功能不受影响。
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
      try { F.unlinkSync(lockPath); return; } catch (e) {
        const msg = String((e && e.message) || e);
        if (fsOps || Date.now() - lastReleaseFailLogAt >= 60000) { lastReleaseFailLogAt = Date.now(); emit({ action: 'lock-release-failed', error: msg }); }
      }
      // 删除受限：原地写 released 标记（不 rename 到 .stale、不批量 unlink），后续 acquire 直接原地复用。
      const marker = JSON.stringify({ pid: 0, at: 0, released: true });
      try {
        F.writeFileSync(lockPath, marker, { flag: 'r+' });
        try { F.truncateSync(lockPath, Buffer.byteLength(marker)); } catch { /* ignore */ }
        if (fsOps || Date.now() - lastMarkerLogAt >= 60000) { lastMarkerLogAt = Date.now(); emit({ action: 'lock-released-marker' }); }
      } catch (e2) {
        if (!(e2 && e2.code === 'ENOENT')) emit({ action: 'lock-release-marker-failed', error: String((e2 && e2.message) || e2) });
      }
    };
  }

  function tryTakeover(mode, expected) {
    if (mode === 'released') {
      // 0.11.2（R4 P2-B）：released 锁接管采用独占 rename 语义（只有一个赢家搬走 released 锁），
      // 赢家再用 O_EXCL('wx') 新建锁，避免两次原地 overwrite 都自认持有。
      const dst = lockPath + '.released-' + process.pid + '-' + Date.now() + '-' + Math.random().toString(36).slice(2, 6);
      let renamed = false;
      let renameErr = null;
      try { F.renameSync(lockPath, dst); renamed = true; } catch (e) { renameErr = e; }
      if (renamed) {
        // rename 后复核被搬走的确实是 released 标记；若误搬了别进程刚建的新活锁，尽力归还并放弃。
        let movedInfo = null;
        let movedCorrupt = false;
        try { movedInfo = JSON.parse(F.readFileSync(dst, 'utf8')); } catch { movedCorrupt = true; }
        const movedReleased = !movedCorrupt && movedInfo && movedInfo.released === true;
        if (!movedReleased) {
          try { if (readLock().missing) F.renameSync(dst, lockPath); } catch { /* best effort restore */ }
          emit({ action: 'lock-takeover-abandoned', mode: 'released-rename', reason: 'not-released', pid: movedInfo && Number(movedInfo.pid) });
          return { ok: false };
        }
        const body = JSON.stringify({ pid: process.pid, at: Date.now() });
        let fd = -1;
        try {
          fd = F.openSync(lockPath, 'wx');
          try { F.writeSync(fd, body); } finally { F.closeSync(fd); }
        } catch (e) {
          try { if (fd >= 0) F.closeSync(fd); } catch { /* ignore */ }
          try { F.unlinkSync(dst); } catch { /* best effort 一次 */ }
          if (e && e.code === 'EEXIST') {
            emit({ action: 'lock-takeover-abandoned', mode: 'released-rename', reason: 'wx-eexist' });
            return { ok: false };
          }
          emit({ action: 'lock-takeover-failed', mode: 'released-wx', error: String((e && e.message) || e) });
          return { ok: false };
        }
        try { F.unlinkSync(dst); } catch { /* best effort 一次；不进热路径批量清理 */ }
        emit({ action: 'lock-takeover', mode: 'released-rename', exclusive: true });
        return { ok: true, owned: true };
      }
      if (renameErr && renameErr.code !== 'ENOENT') {
        // rename 也被限制时保守降级：写前两次复核仍为 released、随机错开后再原地写并双回读。
        const pre = readLock();
        if (pre.missing || pre.corrupt || !pre.info || pre.info.released !== true) return { ok: false };
        sleepSync(20 + Math.floor(Math.random() * 41));
        const pre2 = readLock();
        if (pre2.missing || pre2.corrupt || !pre2.info || pre2.info.released !== true) return { ok: false };
        const body = JSON.stringify({ pid: process.pid, at: Date.now() });
        try {
          F.writeFileSync(lockPath, body, { flag: 'r+' });
          try { F.truncateSync(lockPath, Buffer.byteLength(body)); } catch { /* ignore */ }
        } catch (e) {
          if (e && e.code === 'ENOENT') return { ok: true, owned: false };
          emit({ action: 'lock-takeover-failed', mode: 'released-overwrite-fallback', error: String((e && e.message) || e) });
          return { ok: false };
        }
        sleepSync(30 + Math.floor(Math.random() * 61));
        const postR = readLock();
        if (!(!postR.missing && !postR.corrupt && postR.info && Number(postR.info.pid) === process.pid)) {
          emit({ action: 'lock-takeover-lost', mode: 'released-overwrite-fallback', pid: postR.info && Number(postR.info.pid), confirm: 1 });
          return { ok: false };
        }
        sleepSync(40 + Math.floor(Math.random() * 71));
        const postR2 = readLock();
        if (!(!postR2.missing && !postR2.corrupt && postR2.info && Number(postR2.info.pid) === process.pid)) {
          emit({ action: 'lock-takeover-lost', mode: 'released-overwrite-fallback', pid: postR2.info && Number(postR2.info.pid), confirm: 2 });
          return { ok: false };
        }
        emit({ action: 'lock-takeover', mode: 'released-overwrite-fallback', doubleConfirm: true });
        return { ok: true, owned: true };
      }
      return { ok: true, owned: false }; // ENOENT：别人已接管/删除，外层重读
    }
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
