// 0.8.9 Chrome 单实例裁决：纯函数 classify + 可注入 ensure + 账本单写 + CLI。
import fs from 'node:fs';
import path from 'node:path';
import { spawn, execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { acquire, selfOwner } from './lockfile.mjs';
import { createBreaker } from './breaker.mjs';
import { collectChromeSnapshot, probeCdp, listPages } from './chrome-provider.mjs';
import { resolveProfile } from './profile.mjs';
import { findChromePath } from './chrome-path.mjs';
import { readTasks, finalizeTask } from './task-store.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');
let STATE_DIR = path.join(ROOT, 'output', 'state');
let LEDGER_FILE = path.join(ROOT, 'output', 'chrome-instances.json');
let LOG_FILE = path.join(ROOT, 'output', 'chrome-guard.log');

export function configureGuardStorage({ stateDir = '', ledgerFile = '', logFile = '' } = {}) {
  if (stateDir) STATE_DIR = path.resolve(ROOT, stateDir);
  if (ledgerFile) LEDGER_FILE = path.resolve(ROOT, ledgerFile);
  if (logFile) LOG_FILE = path.resolve(ROOT, logFile);
}

function stateFile() { return path.join(STATE_DIR, 'chrome-guard.json'); }
function lockFile() { return path.join(STATE_DIR, 'chrome-start.lock'); }
function ledgerLockFile() { return LEDGER_FILE + '.lock'; }
export function guardStateFile() { return stateFile(); }

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')); }
  catch { return fallback; }
}

function writeJsonAtomic(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.' + process.pid + '.' + Date.now() + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, file);
}

function log(event) {
  try {
    fs.mkdirSync(path.dirname(LOG_FILE), { recursive: true });
    try { if (fs.statSync(LOG_FILE).size > 10 * 1024 * 1024) fs.renameSync(LOG_FILE, LOG_FILE + '.1'); } catch { /* ignore */ }
    fs.appendFileSync(LOG_FILE, JSON.stringify({ ts: new Date().toISOString(), ...event }) + '\n', 'utf8');
  } catch { /* ignore */ }
}

function readConfig() {
  return readJson(path.join(ROOT, 'config.json'), {});
}

function profileDir() {
  if (process.env.GLM_PROFILE_DIR && String(process.env.GLM_PROFILE_DIR).trim()) {
    return path.resolve(String(process.env.GLM_PROFILE_DIR).trim());
  }
  return resolveProfile().profileDir;
}

function normDir(d) {
  return String(d || '').replace(/^"|"$/g, '').replace(/[\\/]+$/, '').toLowerCase();
}

function parseArg(cmdline, name) {
  const re = new RegExp('--' + name + '=(?:"([^"]+)"|(\\S+))', 'i');
  const m = re.exec(String(cmdline || ''));
  return m ? (m[1] || m[2] || '') : '';
}

function isChromeProc(p) {
  return /(^|[\\/])chrome\.exe$/i.test(String((p && (p.name || p.path)) || ''));
}

export function classifyChromeSnapshot(snap = {}, opts = {}) {
  const wanted = normDir(opts.profileDir || '');
  const now = Number(opts.now) || Date.now();
  const processes = Array.isArray(snap.processes) ? snap.processes : [];
  const portListenerPid = Number(snap.portListenerPid) || 0;
  const cdpOk = !!(snap.cdpProbe && snap.cdpProbe.ok);
  const listenerProc = processes.find((p) => Number(p.pid) === portListenerPid) || null;
  const listenerProfile = listenerProc ? normDir(parseArg(listenerProc.cmdline, 'user-data-dir')) : '';
  const rejectedForeign = portListenerPid > 0
    && (!listenerProc || !isChromeProc(listenerProc) || (wanted && listenerProfile !== wanted));
  const listener = (listenerProc && isChromeProc(listenerProc) && (!wanted || listenerProfile === wanted))
    ? { pid: Number(listenerProc.pid), cmdline: String(listenerProc.cmdline || ''), creationTime: Date.parse(listenerProc.creationTime || '') || 0 }
    : null;
  const mains = processes
    .filter((p) => isChromeProc(p) && !/--type=/i.test(String(p.cmdline || '')))
    .filter((p) => {
      const d = normDir(parseArg(p.cmdline, 'user-data-dir'));
      return !wanted || d === wanted;
    })
    .map((p) => ({
      pid: Number(p.pid),
      cmdline: String(p.cmdline || ''),
      creationTime: Date.parse(p.creationTime || '') || 0,
      port: Number(parseArg(p.cmdline, 'remote-debugging-port')) || 0,
    }));
  const starting = listener ? [] : mains.filter((m) => m.creationTime && now - m.creationTime < 10000);
  const zombies = listener ? [] : mains.filter((m) => !m.creationTime || now - m.creationTime >= 10000).filter(() => !cdpOk);
  return { listener, mains, starting, zombies, rejectedForeign, cdpOk, portListenerPid };
}

export function deriveInstanceState(procAlive, cdpOk, windowCount = 0) {
  if (!procAlive) return { state: 'stopped', windowCount: 0 };
  if (!cdpOk) return { state: 'stopped', windowCount: 0 };
  return { state: 'running', windowCount: Math.max(0, Number(windowCount) || 0) };
}

export function readGuardState() {
  const s = readJson(stateFile(), {});
  return {
    version: 1,
    generation: Number(s.generation) || 0,
    lastStartAt: s.lastStartAt || '',
    startupTargetIds: Array.isArray(s.startupTargetIds) ? s.startupTargetIds : [],
    lastEnsure: s.lastEnsure || '',
    lastReconcile: s.lastReconcile || '',
    migratedLegacy: !!s.migratedLegacy,
    paused: !!s.paused,
    breaker: s.breaker && typeof s.breaker === 'object' ? s.breaker : { state: 'closed', failures: 0, openedAt: null },
  };
}

export function writeGuardState(patch = {}) {
  const cur = readGuardState();
  const next = { ...cur, ...patch, version: 1 };
  writeJsonAtomic(stateFile(), next);
  return next;
}

export function readLedger() {
  const d = readJson(LEDGER_FILE, { version: 1, nextGeneration: 1, instances: {} });
  return { version: 1, nextGeneration: Number(d.nextGeneration) || 1, instances: d.instances && typeof d.instances === 'object' ? d.instances : {} };
}

function writeLedger(ledger) {
  fs.mkdirSync(path.dirname(LEDGER_FILE), { recursive: true });
  const tmp = LEDGER_FILE + '.' + process.pid + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(ledger, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, LEDGER_FILE);
}

export function reconcileChromeLedger(snap, opts = {}) {
  const ledger = readLedger();
  const cls = classifyChromeSnapshot(snap, opts);
  const now = new Date().toISOString();
  const primary = cls.listener ? cls.listener.pid : (cls.mains[0] ? cls.mains[0].pid : 0);
  if (cls.portListenerPid > 0 && !cls.listener && !cls.rejectedForeign) {
    // 端口监听但未被识别为主进程：保留旧账本，避免误删
  }
  let entry = null;
  if (primary) {
    for (const [pid, rec] of Object.entries(ledger.instances || {})) {
      if (!rec || Number(pid) === Number(primary)) continue;
      if (rec.status === 'running' || rec.state === 'running' || rec.state === 'starting') {
        rec.status = 'lost'; rec.state = 'lost';
        rec.stoppedAt = now;
        rec.reason = 'superseded';
      }
    }
  } else {
    for (const rec of Object.values(ledger.instances || {})) {
      if (rec && (rec.status === 'running' || rec.state === 'running' || rec.state === 'starting')) {
        rec.status = 'lost'; rec.state = 'lost';
        rec.stoppedAt = now;
        rec.reason = 'pid-gone';
      }
    }
  }
  if (primary) {
    const prev = ledger.instances[primary] || {};
    const gen = Number(prev.generation) || Number(opts.generation) || (Number(ledger.nextGeneration) || 1);
    const cdpOk = !!(snap.cdpProbe && snap.cdpProbe.ok);
    const windows = Number(opts.windowCount) || (cdpOk ? 1 : 0);
    const derived = deriveInstanceState(true, cdpOk, windows);
    entry = {
      ...prev,
      pid: primary,
      generation: gen,
      profileDir: String(opts.profileDir || prev.profileDir || ''),
      port: Number(opts.port || prev.port || 0) || 0,
      owner: prev.owner || 'plugin',
      status: derived.state,
      state: derived.state,
      cdpReadyAt: cdpOk ? now : (prev.cdpReadyAt || ''),
      windowCount: derived.windowCount,
      startedAt: prev.startedAt || now,
      stoppedAt: derived.state === 'stopped' ? now : '',
      lastSeenAt: now,
      reason: String(opts.reason || prev.reason || 'reconcile'),
    };
    ledger.instances[primary] = entry;
    ledger.nextGeneration = Math.max(Number(ledger.nextGeneration) || 1, gen + 1);
  }
  writeLedger(ledger);
  return entry;
}

async function withLedgerLock(fn) {
  let handle = null;
  try {
    handle = await acquire(ledgerLockFile(), selfOwner(), { ttlMs: 30000, waitMs: 15000 });
    return await fn();
  } finally { if (handle) handle.release(); }
}

function findChrome() {
  const cfg = readConfig();
  return findChromePath(cfg.chromePath);
}

function launchChrome({ port, profile }) {
  const chrome = findChrome();
  if (!chrome) throw new Error('NO_CHROME');
  fs.mkdirSync(profile, { recursive: true });
  const args = [
    '--remote-debugging-port=' + port,
    '--user-data-dir=' + profile,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-session-crashed-bubble',
    '--hide-crash-restore-bubble',
  ];
  const child = spawn(chrome, args, { detached: true, stdio: 'ignore', windowsHide: false });
  child.unref();
  return { pid: child.pid, path: chrome };
}

function closePid(pid) {
  return new Promise((resolve) => {
    const n = Number(pid);
    if (!n) return resolve(false);
    execFile('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command',
      `try { (Get-Process -Id ${n} -ErrorAction Stop).CloseMainWindow() | Out-Null; 'ok' } catch { 'no' }`],
      { timeout: 8000, windowsHide: true }, () => {
      setTimeout(() => {
        try { process.kill(n, 0); process.kill(n); } catch { /* ignore */ }
        resolve(true);
      }, 2500);
    });
  });
}

async function waitCdpReady(deps, timeoutMs) {
  const deadline = deps.now() + timeoutMs;
  while (deps.now() < deadline) {
    const p = await deps.probeCdp();
    if (p && p.ok) return p;
    await deps.sleep(1000);
  }
  return null;
}

async function collectStartupTargets() {
  const pages = await listPages(readConfig().cdpPort || 9024);
  return pages
    .filter((p) => /^chrome:\/\/newtab/i.test(String(p.url || '')) || /^about:blank/i.test(String(p.url || '')))
    .map((p) => p.id);
}

function nextGeneration() {
  const g = readGuardState();
  const ledger = readLedger();
  return Math.max(Number(g.generation) || 0, Number(ledger.nextGeneration) || 1) + 1;
}

async function reuseWithGuardState(pid, ledger, deps) {
  const g = readGuardState();
  if (!g.generation || g.generation !== ledger.generation) {
    // 0.8.8 遗留实例：不把当前 NTP 当启动页（可能是用户页）；下次 Chrome 重启再由 startAndRegister 采集。
    const ids = [];
    try {
      writeGuardState({ generation: ledger.generation, startupTargetIds: ids, repaired: true, migratedLegacy: true });
    } catch {
      return { action: 'refused', reason: 'guard-state-stale', generation: ledger.generation };
    }
    return { action: 'reuse', pid, generation: ledger.generation, startupTargetIds: ids, repaired: true };
  }
  return { action: 'reuse', pid, generation: ledger.generation, startupTargetIds: g.startupTargetIds };
}

export function clearChromePaused() {
  writeGuardState({ paused: false });
}

export async function ensureSingleChromeLocked(deps = {}) {
  if (readGuardState().paused) return { action: 'refused', reason: 'paused' };
  const profile = deps.profileDir || profileDir();
  const port = Number(deps.cdpPort || readConfig().cdpPort || 9024);
  const d = {
    provider: deps.provider || (() => collectChromeSnapshot({ cdpPort: port })),
    launch: deps.launch || (() => launchChrome({ port, profile })),
    close: deps.close || closePid,
    probeCdp: deps.probeCdp || (() => probeCdp(port, 2500)),
    now: deps.now || Date.now,
    sleep: deps.sleep || ((ms) => new Promise((r) => setTimeout(r, ms))),
    profileDir: profile,
    cdpPort: port,
  };
  const getBreaker = () => createBreaker(readGuardState().breaker || {}, {
    maxFailures: Number(readConfig().healMaxFailures) || 3,
    cooldownMs: (Number(readConfig().breakerCooldownSec) || 60) * 1000,
    now: d.now,
  });
  let breaker = getBreaker();
  const persistBreaker = () => writeGuardState({ breaker: breaker.snapshot() });

  const snap = await d.provider();
  const cls = classifyChromeSnapshot(snap, { profileDir: profile, now: d.now() });
  if (cls.rejectedForeign) return { action: 'refused', reason: 'port-foreign' };

  if (cls.listener) {
    for (const m of cls.mains) {
      if (m.pid === cls.listener.pid) continue;
      log({ action: 'close-extra', pid: m.pid, reason: 'listener-wins' });
      await d.close(m.pid);
    }
    await withLedgerLock(async () => reconcileChromeLedger(snap, { profileDir: profile, port, windowCount: 1 }));
    breaker.onSuccess(); persistBreaker();
    const ledger = readLedger();
    const pid = cls.listener.pid;
    const gen = Number((ledger.instances[pid] || {}).generation) || Number(ledger.nextGeneration) || 1;
    return await reuseWithGuardState(pid, { generation: gen }, d);
  }

  if (cls.mains.length > 0) {
    if (cls.starting.length > 0) {
      const ok = await waitCdpReady(d, 40000);
      if (ok) {
        const snap2 = await d.provider();
        const entry = await withLedgerLock(async () => reconcileChromeLedger(snap2, { profileDir: profile, port, windowCount: 1 }));
        breaker.onSuccess(); persistBreaker();
        const pid = entry ? entry.pid : cls.starting[0].pid;
        const gen = entry ? entry.generation : nextGeneration();
        return await reuseWithGuardState(pid, { generation: gen }, d);
      }
    }
    // 连续两次探测失败才判僵尸
    let zombie = cls.zombies.length === cls.mains.length && cls.zombies.length > 0;
    if (zombie) {
      await d.sleep(5000);
      const snap2 = await d.provider();
      const cls2 = classifyChromeSnapshot(snap2, { profileDir: profile, now: d.now() });
      zombie = !cls2.listener && cls2.zombies.length === cls2.mains.length && cls2.mains.length > 0;
    }
    if (zombie) {
      for (const m of cls.mains) {
        log({ action: 'close-zombie', pid: m.pid, processStartTime: m.creationTime });
        await d.close(m.pid);
      }
    } else {
      return { action: 'refused', reason: 'instance-deciding' };
    }
  }

  if (!breaker.canAttempt()) return { action: 'refused', reason: 'breaker-open' };
  return await startAndRegister(d);
}

async function startAndRegister(d) {
  const gen = nextGeneration();
  const guard = readGuardState();
  writeGuardState({ generation: gen, lastStartAt: new Date(d.now()).toISOString() });
  const breaker = createBreaker(guard.breaker || {}, {
    maxFailures: Number(readConfig().healMaxFailures) || 3,
    cooldownMs: (Number(readConfig().breakerCooldownSec) || 60) * 1000,
    now: d.now,
  });
  breaker.onAttempt();
  writeGuardState({ breaker: breaker.snapshot() });
  let pid = 0;
  try {
    const launched = await d.launch();
    pid = Number(launched && launched.pid) || 0;
  } catch (e) {
    breaker.onFailure(); writeGuardState({ breaker: breaker.snapshot() });
    return { action: 'refused', reason: 'launch-failed', error: String((e && e.message) || e) };
  }
  await d.sleep(5000);
  const snap2 = await d.provider();
  const cls2 = classifyChromeSnapshot(snap2, { profileDir: d.profileDir, now: d.now() });
  if (!cls2.listener) {
    const fresh = cls2.mains.filter((m) => m.creationTime && d.now() - m.creationTime < 10000);
    if (fresh.length > 0) {
      pid = fresh[0].pid;
    } else {
      breaker.onFailure(); writeGuardState({ breaker: breaker.snapshot() });
      writeGuardState({});
      log({ action: 'startup-exited', pid, reason: 'no-candidate' });
      return { action: 'refused', reason: 'startup-exited-no-candidate' };
    }
  }
  const ok = await waitCdpReady(d, 40000);
  if (!ok) {
    breaker.onFailure(); writeGuardState({ breaker: breaker.snapshot() });
    log({ action: 'cdp-timeout', pid });
    return { action: 'refused', reason: 'cdp-timeout' };
  }
  const ids = await collectStartupTargets();
  try {
    writeGuardState({ generation: gen, lastStartAt: new Date(d.now()).toISOString(), startupTargetIds: ids });
  } catch {
    return { action: 'refused', reason: 'guard-state-write-failed', generation: gen, startupTargetIds: ids };
  }
  breaker.onSuccess(); writeGuardState({ breaker: breaker.snapshot() });
  const entry = await withLedgerLock(async () => reconcileChromeLedger(snap2, {
    profileDir: d.profileDir, port: d.cdpPort, windowCount: 1, generation: gen,
  }));
  log({ action: 'start', pid: entry ? entry.pid : pid, generation: gen, profile: d.profileDir, port: d.cdpPort });
  return { action: 'started', pid: entry ? entry.pid : pid, generation: gen, startupTargetIds: ids };
}

let ensureChain = Promise.resolve();
export async function ensureSingleChrome() {
  const run = async () => {
    let handle = null;
    try {
      handle = await acquire(lockFile(), selfOwner(), { ttlMs: 180000, waitMs: 200000 });
    } catch (e) {
      return { action: 'refused', reason: 'lock-timeout', error: String((e && e.message) || e) };
    }
    try {
      const r = await ensureSingleChromeLocked({});
      writeGuardState({ lastEnsure: new Date().toISOString() });
      return r;
    } finally { handle.release(); }
  };
  const p = ensureChain.then(run, run);
  ensureChain = p.catch(() => {});
  return p;
}

function activeTaskCount() {
  try {
    const d = readJson(path.join(ROOT, 'output', 'tasks.json'), { tasks: {} });
    return Object.values(d.tasks || {}).filter((t) => {
      if (!t) return false;
      const st = String(t.status || '').toLowerCase();
      if (['done', 'failed', 'timeout', 'canceled', 'cancelled', 'abandoned'].includes(st)) return false;
      return st === 'queued' || st === 'running' || /sending|sent|generating|monitor|wait-reply|retrying/i.test(String(t.phase || ''));
    }).length;
  } catch { return 0; }
}

export async function stopChrome(force = false) {
  if (!force && activeTaskCount() > 0) return { ok: false, reason: 'active-tasks' };
  if (force) {
    const tasks = readTasks().tasks || {};
    for (const t of Object.values(tasks)) {
      if (!t) continue;
      const st = String(t.status || '').toLowerCase();
      if (['done', 'failed', 'timeout', 'canceled', 'cancelled', 'abandoned'].includes(st)) continue;
      try { await finalizeTask(t.taskId, 'failed', '', 'chrome-stopped'); } catch { /* ignore */ }
    }
    log({ action: 'stop-with-active-tasks' });
  }
  writeGuardState({ paused: true });
  let handle = null;
  try { handle = await acquire(lockFile(), selfOwner(), { ttlMs: 180000, waitMs: 60000 }); }
  catch (e) { return { ok: false, reason: 'lock-timeout', error: String((e && e.message) || e) }; }
  try {
    const cfg = readConfig();
    const profile = profileDir();
    const snap = await collectChromeSnapshot({ cdpPort: cfg.cdpPort || 9024 });
    const cls = classifyChromeSnapshot(snap, { profileDir: profile, now: Date.now() });
    const pids = new Set();
    if (cls.listener) pids.add(cls.listener.pid);
    for (const m of cls.mains) pids.add(m.pid);
    for (const pid of pids) {
      log({ action: 'stop', pid });
      await closePid(pid);
    }
    await withLedgerLock(async () => {
      const ledger = readLedger();
      for (const rec of Object.values(ledger.instances)) {
        if (rec && rec.status === 'running') { rec.status = 'stopped'; rec.state = 'stopped'; rec.stoppedAt = new Date().toISOString(); rec.reason = 'guard-stop'; }
      }
      writeLedger(ledger);
    });
    return { ok: true, stopped: [...pids] };
  } finally { handle.release(); }
}

export async function guardStatus() {
  const profile = profileDir();
  const cfg = readConfig();
  const snap = await collectChromeSnapshot({ cdpPort: cfg.cdpPort || 9024 });
  const cls = classifyChromeSnapshot(snap, { profileDir: profile, now: Date.now() });
  return {
    ok: true,
    profileDir: profile,
    cdpPort: cfg.cdpPort || 9024,
    listener: cls.listener ? cls.listener.pid : 0,
    mains: cls.mains.map((m) => m.pid),
    starting: cls.starting.map((m) => m.pid),
    zombies: cls.zombies.map((m) => m.pid),
    cdp: snap.cdpProbe,
    rejectedForeign: cls.rejectedForeign,
    guard: readGuardState(),
    ledger: readLedger(),
    lock: path.join(STATE_DIR, 'chrome-start.lock'),
  };
}

async function main() {
  const cmd = String(process.argv[2] || 'status');
  let out;
  let code = 0;
  try {
    if (cmd === 'ensure') out = await ensureSingleChrome();
    else if (cmd === 'stop') out = await stopChrome();
    else if (cmd === 'status') out = await guardStatus();
    else if (cmd === 'reconcile') {
      const cfg = readConfig();
      const profile = profileDir();
      const snap = await collectChromeSnapshot({ cdpPort: cfg.cdpPort || 9024 });
      out = { ok: true, entry: await withLedgerLock(async () => reconcileChromeLedger(snap, { profileDir: profile, port: cfg.cdpPort || 9024 })) };
    } else {
      out = { ok: false, error: 'usage: ensure|stop|status|reconcile' };
      code = 1;
    }
  } catch (e) {
    out = { ok: false, error: String((e && e.message) || e) };
    code = 1;
  }
  process.stdout.write(JSON.stringify(out) + '\n');
  if (out && out.action === 'refused') code = 3;
  process.exitCode = code;
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  main();
}
