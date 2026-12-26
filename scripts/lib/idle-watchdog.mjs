// 0.8.9 空闲 watchdog：adopt 兜底、3 分钟关页、无页关窗、孤儿周期扫描。
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { listTargets, closeTarget, getWindowForTarget, evaluate } from './cdp.mjs';
import { tabsHealth, touchTab, unregisterTab, readMeta, patchMeta, readTabs, adoptStartupPage, adoptLegacyNtp, isInFlight, registerTab } from './tab-registry.mjs';
import { closeManagedTab, probeTabState, listAgentRecords } from './agent-sessions.mjs';
import { readTasks, scanOrphansPeriodic } from './task-store.mjs';
import { readGuardState, readLedger } from './chrome-guard.mjs';
import { probeCdp } from './chrome-provider.mjs';
import { markIdleReclaim } from './idle-reclaim.mjs';
import { appendJsonLog } from './log-rotate.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const CLI = path.join(ROOT, 'scripts', 'chrome-guard.mjs');
let timer = null;
let chain = Promise.resolve();
let lastReconcileAt = 0;
const closeFailedAt = new Map();
const keptAt = new Map();
let localTasksProvider = () => [];

function cfg() {
  try { return JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8').replace(/^\uFEFF/, '')); }
  catch { return {}; }
}

function idleMs() {
  const c = cfg();
  return Math.max(1, Number(c.idleCloseMinutes ?? c.idleTabMinutes) || 3) * 60000;
}

function log(event) {
  try {
    appendJsonLog(path.join(ROOT, 'output', 'window-activity.log'), event, { rootDir: path.join(ROOT, 'output') });
  } catch { /* ignore */ }
}

async function reconcileViaCli() {
  return new Promise((resolve) => {
    execFile(process.execPath, [CLI, 'reconcile'], { timeout: 30000, windowsHide: true }, () => resolve());
  });
}

async function adoptIfNeeded() {
  const g = readGuardState();
  if (!g.generation) return;
  const meta = readMeta();
  if (g.migratedLegacy && !meta.legacyAdopted) {
    try { await adoptLegacyNtp(); } catch { /* ignore */ }
  }
  const pending = Array.isArray(meta.pendingAdopt) ? meta.pendingAdopt : [];
  const tabs = readTabs().tabs || {};
  const missing = (g.startupTargetIds || []).filter((id) => !tabs[id]);
  if (Number(meta.adoptedGeneration) === g.generation && pending.length === 0 && missing.length === 0) return;
  await adoptStartupPage(g.generation, missing.length ? missing : undefined);
}

async function ledgerCheck(now) {
  const ledger = readLedger();
  let stale = false;
  for (const rec of Object.values(ledger.instances || {})) {
    if (!rec || rec.status !== 'running') continue;
    let alive = false;
    try { process.kill(Number(rec.pid), 0); alive = true; } catch (e) { alive = !!(e && (e.code === 'EPERM' || e.code === 'EACCES')); }
    if (!alive) { stale = true; break; }
    if (rec.state === 'starting' && rec.startedAt && now - Date.parse(rec.startedAt) > 45000) { stale = true; break; }
  }
  if (stale && now - lastReconcileAt > 60000) {
    lastReconcileAt = now;
    await reconcileViaCli();
  }
}

async function pageActivity(ws) {
  try {
    const raw = await evaluate(ws, `(() => {
      if (!window.__glmActivityHooked) {
        window.__glmActivityHooked = true;
        window.__glmLastInput = 0;
        for (const ev of ['keydown','mousedown','input','touchstart']) {
          document.addEventListener(ev, () => { window.__glmLastInput = Date.now(); }, true);
        }
      }
      return JSON.stringify({
        draft: String((document.querySelector('textarea.el-textarea__inner') || {}).value || '').trim().slice(0, 80),
        lastInput: Number(window.__glmLastInput) || 0
      });
    })()`, 2);
    const d = JSON.parse(raw);
    return { draft: String(d.draft || ''), lastInput: Number(d.lastInput) || 0 };
  } catch { return { draft: '', lastInput: 0, error: true }; }
}

async function consolidateRegisteredWindows(now, targets, tasks) {
  const tabs = tabsHealth().tabs || {};
  const busyAgents = new Set();
  const busyCids = new Set();
  for (const t of Object.values(tasks || {})) {
    if (t && ['queued', 'running'].includes(String(t.status || ''))) {
      busyAgents.add(String(t.agentId || ''));
      const cid = String(t.cid || t.conversationId || '');
      if (cid) busyCids.add(cid);
    }
  }
  const groups = new Map();
  for (const target of targets) {
    const meta = tabs[target.id];
    if (!meta || meta.reclaimPolicy === 'never') continue;
    if (String(meta.createdBy || '') === 'external' || String(meta.source || '') === 'external') continue;
    if (meta.purpose === 'anchor') continue;
    if (meta.agentId && busyAgents.has(String(meta.agentId))) continue;
    if (meta.cid && busyCids.has(String(meta.cid))) continue;
    let w = 0;
    try { w = await getWindowForTarget(target.id); } catch { continue; }
    if (!w) continue;
    if (!groups.has(w)) groups.set(w, []);
    groups.get(w).push({ target, meta });
  }
  if (groups.size <= 1) return 0;
  const entries = [...groups.entries()].map(([w, list]) => ({
    w,
    list,
    latest: Math.max(...list.map((x) => Date.parse(x.meta.lastActiveAt || x.meta.createdAt || '') || 0)),
  }));
  const metaNow = readMeta();
  const preferred = new Set([...(Array.isArray(metaNow.windowPool) ? metaNow.windowPool.map(Number) : []), Number(metaNow.anchorWindowId) || 0].filter(Boolean));
  entries.sort((a, b) => (Number(preferred.has(b.w)) - Number(preferred.has(a.w))) || (b.list.length - a.list.length) || (b.latest - a.latest));
  const canonical = entries[0].w;
  let closed = 0;
  for (const e of entries.slice(1)) {
    for (const x of e.list) {
      if (isInFlight(x.target.id)) continue;
      const ok = await closeManagedTab(x.target.id);
      if (ok) closed++;
    }
    log({ action: 'window-consolidate', windowId: e.w, canonical, closed: e.list.length });
  }
  if (closed > 0) {
    try { patchMeta({ windowPool: [canonical], anchorWindowId: canonical }); } catch { /* ignore */ }
  }
  return closed;
}

// 0.8.10-fixed：校准 tabs 的 windowId，防止页被移动后统计出多个窗口。
export async function calibrateTabWindows() {
  const tabs = tabsHealth().tabs || {};
  let fixed = 0;
  for (const [id, t] of Object.entries(tabs)) {
    if (!t) continue;
    try {
      const w = await getWindowForTarget(id);
      if (w && Number(t.windowId) !== Number(w)) { touchTab(id, { windowId: w }); fixed++; }
    } catch { /* ignore */ }
  }
  return fixed;
}

// 0.8.10-fixed：把插件/自愈遗留的未登记 chatglm 首页页收养为 spare，纳入正常回收流程。
export async function adoptUnmanagedChatPages(now, targets) {
  const tabs = tabsHealth().tabs || {};
  const pluginWindows = new Set();
  for (const t of Object.values(tabs)) { const w = Number(t && t.windowId) || 0; if (w) pluginWindows.add(w); }
  try {
    const meta = readMeta();
    for (const w of (Array.isArray(meta.windowPool) ? meta.windowPool : [])) { const n = Number(w) || 0; if (n) pluginWindows.add(n); }
    if (Number(meta.anchorWindowId) || 0) pluginWindows.add(Number(meta.anchorWindowId));
  } catch { /* ignore */ }
  const bound = new Set();
  try {
    for (const r of Object.values(listAgentRecords() || {})) {
      if (!r) continue;
      if (r.targetId) bound.add(String(r.targetId));
      if (r.activeBinding && r.activeBinding.targetId) bound.add(String(r.activeBinding.targetId));
      for (const b of (Array.isArray(r.bindings) ? r.bindings : [])) {
        if (b && b.targetId) bound.add(String(b.targetId));
      }
    }
  } catch { /* ignore */ }
  let adopted = 0;
  for (const target of targets) {
    if (!target || !target.id || tabs[target.id] || bound.has(String(target.id))) continue;
    const url = String(target.url || '');
    if (!/chatglm\.cn/i.test(url)) continue;
    const rootOnly = /^https?:\/\/chatglm\.cn\/?(?:[?#].*)?$/i.test(url);
    let windowId = 0;
    try { windowId = await getWindowForTarget(target.id); } catch { /* ignore */ }
    // 根路径页一律可收养；带 cid 的会话页仅当位于插件窗口时收养，避免误关用户页。
    if (!rootOnly && !(windowId && pluginWindows.has(Number(windowId)))) continue;
    const ws = target.webSocketDebuggerUrl;
    if (!ws) continue;
    let probe = null;
    try { probe = await probeTabState(ws); } catch { continue; }
    if (!probe || !probe.ok || probe.generating) continue;
    const activity = await pageActivity(ws);
    if (!activity || activity.error) continue;
    if (activity.draft) continue;
    if (activity.lastInput && now - activity.lastInput < 30000) continue;
    try {
      registerTab(target.id, { agentId: '', purpose: 'spare', source: 'unmanaged', reclaimPolicy: 'always', createdBy: 'plugin', url, cid: '', windowId });
      adopted++;
      log({ action: 'adopt-unmanaged', targetId: target.id, windowId, url, cidPage: !rootOnly });
    } catch { /* ignore */ }
  }
  return adopted;
}

function busyAgentsOf(tasks = {}) {
  const out = new Set();
  for (const t of Object.values(tasks || {})) {
    if (t && ['queued', 'running'].includes(String(t.status || ''))) out.add(String(t.agentId || ''));
  }
  return out;
}

export function isIdleCloseProtected(id, tab, busyAgents = new Set()) {
  if (!id || !tab) return true;
  if (isInFlight(id)) return true;
  return !!(tab.agentId && busyAgents && busyAgents.has(String(tab.agentId)));
}

async function closeIdlePages(now, targets, tasks) {
  const tabs = tabsHealth().tabs || {};
  const busyAgents = busyAgentsOf(tasks);
  const byId = new Map(targets.map((t) => [t.id, t]));
  const closed = [];
  for (const [id, tab] of Object.entries(tabs)) {
    if (!tab) continue;
    if (tab.purpose === 'anchor') { try { unregisterTab(id); } catch { /* ignore */ } continue; }
    if (tab.reclaimPolicy === 'never') { try { touchTab(id); } catch { /* ignore */ } continue; }
    const target = byId.get(id);
    if (!target) { try { unregisterTab(id); } catch { /* ignore */ } continue; }
    if (isIdleCloseProtected(id, tab, busyAgents)) continue;
    const last = Date.parse(tab.lastActiveAt || tab.createdAt || '') || 0;
    if (last && now - last < idleMs()) continue;
    const failedAt = closeFailedAt.get(id) || 0;
    if (failedAt && now - failedAt < 3 * 60000) continue;
    const probe = await probeTabState(target.webSocketDebuggerUrl);
    if (!probe.ok || probe.generating) continue;
    const activity = await pageActivity(target.webSocketDebuggerUrl);
    if (activity.error) continue;
    if (activity.draft) { try { touchTab(id); } catch { /* ignore */ } continue; }
    if (activity.lastInput && now - activity.lastInput < 30000) continue;
    // 关闭前再读一次最新任务，防止快照过期/新任务刚启动的 TOCTOU 窗口。
    if (isIdleCloseProtected(id, tab, busyAgentsOf(readTasks().tasks || {}))) continue;
    if (isInFlight(id)) continue;
    const ok = await closeManagedTab(id);
    if (ok) {
      closed.push(id);
      try { markIdleReclaim({ agentId: tab.agentId || '', targetId: id, cid: tab.cid || '', at: now }); } catch { /* ignore */ }
      log({ action: 'idle-close', targetId: id, agentId: tab.agentId || '', cid: tab.cid || '', windowId: tab.windowId || 0, reason: 'idle-3m' });
    } else {
      closeFailedAt.set(id, now);
    }
  }
  return closed;
}

async function closeEmptyWindows(now, targets) {
  const tabs = tabsHealth().tabs || {};
  const byWindow = new Map();
  for (const t of targets) {
    let w = 0;
    try { w = await getWindowForTarget(t.id); } catch { continue; }
    if (!w) continue;
    if (!byWindow.has(w)) byWindow.set(w, []);
    byWindow.get(w).push(t);
  }
  let closedWindows = 0;
  for (const [windowId, list] of byWindow) {
    const meta = (id) => tabs[id] || null;
    // 新建/刚收养的 startup 页未满 3 分钟：绝不能立即关窗，否则自愈启动会被 watchdog 马上杀掉。
    const freshStartup = list.some((t) => {
      const m = meta(t.id);
      if (!m || m.source !== 'startup') return false;
      const last = Date.parse(m.lastActiveAt || m.createdAt || '') || 0;
      return !last || now - last < idleMs();
    });
    if (freshStartup) continue;
    const blockers = list.filter((t) => {
      const m = meta(t.id);
      if (!m) return true; // 未登记用户页
      if (m.reclaimPolicy === 'never') return true;
      if (m.source !== 'startup') return true;
      return false;
    });
    if (blockers.length > 0) {
      const last = keptAt.get(windowId) || 0;
      if (!last || now - last > 3 * 60000) {
        keptAt.set(windowId, now);
        log({ action: 'window-kept:user-page', windowId, blockers: blockers.length });
      }
      continue;
    }
    for (const t of list) {
      try { await closeTarget(t.id); } catch { /* ignore */ }
      try { unregisterTab(t.id); } catch { /* ignore */ }
    }
    closedWindows++;
    log({ action: 'window-idle', windowId, closed: list.length });
  }
  if (closedWindows) await reconcileViaCli();
  return closedWindows;
}

function hasActiveTasksLocal() {
  const tasks = readTasks().tasks || {};
  return Object.values(tasks).some((t) => {
    if (!t) return false;
    const st = String(t.status || '').toLowerCase();
    if (['done', 'failed', 'timeout', 'canceled', 'cancelled', 'abandoned'].includes(st)) return false;
    if (st === 'queued' || st === 'running') return true;
    return /sending|sent|generating|monitor|wait-reply|retrying/i.test(String(t.phase || ''));
  });
}

export async function tick(now = Date.now()) {
  try { await adoptIfNeeded(); } catch { /* ignore */ }
  try { await ledgerCheck(now); } catch { /* ignore */ }
  const active = hasActiveTasksLocal();
  let cfg = {};
  try { cfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8').replace(/^\uFEFF/, '')); } catch { /* ignore */ }
  const probe = await probeCdp(Math.max(1, Number(cfg.cdpPort) || 9024), 2000);
  if (!probe.ok) return { ok: false, skipped: 'cdp-down' };
  let targets = [];
  try { targets = (await listTargets()).filter((t) => t.type === 'page'); } catch { return { ok: false, skipped: 'cdp-down' }; }
  const tasks = readTasks().tasks || {};
  try { await calibrateTabWindows(); } catch { /* ignore */ }
  let adopted = 0;
  try { adopted = await adoptUnmanagedChatPages(now, targets); } catch { /* ignore */ }
  // 0.11.2（并入 0.11.3 范围）：窗口数硬管控——活跃任务期间也合并多余插件窗口（跳过活跃任务页/外部页）。
  let consolidated = 0;
  try { consolidated = await consolidateRegisteredWindows(now, targets, tasks); } catch { /* ignore */ }
  if (active) {
    // 0.8.10-fixed：有活动任务时不再全局跳过回收；只回收“所属 agent 无 queued/running”的空闲页。
    const closed = await closeIdlePages(now, targets, tasks);
    return { ok: true, partial: 'active-tasks', adopted, closed, closedWindows: 0, consolidated, orphans: [] };
  }
  const closed = await closeIdlePages(now, targets, tasks);
  let remaining = [];
  try { remaining = (await listTargets()).filter((t) => t.type === 'page'); } catch { /* ignore */ }
  const closedWindows = await closeEmptyWindows(now, remaining);
  let orphans = [];
  try { orphans = await scanOrphansPeriodic({ localTasks: localTasksProvider() }); } catch { /* ignore */ }
  return { ok: true, adopted, closed, closedWindows, consolidated, orphans };
}

export function startWatchdog({ localTasks } = {}) {
  if (typeof localTasks === 'function') localTasksProvider = localTasks;
  if (timer) return { ok: true, already: true };
  const c = cfg();
  const interval = Math.max(5, Number(c.watchdogIntervalSec) || 15) * 1000;
  timer = setInterval(() => {
    const run = async () => {
      // 0.11.6：每 15s tick 空白页清扫（graceSec=blankGraceSec 默认15；事件路径另为同步关闭）
      try { const bs = await import('./blank-tab-sweep.mjs'); await bs.sweepBlankTabs({ graceSec: Number(c.blankGraceSec) || 15, reason: 'watchdog', dryRun: c.blankSweepDryRun === true }); } catch { /* ignore */ }
      return tick();
    };
    const p = chain.then(run, run);
    chain = p.catch(() => {});
  }, interval);
  if (timer.unref) timer.unref();
  log({ action: 'watchdog-start', intervalSec: interval / 1000 });
  return { ok: true, intervalSec: interval / 1000 };
}

export function stopWatchdog() {
  if (timer) { clearInterval(timer); timer = null; log({ action: 'watchdog-stop' }); }
}
