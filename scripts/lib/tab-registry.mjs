// 0.8.6 标签页登记表：tabs.json 的唯一读写入口（锁 + 原子写 + .bak）
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readGuardState } from './chrome-guard.mjs';
import { listTargets } from './cdp.mjs';
import { acquireFileLock } from './file-lock.mjs';
import { appendJsonLog } from './log-rotate.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');
const DEFAULT_FILE = path.join(ROOT, 'output', 'tabs.json');
const LOCK_TIMEOUT_MS = 3000;

let TABS_FILE = DEFAULT_FILE;
let NO_LOCK = false;

function metaFile() {
  const base = path.basename(TABS_FILE).replace(/\.json$/i, '');
  return path.join(path.dirname(TABS_FILE), base + '-meta.json');
}

// 仅供测试：切换登记表文件/关闭锁。
export function configureTabStorage({ file = '', noLock = false } = {}) {
  if (file) TABS_FILE = path.resolve(ROOT, file);
  NO_LOCK = !!noLock;
}

export function tabsFilePath() { return TABS_FILE; }

function sleepSync(ms) {
  try {
    const sab = new SharedArrayBuffer(4);
    const arr = new Int32Array(sab);
    Atomics.wait(arr, 0, 0, ms);
  } catch {
    const end = Date.now() + ms;
    while (Date.now() < end) { /* busy wait */ }
  }
}

function lockPath() { return TABS_FILE + '.lock'; }

function lockLog(event) {
  try {
    appendJsonLog(path.join(ROOT, 'output', 'scheduler.log'), event, { rootDir: path.join(ROOT, 'output') });
  } catch { /* ignore */ }
}

function acquireLock() {
  if (NO_LOCK) return () => {};
  return acquireFileLock({
    lockPath: lockPath(),
    label: 'tabs.json',
    timeoutMs: LOCK_TIMEOUT_MS,
    retryMs: 30,
    staleMs: 60000,
    corruptStaleMs: 2000,
    deadPidTakeover: true,
    samePidTakeover: true,
    log: lockLog,
    timeoutMessage: 'tabs.json 锁超时',
  });
}

function emptyData() {
  return { version: 1, lastReclaimAt: '', tabs: {} };
}

function normalizeData(raw) {
  const d = raw && typeof raw === 'object' ? raw : {};
  const tabs = d.tabs && typeof d.tabs === 'object' && !Array.isArray(d.tabs) ? d.tabs : {};
  return {
    version: 1,
    lastReclaimAt: String(d.lastReclaimAt || ''),
    tabs,
  };
}

function readUnsafe() {
  const bak = TABS_FILE + '.bak';
  for (const file of [TABS_FILE, bak]) {
    try {
      return { data: normalizeData(JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''))), restored: file === bak };
    } catch { /* try next */ }
  }
  return { data: emptyData(), corrupt: fs.existsSync(TABS_FILE) };
}

function writeUnsafe(data) {
  const normalized = normalizeData(data);
  fs.mkdirSync(path.dirname(TABS_FILE), { recursive: true });
  const tmp = TABS_FILE + '.' + process.pid + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(normalized, null, 2) + '\n', 'utf8');
  // 只有主文件可解析时才刷新 .bak，避免把坏主复制覆盖好备份。
  let mainOk = false;
  try { JSON.parse(fs.readFileSync(TABS_FILE, 'utf8').replace(/^\uFEFF/, '')); mainOk = true; } catch { /* ignore */ }
  if (mainOk) { try { fs.copyFileSync(TABS_FILE, TABS_FILE + '.bak'); } catch { /* ignore */ } }
  let last;
  for (let i = 0; i < 3; i++) {
    try { fs.renameSync(tmp, TABS_FILE); return normalized; } catch (e) { last = e; sleepSync(30); }
  }
  try { fs.unlinkSync(tmp); } catch { /* ignore */ }
  throw last || new Error('tabs.json 写入失败');
}

export function readTabs() {
  return readUnsafe().data;
}

export function tabsHealth() {
  const r = readUnsafe();
  let meta = {};
  try { meta = JSON.parse(fs.readFileSync(metaFile(), 'utf8').replace(/^\uFEFF/, '')); } catch { meta = {}; }
  return { tabs: r.data.tabs, corrupt: !!r.corrupt, restored: !!r.restored, lastReclaimAt: String(meta.lastReclaimAt || '') };
}

export function mutateTabs(fn) {
  const release = acquireLock();
  try {
    const { data } = readUnsafe();
    const result = fn(data);
    writeUnsafe(data);
    return result;
  } finally {
    release();
  }
}

export function registerTab(targetId, info = {}) {
  const id = String(targetId || '');
  if (!id) return null;
  return mutateTabs((d) => {
    const now = new Date().toISOString();
    d.tabs[id] = {
      createdAt: d.tabs[id]?.createdAt || now,
      agentId: String(info.agentId || d.tabs[id]?.agentId || ''),
      purpose: String(info.purpose || d.tabs[id]?.purpose || 'new'),
      source: String(info.source || d.tabs[id]?.source || 'tool'),
      reclaimPolicy: String(info.reclaimPolicy || d.tabs[id]?.reclaimPolicy || 'always'),
      createdBy: String(info.createdBy || d.tabs[id]?.createdBy || 'plugin'),
      generation: Number(info.generation || d.tabs[id]?.generation || 0) || 0,
      url: String(info.url || d.tabs[id]?.url || ''),
      cid: String(info.cid || d.tabs[id]?.cid || ''),
      lastActiveAt: now,
      visibleSince: '',
      windowId: Number(info.windowId || d.tabs[id]?.windowId || 0) || 0,
    };
    return d.tabs[id];
  });
}

export function unregisterTab(targetId) {
  const id = String(targetId || '');
  if (!id) return false;
  return mutateTabs((d) => {
    const had = !!d.tabs[id];
    delete d.tabs[id];
    return had;
  });
}

export function touchTab(targetId, patch = {}) {
  const id = String(targetId || '');
  if (!id) return null;
  return mutateTabs((d) => {
    if (!d.tabs[id]) return null;
    if (patch.lastActiveAt !== undefined) d.tabs[id].lastActiveAt = String(patch.lastActiveAt);
    else if (!Object.keys(patch).length) d.tabs[id].lastActiveAt = new Date().toISOString();
    if (patch.url !== undefined) d.tabs[id].url = String(patch.url);
    if (patch.cid !== undefined) d.tabs[id].cid = String(patch.cid);
    if (patch.visibleSince !== undefined) d.tabs[id].visibleSince = String(patch.visibleSince);
    if (patch.windowId !== undefined) d.tabs[id].windowId = Number(patch.windowId) || 0;
    if (patch.renamePendingUntil !== undefined) d.tabs[id].renamePendingUntil = String(patch.renamePendingUntil || '');
    if (patch.renameStartedAt !== undefined) d.tabs[id].renameStartedAt = String(patch.renameStartedAt || '');
    if (patch.purpose !== undefined) d.tabs[id].purpose = String(patch.purpose);
    if (patch.reclaimPolicy !== undefined) d.tabs[id].reclaimPolicy = String(patch.reclaimPolicy);
    return d.tabs[id];
  });
}

export function setLastReclaimAt(iso) {
  const value = String(iso || new Date().toISOString());
  try { patchMeta({ lastReclaimAt: value }); } catch { /* ignore */ }
  return value;
}

export function readMeta() {
  try { return JSON.parse(fs.readFileSync(metaFile(), 'utf8').replace(/^\uFEFF/, '')) || {}; }
  catch { return {}; }
}

export function patchMeta(patch = {}) {
  try {
    const current = readMeta();
    const next = { ...current, ...patch };
    fs.mkdirSync(path.dirname(metaFile()), { recursive: true });
    const tmp = metaFile() + '.' + process.pid + '.' + Date.now() + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(next, null, 2) + '\n', 'utf8');
    fs.renameSync(tmp, metaFile());
    return next;
  } catch { return readMeta(); }
}

// 0.8.9 迁移：0.8.8 遗留 NTP 只收养一次，登记为 startup；之后纳入 3 分钟回收。
export async function adoptLegacyNtp() {
  const meta = readMeta();
  if (meta.legacyAdopted) return 0;
  let targets = [];
  try { targets = await listTargets(); } catch { return 0; }
  const tabs = readTabs().tabs || {};
  let n = 0;
  for (const t of targets) {
    if (!t || t.type !== 'page' || tabs[t.id]) continue;
    if (!/^chrome:\/\/newtab|^about:blank/i.test(String(t.url || ''))) continue;
    registerTab(t.id, {
      purpose: 'spare', source: 'startup', reclaimPolicy: 'always', createdBy: 'plugin',
      url: String(t.url || ''),
    });
    n++;
  }
  patchMeta({ legacyAdopted: true, legacyAdoptedAt: new Date().toISOString() });
  return n;
}

export async function adoptStartupPage(gen, ids) {
  const g = readGuardState();
  const generation = Number(gen) || Number(g.generation) || 0;
  const meta = readMeta();
  let pending = Array.isArray(meta.pendingAdopt) ? meta.pendingAdopt.slice() : [];
  let pendingGen = Number(meta.pendingGen) || 0;
  if (Array.isArray(ids) && ids.length) {
    pending = [...new Set(ids.map(String))];
    pendingGen = generation;
    patchMeta({ pendingAdopt: pending, pendingGen });
  }
  if (Number(meta.adoptedGeneration) === generation && pending.length === 0) {
    return { adopted: 0, done: true, generation };
  }
  if (pendingGen !== generation) pending = [];
  let candidate = pending.length ? pending : (Number(g.generation) === generation ? g.startupTargetIds : []);
  if (!candidate.length && Number(g.generation) !== generation) {
    return { adopted: 0, done: false, stale: true, generation };
  }
  let targets = [];
  try { targets = await listTargets(); } catch { return { adopted: 0, done: false, error: 'cdp-down', generation }; }
  const byId = new Map(targets.map((t) => [t.id, t]));
  const tabs = readTabs().tabs || {};
  let registered = 0;
  const unresolved = [];
  for (const id of candidate) {
    if (!byId.has(id)) continue; // target 已消失 → 视为已解决
    if (tabs[id]) continue;      // 幂等去重
    const t = byId.get(id);
    registerTab(id, {
      purpose: 'spare',
      source: 'startup',
      reclaimPolicy: 'always',
      createdBy: 'plugin',
      generation,
      url: String((t && t.url) || ''),
    });
    registered++;
  }
  const nowTabs = readTabs().tabs || {};
  for (const id of candidate) {
    if (byId.has(id) && !nowTabs[id]) unresolved.push(id);
  }
  patchMeta({
    pendingAdopt: unresolved,
    pendingGen: generation,
    adoptedGeneration: unresolved.length === 0 ? generation : (Number(meta.adoptedGeneration) || null),
  });
  return { adopted: registered, done: unresolved.length === 0, generation };
}

export function markTabIdle(targetId) {
  const id = String(targetId || '');
  if (!id) return null;
  return mutateTabs((d) => {
    if (!d.tabs[id]) return null;
    d.tabs[id].lastActiveAt = new Date(Date.now() - 24 * 3600 * 1000).toISOString();
    return d.tabs[id];
  });
}

// 进程内 in-flight：ask/review/new_chat/bind/create/rename 进入置位，finally 复位。
const inflight = new Set();
export function markInFlight(targetId) {
  const id = String(targetId || '');
  if (id) inflight.add(id);
  return id;
}
export function unmarkInFlight(targetId) {
  const id = String(targetId || '');
  if (id) inflight.delete(id);
}
export function isInFlight(targetId) {
  return inflight.has(String(targetId || ''));
}
export function inflightSnapshot() {
  return [...inflight];
}

// 0.9.0：后台改名待处理页精确标记（不阻塞普通任务 in-flight 的 close 调用）。
const renamePending = new Set();
export function markRenamePending(targetId) {
  const id = String(targetId || '');
  if (id) renamePending.add(id);
  return id;
}
export function unmarkRenamePending(targetId) {
  const id = String(targetId || '');
  if (id) renamePending.delete(id);
}
export function isRenamePending(targetId) {
  return renamePending.has(String(targetId || ''));
}
export function renamePendingSnapshot() {
  return [...renamePending];
}