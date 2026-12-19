// 0.8.10-fixed-v3 N2 统一锁测试：tasks/agents/tabs + shared 接管/删除失败兜底。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { acquireFileLock } from './lib/file-lock.mjs';
import { configureTaskStorage, createTask, getTask } from './lib/task-store.mjs';
import { configureTestStorage, allocateSessionCode } from './lib/agent-sessions.mjs';
import { configureTabStorage, mutateTabs } from './lib/tab-registry.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TMP = fs.mkdtempSync(path.join(ROOT, 'output', 'tmp', 'lock-test-'));
let pass = 0;
let fail = 0;
const ok = (name, cond, extra = '') => { if (cond) { pass++; console.log('PASS', name); } else { fail++; console.log('FAIL', name, extra); } };
const sleepSync = (ms) => { try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); } catch { const e = Date.now() + ms; while (Date.now() < e) { /* wait */ } } };
const oldDate = new Date(Date.now() - 20000);

// ---------- tasks.json 旧四例 ----------
const taskFile = path.join(TMP, 'tasks.json');
const taskLog = path.join(TMP, 'scheduler.log');
fs.writeFileSync(taskFile, '{"tasks":{}}', 'utf8');
configureTaskStorage({ file: taskFile, logFile: taskLog });
const taskLock = taskFile + '.lock';
const writeLock = (lockFile, obj, old = true) => {
  fs.writeFileSync(lockFile, typeof obj === 'string' ? obj : JSON.stringify(obj), 'utf8');
  if (old) fs.utimesSync(lockFile, oldDate, oldDate);
};
const readLog = (f) => (fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : '');

writeLock(taskLock, { pid: process.pid, at: Date.now() });
await createTask({ taskId: 'lock-same', agentId: 'x', status: 'queued' });
ok('tasks-same-pid', !!getTask('lock-same') && /"mode":"same-pid"/.test(readLog(taskLog)), 'same pid takeover');

writeLock(taskLock, '{broken-json');
await createTask({ taskId: 'lock-corrupt', agentId: 'x', status: 'queued' });
ok('tasks-corrupt', !!getTask('lock-corrupt') && /"mode":"corrupt"/.test(readLog(taskLog)), 'corrupt takeover');

writeLock(taskLock, { pid: 999999, at: Date.now() - 20000 });
await createTask({ taskId: 'lock-dead', agentId: 'x', status: 'queued' });
ok('tasks-dead-pid', !!getTask('lock-dead') && /"mode":"stale"/.test(readLog(taskLog)), 'dead pid takeover');

writeLock(taskLock, { pid: process.ppid, at: Date.now() - 20000 });
let slowBlocked = false;
try { await createTask({ taskId: 'lock-slow', agentId: 'x', status: 'queued' }); }
catch (e) { slowBlocked = /lock-busy/.test(String(e && e.message || e)); }
ok('tasks-slow-holder-blocked', slowBlocked && !getTask('lock-slow'), 'live holder not stolen');
ok('tasks-lock-busy-reason', readLog(taskLog).includes('"reason":"tasks.json.lock 获取失败"'), 'lock-busy reason preserved');

// tasks dead pid 新鲜锁（deadPidTakeover=false）：不接管，等待超时
writeLock(taskLock, { pid: 999999, at: Date.now() }, false);
let freshDeadBlocked = false;
try { await createTask({ taskId: 'lock-fresh-dead', agentId: 'x', status: 'queued' }); }
catch (e) { freshDeadBlocked = /lock-busy/.test(String(e && e.message || e)); }
ok('tasks-fresh-dead-blocked', freshDeadBlocked && !getTask('lock-fresh-dead'), 'tasks deadPidTakeover=false');
try { fs.unlinkSync(taskLock); } catch { /* ignore */ }

// ---------- shared 模块 ----------
const base = path.join(TMP, 'shared.lock');
const logs = [];
const clear = () => { try { fs.unlinkSync(base); } catch { /* ignore */ } };
const baseLog = (ev) => logs.push(ev);

clear();
let rel = acquireFileLock({ lockPath: base, label: 'shared', timeoutMs: 500, retryMs: 10, log: baseLog });
const got = fs.existsSync(base);
rel();
ok('shared-normal', got && !fs.existsSync(base), 'acquire/release');

writeLock(base, { pid: 0, at: 0, released: true }, false);
rel = acquireFileLock({ lockPath: base, label: 'shared', timeoutMs: 300, retryMs: 10, log: baseLog });
ok('shared-released-marker', !!rel, 'released takeover');
rel();

writeLock(base, { pid: process.ppid, at: Date.now() }, false);
let slow = false;
try { acquireFileLock({ lockPath: base, label: 'shared', timeoutMs: 150, retryMs: 10, log: baseLog }); }
catch (e) { slow = /锁超时/.test(String(e && e.message || e)); }
ok('shared-live-holder-blocked', slow, 'live holder not stolen');
clear();

// 存活 pid 绝对陈旧上限：mtime 与 at 均超过 10×staleMs 才允许接管（stale-live），避免永久 busy。
const oldCapDate = new Date(Date.now() - 200000);
writeLock(base, { pid: process.ppid, at: Date.now() - 200000 }, false);
try { fs.utimesSync(base, oldCapDate, oldCapDate); } catch { /* ignore */ }
logs.length = 0;
let staleLiveRel = null;
try { staleLiveRel = acquireFileLock({ lockPath: base, label: 'shared', timeoutMs: 800, retryMs: 10, staleMs: 10000, log: baseLog }); } catch { staleLiveRel = null; }
ok('shared-alive-pid-absolute-stale-takeover', !!staleLiveRel && logs.some((x) => x.action === 'lock-takeover' && /stale-live/.test(String(x.mode || ''))), JSON.stringify(logs.slice(-4)));
if (staleLiveRel) staleLiveRel();
clear();

writeLock(base, { pid: 12345, at: Date.now() }, false);
let epermBlocked = false;
try {
  acquireFileLock({ lockPath: base, label: 'shared', timeoutMs: 120, retryMs: 10, kill: () => { const e = new Error('EPERM'); e.code = 'EPERM'; throw e; }, log: baseLog });
} catch (e) { epermBlocked = /锁超时/.test(String(e && e.message || e)); }
ok('shared-eperm-alive', epermBlocked, 'EPERM treated alive');
clear();

writeLock(base, { pid: 999999, at: Date.now() }, false);
rel = acquireFileLock({ lockPath: base, label: 'shared', timeoutMs: 300, retryMs: 10, deadPidTakeover: true, log: baseLog });
ok('shared-dead-pid-fresh', !!rel, 'deadPidTakeover=true');
if (rel) rel();
clear();

writeLock(base, { pid: 999999, at: Date.now() }, false);
let deadBlocked = false;
try { acquireFileLock({ lockPath: base, label: 'shared', timeoutMs: 150, retryMs: 10, deadPidTakeover: false, log: baseLog }); }
catch (e) { deadBlocked = /锁超时/.test(String(e && e.message || e)); }
ok('shared-dead-pid-fresh-blocked', deadBlocked, 'deadPidTakeover=false');
clear();

// 模拟 N1：unlink/rename 全失败，仅 write 可用
logs.length = 0;
const fsBlockDelete = {
  unlinkSync: (p) => { const e = new Error('EACCES safe-delete'); e.code = 'EACCES'; throw e; },
  renameSync: (a, b) => { const e = new Error('EACCES safe-delete'); e.code = 'EACCES'; throw e; },
};
writeLock(base, { pid: 999999, at: Date.now() - 20000 }, true);
let acquiredByOverwrite = false;
try {
  rel = acquireFileLock({ lockPath: base, label: 'shared', timeoutMs: 600, retryMs: 10, fsOps: fsBlockDelete, log: baseLog });
  acquiredByOverwrite = true;
} catch { acquiredByOverwrite = false; }
ok('shared-delete-block-acquire-overwrite', acquiredByOverwrite && logs.some((x) => x.action === 'lock-takeover' && /-overwrite$/.test(String(x.mode || ''))), JSON.stringify(logs.slice(-3)));
// 故意写入比 released 标记更长的锁体，验证标记写入后截断，不发生 JSON 损坏。
if (rel) {
  fs.writeFileSync(base, JSON.stringify({ pid: process.pid, at: 0, pad: 'x'.repeat(120) }), 'utf8');
  rel();
}
const marker = (() => { try { return JSON.parse(fs.readFileSync(base, 'utf8')); } catch { return null; } })();
ok('shared-delete-block-release-marker', !!marker && marker.released === true && logs.some((x) => x.action === 'lock-released-marker'), JSON.stringify(marker));
// 标记后再次获取应成功（仍模拟删除受限）
let reacquired = false;
try {
  const rel2 = acquireFileLock({ lockPath: base, label: 'shared', timeoutMs: 600, retryMs: 10, fsOps: fsBlockDelete, log: baseLog });
  reacquired = true;
  rel2();
} catch { reacquired = false; }
ok('shared-delete-block-reacquire', reacquired, 'released marker takeover');
try { fs.unlinkSync(base); } catch { /* ignore */ }

// 写前重读见到其他存活 pid：放弃 overwrite，不写锁
clear();
writeLock(base, { pid: 999999, at: Date.now() - 20000 }, true);
let readCalls = 0;
let wrote = 0;
const fsRace = {
  renameSync: () => { const e = new Error('EACCES'); e.code = 'EACCES'; throw e; },
  readFileSync: (p, ...rest) => {
    if (String(p) === base) {
      readCalls++;
      return readCalls % 2 === 1
        ? JSON.stringify({ pid: 999999, at: Date.now() - 20000 })
        : JSON.stringify({ pid: process.ppid, at: Date.now() });
    }
    return fs.readFileSync(p, ...rest);
  },
  writeFileSync: (p, ...rest) => { if (String(p) === base) wrote++; return fs.writeFileSync(p, ...rest); },
};
let raceBlocked = false;
try { acquireFileLock({ lockPath: base, label: 'shared', timeoutMs: 150, retryMs: 10, fsOps: fsRace, log: baseLog }); }
catch (e) { raceBlocked = /锁超时/.test(String(e && e.message || e)); }
ok('shared-prewrite-recheck', raceBlocked && wrote === 0, 'wrote=' + wrote);
clear();

// overwrite 写 ENOENT：回 wx 循环并成功
clear();
writeLock(base, { pid: 999999, at: Date.now() - 20000 }, true);
let enoentOnce = true;
const fsEnoent = {
  renameSync: () => { const e = new Error('EACCES'); e.code = 'EACCES'; throw e; },
  writeFileSync: (p, data, opts) => {
    if (String(p) === base && opts && opts.flag === 'r+' && enoentOnce) {
      enoentOnce = false;
      try { fs.unlinkSync(base); } catch { /* ignore */ }
      const e = new Error('ENOENT'); e.code = 'ENOENT'; throw e;
    }
    return fs.writeFileSync(p, data, opts);
  },
};
let enoentOk = false;
try { const r2 = acquireFileLock({ lockPath: base, label: 'shared', timeoutMs: 400, retryMs: 10, fsOps: fsEnoent, log: baseLog }); enoentOk = true; r2(); } catch { enoentOk = false; }
ok('shared-overwrite-enoent-retry', enoentOk, 'ENOENT -> wx loop');
clear();

// overwrite 后回读见他 pid：不持有，超时
logs.length = 0;
writeLock(base, { pid: 999999, at: Date.now() - 20000 }, true);
let lostWrites = 0;
const fsLost = {
  renameSync: () => { const e = new Error('EACCES'); e.code = 'EACCES'; throw e; },
  writeFileSync: (p, data, opts) => {
    if (String(p) === base) { lostWrites++; return fs.writeFileSync(p, JSON.stringify({ pid: process.ppid, at: Date.now() }), opts); }
    return fs.writeFileSync(p, data, opts);
  },
};
let lostBlocked = false;
try { acquireFileLock({ lockPath: base, label: 'shared', timeoutMs: 180, retryMs: 10, fsOps: fsLost, log: baseLog }); }
catch (e) { lostBlocked = /锁超时/.test(String(e && e.message || e)); }
ok('shared-overwrite-postread-lost', lostBlocked && lostWrites > 0 && logs.some((x) => x.action === 'lock-takeover-lost'), 'writes=' + lostWrites);
clear();

// overwrite 需两次延迟回读均属于本进程；第二次读到他人 pid 时不得持有。
{
  logs.length = 0;
  writeLock(base, { pid: 999999, at: Date.now() - 20000 }, true);
  let overwritten = false;
  let postReads = 0;
  const fsDouble = {
    renameSync: () => { const e = new Error('EACCES'); e.code = 'EACCES'; throw e; },
    writeFileSync: (p, data, opts) => { const r = fs.writeFileSync(p, data, opts); if (String(p) === base) { overwritten = true; postReads = 0; } return r; },
    readFileSync: (p, ...rest) => {
      if (String(p) === base && overwritten) {
        postReads++;
        if (postReads === 1) return fs.readFileSync(p, ...rest);
        return JSON.stringify({ pid: process.ppid, at: Date.now() });
      }
      return fs.readFileSync(p, ...rest);
    },
  };
  let dblBlocked = false;
  try { acquireFileLock({ lockPath: base, label: 'shared', timeoutMs: 350, retryMs: 10, fsOps: fsDouble, log: baseLog }); }
  catch (e) { dblBlocked = /锁超时/.test(String(e && e.message || e)); }
  ok('shared-overwrite-double-confirm-lost', dblBlocked && logs.some((x) => x.action === 'lock-takeover-lost' && x.confirm === 2), JSON.stringify(logs.slice(-5)));
  clear();
}

// rename 主路径归属复核：rename 前若被其他存活进程重建锁，读取被搬走文件发现非预期存活 pid → 归还并放弃。
{
  logs.length = 0;
  writeLock(base, { pid: 999999, at: Date.now() - 20000 }, true);
  let injected = false;
  const fsRenameRace = {
    renameSync: (from, to) => {
      if (String(from) === base && !injected) {
        injected = true;
        fs.writeFileSync(base, JSON.stringify({ pid: process.ppid || 4, at: Date.now() }), 'utf8');
      }
      return fs.renameSync(from, to);
    },
  };
  let renameRaceBlocked = false;
  try { acquireFileLock({ lockPath: base, label: 'shared', timeoutMs: 260, retryMs: 10, fsOps: fsRenameRace, log: baseLog }); }
  catch (e) { renameRaceBlocked = /锁超时/.test(String(e && e.message || e)); }
  const afterInfo = (() => { try { return JSON.parse(fs.readFileSync(base, 'utf8')); } catch { return null; } })();
  ok('shared-rename-recheck-restores-live-lock', renameRaceBlocked && injected && logs.some((x) => x.action === 'lock-takeover-abandoned' && /rename-recheck/.test(String(x.reason || x.mode || ''))) && afterInfo && Number(afterInfo.pid) === Number(process.ppid || 4), JSON.stringify({ renameRaceBlocked, injected, afterInfo, logs: logs.slice(-5) }));
  clear();
}

// release 归属校验：他人存活 pid → 不删不移；损坏锁 → 按本进程锁释放
clear();
writeLock(base, { pid: 999999, at: Date.now() - 20000 }, true);
const relForeign = acquireFileLock({ lockPath: base, label: 'shared', timeoutMs: 300, retryMs: 10, log: baseLog });
writeLock(base, { pid: process.ppid, at: Date.now() }, false);
logs.length = 0;
relForeign();
ok('shared-release-foreign', fs.existsSync(base) && logs.some((x) => x.action === 'lock-release-foreign'), JSON.stringify(logs));
try { fs.unlinkSync(base); } catch { /* ignore */ }

clear();
const relCorrupt = acquireFileLock({ lockPath: base, label: 'shared', timeoutMs: 300, retryMs: 10, log: baseLog });
fs.writeFileSync(base, '{broken-json', 'utf8');
logs.length = 0;
relCorrupt();
ok('shared-release-corrupt', !fs.existsSync(base) && logs.some((x) => x.action === 'lock-release-corrupt'), JSON.stringify(logs));

// ---------- agents.json / tabs.json 集成 ----------
const agentsFile = path.join(TMP, 'agents.json');
configureTestStorage({ file: agentsFile, noLock: false });
fs.mkdirSync(path.dirname(agentsFile), { recursive: true });
fs.writeFileSync(agentsFile, JSON.stringify({ version: 2, agents: {}, sessionCodeNext: 1 }), 'utf8');
writeLock(agentsFile + '.lock', { pid: 999999, at: Date.now() }, false);
let agentCode = '';
let agentOk = false;
try { agentCode = allocateSessionCode(); agentOk = /^\d{4,5}$/.test(String(agentCode)); } catch { agentOk = false; }
ok('agents-dead-pid-fresh-takeover', agentOk && !fs.existsSync(agentsFile + '.lock'), 'code=' + agentCode);

const tabsFile = path.join(TMP, 'tabs.json');
configureTabStorage({ file: tabsFile, noLock: false });
fs.mkdirSync(path.dirname(tabsFile), { recursive: true });
fs.writeFileSync(tabsFile, JSON.stringify({ version: 1, lastReclaimAt: '', tabs: {} }), 'utf8');
writeLock(tabsFile + '.lock', { pid: 999999, at: new Date().toISOString() }, false);
let tabsOk = false;
try { mutateTabs((d) => { d.lastReclaimAt = new Date().toISOString(); }); tabsOk = true; } catch { tabsOk = false; }
ok('tabs-dead-pid-fresh-takeover', tabsOk && !fs.existsSync(tabsFile + '.lock'), 'tabs lock takeover');

console.log(JSON.stringify({ pass, fail }));
try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ }
process.exitCode = fail ? 1 : 0;
