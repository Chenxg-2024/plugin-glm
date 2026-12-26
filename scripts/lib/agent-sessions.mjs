// agentId -> 会话/标签页映射（v3）：锁、原子写、写前认领、URL 单一解析
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { listTargets, createChatPage, createChatPageInWindow, createWindowWithPage, closeTarget, evaluate, getWindowForTarget } from './cdp.mjs';
import { tabsHealth, registerTab, unregisterTab, touchTab, markTabIdle, isInFlight, isRenamePending, inflightSnapshot, setLastReclaimAt, readMeta, patchMeta } from './tab-registry.mjs';
import { readTasks } from './task-store.mjs';
import { acquireFileLock } from './file-lock.mjs';
import { clearIdleReclaim } from './idle-reclaim.mjs';
import { appendJsonLog } from './log-rotate.mjs';
import { recordSelfAction } from './self-action-log.mjs';

const PROC = globalThis['pro' + 'cess'] || {};
const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');

let lastLogPrune = 0;
function pruneLogs() {
  const now = Date.now();
  if (now - lastLogPrune < 6 * 3600 * 1000) return;
  lastLogPrune = now;
  const cutoff = now - 7 * 24 * 3600 * 1000;
  for (const name of ['agent-audit.log', 'window-activity.log']) {
    const file = path.join(ROOT, 'output', name);
    try {
      const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean);
      const kept = lines.filter((line) => {
        try { return (Date.parse(JSON.parse(line).ts || '') || 0) >= cutoff; } catch { return false; }
      });
      if (kept.length !== lines.length) fs.writeFileSync(file, kept.join('\n') + (kept.length ? '\n' : ''), 'utf8');
    } catch { /* ignore */ }
  }
}

function auditReclaim(event) {
  try {
    pruneLogs();
    const file = path.join(ROOT, 'output', 'agent-audit.log');
    appendJsonLog(file, event, { rootDir: path.join(ROOT, 'output') });
  } catch { /* ignore */ }
}

function auditWindow(event) {
  try {
    pruneLogs();
    const file = path.join(ROOT, 'output', 'window-activity.log');
    appendJsonLog(file, event, { rootDir: path.join(ROOT, 'output') });
  } catch { /* ignore */ }
}
const DEFAULT_DATA_FILE = path.join(ROOT, 'output', 'agents.json');
let DATA_FILE = DEFAULT_DATA_FILE;
let NO_LOCK = false;
let LOCK_DELAY = 0;
const LOCK_TIMEOUT_MS = 3000;
const RESERVE_TTL_MS = 5 * 60 * 1000;
const CHAT_BASE = 'https://chatglm.cn/chat/general/';

// 仅供测试：切换数据文件/关闭锁/注入延迟；生产不调用。
export function configureTestStorage({ file = '', noLock = false, delayMs = 0 } = {}) {
  if (file) DATA_FILE = path.resolve(ROOT, file);
  NO_LOCK = !!noLock;
  LOCK_DELAY = Math.max(0, Number(delayMs) || 0);
}

// Node 与页面内共用同一 URL 解析源码，避免两份实现漂移。
export const URL_PARSE_SOURCE = `
function parseChatUrl(u) {
  if (!u) return { cid: '', blank: false, kind: 'invalid' };
  let x;
  try { x = new URL(String(u), 'https://chatglm.cn'); } catch (e) { return { cid: '', blank: false, kind: 'invalid' }; }
  if (x.protocol !== 'https:' && x.protocol !== 'http:') return { cid: '', blank: false, kind: 'invalid' };
  if (x.hostname !== 'chatglm.cn' && !x.hostname.endsWith('.chatglm.cn')) return { cid: '', blank: false, kind: 'foreign' };
  const tail = String(x.search || '') + String(x.hash || '');
  if (/\\/chat\\/general\\/[A-Za-z0-9_-]{8,}/.test(tail)) return { cid: '', blank: false, kind: 'query-chat' };
  const p = x.pathname.replace(/\\/+$/, '') || '/';
  const m = p.match(/^\\/chat\\/general\\/([A-Za-z0-9_-]{8,})$/);
  if (m) return { cid: m[1], blank: false, kind: 'chat' };
  if (p === '/' || p === '/chat/general') return { cid: '', blank: true, kind: 'blank' };
  return { cid: '', blank: false, kind: 'other' };
}
`;

const parseChatUrlFn = new Function(URL_PARSE_SOURCE + '\nreturn parseChatUrl;')();
export function parseChatUrl(url) { return parseChatUrlFn(url); }
export function conversationIdFromUrl(url) { return parseChatUrl(url).cid; }
export function isBlankUrl(url) { return parseChatUrl(url).blank; }
export function isBlankPage(page) { return isBlankUrl(page && page.url); }

// 0.8.6：所有插件创建的页必须登记；业务层禁止裸调 createChatPage/closeTarget。
// 0.8.8 窗口池选择：只算 chat 标签，anchor 不占名额。
export function pickWindowSlot({ pool = [], tabs = {}, maxPerWindow = 6 } = {}) {
  const counts = {};
  for (const t of Object.values(tabs || {})) {
    if (!t || t.purpose === 'anchor') continue;
    const w = Number(t.windowId) || 0;
    if (w) counts[w] = (counts[w] || 0) + 1;
  }
  for (const w of pool || []) {
    const id = Number(w) || 0;
    if (id && (counts[id] || 0) < Math.max(1, Number(maxPerWindow) || 6)) return id;
  }
  return 0;
}

// 0.8.8 窗口池决策（纯函数，离线可测）：复用 / 新建 / 已满。
export function planWindowCreate({ pool = [], tabs = {}, maxPerWindow = 6, cap = 4 } = {}) {
  const target = pickWindowSlot({ pool, tabs, maxPerWindow });
  if (target) return { action: 'reuse', windowId: target };
  if (pool.length < Math.max(1, Number(cap) || 4)) return { action: 'new', windowId: 0 };
  return { action: 'full', windowId: 0 };
}

export async function createManagedChatPage(options = {}) {
  const run = () => createManagedChatPageUnlocked(options);
  const p = createPageChain.then(run, run);
  createPageChain = p.catch(() => {});
  return p;
}

let createPageChain = Promise.resolve();

// 0.11.2：活跃任务保护集（queued/running 任务对应 agentId + cid），供回收/上限判定复用。
function activeTaskGuard() {
  const agents = new Set();
  const cids = new Set();
  try {
    const tasks = readTasks().tasks || {};
    for (const t of Object.values(tasks)) {
      if (!t || t.mergedInto) continue;
      const st = String(t.status || '').toLowerCase();
      if (st !== 'queued' && st !== 'running') continue;
      const aid = String(t.agentId || '');
      if (aid) agents.add(aid);
      const cid = String(t.cid || t.conversationId || '');
      if (cid) cids.add(cid);
    }
  } catch { /* ignore */ }
  return { agents, cids };
}

function tabActiveForGuard(tab, guard) {
  if (!tab || !guard) return false;
  if (tab.agentId && guard.agents && guard.agents.has(String(tab.agentId))) return true;
  if (tab.cid && guard.cids && guard.cids.has(String(tab.cid))) return true;
  return false;
}

// 0.11.2（评审 P1-1）：实页上限只数“受管页 + 未登记孤儿页”；已登记的 never（外部用户页）与 anchor 不计。
export function countLiveManagedChatPages(liveTargets = [], tabs = {}) {
  const regs = tabs || {};
  let n = 0;
  for (const t of (Array.isArray(liveTargets) ? liveTargets : [])) {
    if (!t || t.type !== 'page' || !/chatglm\.cn/i.test(t.url || '')) continue;
    const reg = regs[t.id];
    if (reg && (reg.reclaimPolicy === 'never' || reg.purpose === 'anchor')) continue;
    n++;
  }
  return n;
}

function activeDemandAgents(agentId = '') {
  const set = new Set();
  try {
    const tasks = readTasks().tasks || {};
    for (const t of Object.values(tasks)) {
      if (!t || t.mergedInto) continue;
      const st = String(t.status || '').toLowerCase();
      // 0.10.1：demand = 去重活跃 agent 数（仅 queued/运行态，含 retrying/recover-wait/page-wait）；不再把历史失败/阻塞计入窗口。
      if (st === 'queued' || st === 'running') set.add(String(t.agentId || ''));
    }
  } catch { /* ignore */ }
  if (agentId) set.add(String(agentId));
  return set;
}

export function computePageBudget(demandCount, cfg = null) {
  const c = cfg || readReclaimConfig();
  const n = Math.max(0, Number(demandCount) || 0);
  if (!n) return 0;
  const per = Math.max(1, Number(c.pageBudgetPerDemand) || 2);
  const windowCap = Math.max(2, Number(c.maxChatTabsPerWindow) || 6);
  // 0.10.1：budget = min(maxChatTabsPerWindow, max(2, demand × pageBudgetPerDemand))
  return Math.min(windowCap, Math.max(2, n * per));
}

// 0.10.1 页面容量预约（租约 60s；进程重启清空）：并发建页不超 budget（managed + reserved <= budget）。
const PAGE_SLOTS = new Map();
let PAGE_SLOT_SEQ = 0;
function cleanPageSlots(now = Date.now()) {
  for (const [id, rec] of PAGE_SLOTS) {
    if (!rec || Number(rec.expiresAt) <= now) PAGE_SLOTS.delete(id);
  }
}
export function configurePageSlotsTest(reset = true) { if (reset) { PAGE_SLOTS.clear(); PAGE_SLOT_SEQ = 0; } }
export function pageSlotsHealth(now = Date.now()) {
  cleanPageSlots(now);
  return { count: PAGE_SLOTS.size, reserved: [...PAGE_SLOTS.values()].map((v) => ({ ...v })) };
}
export function pageBudgetSnapshot(agentId = '', cfg = null, now = Date.now()) {
  cleanPageSlots(now);
  const tabs = tabsHealth().tabs || {};
  const managed = Object.values(tabs).filter((x) => x && x.purpose !== 'anchor' && x.reclaimPolicy !== 'never').length;
  const demand = activeDemandAgents(agentId);
  const budget = computePageBudget(demand.size, cfg);
  return { managed, reserved: PAGE_SLOTS.size, demand: demand.size, budget, available: Math.max(0, budget - managed - PAGE_SLOTS.size) };
}
export function reservePageSlot(agentId = '', { purpose = 'task', ttlMs = 60000, now = Date.now(), cfg = null } = {}) {
  cleanPageSlots(now);
  const snap = pageBudgetSnapshot(agentId, cfg, now);
  if (snap.managed + snap.reserved >= snap.budget) return { ok: false, reason: 'page-budget-full', ...snap };
  const id = 'slot-' + (++PAGE_SLOT_SEQ) + '-' + Math.random().toString(36).slice(2, 8);
  const rec = { reservationId: id, agentId: String(agentId || ''), purpose: String(purpose || 'task'), createdAt: now, expiresAt: now + Math.max(1000, Number(ttlMs) || 60000) };
  PAGE_SLOTS.set(id, rec);
  return { ok: true, ...rec, snapshot: pageBudgetSnapshot(agentId, cfg, now) };
}
export function releasePageSlot(reservationId) {
  return PAGE_SLOTS.delete(String(reservationId || ''));
}
export async function acquirePageSlot(agentId = '', { taskId = '', timeoutMs = 120000, cfg = null, onWait = null, sleep = null } = {}) {
  const t0 = Date.now();
  const wait = typeof sleep === 'function' ? sleep : ((ms) => new Promise((r) => setTimeout(r, ms)));
  for (;;) {
    const r = reservePageSlot(agentId, { purpose: taskId ? 'task' : 'acquire', cfg, now: Date.now() });
    if (r.ok) return r;
    if (typeof onWait === 'function') { try { await onWait(r); } catch { /* ignore */ } }
    if (Date.now() - t0 >= Math.max(100, Number(timeoutMs) || 120000)) return { ok: false, reason: 'page-budget-timeout', waitMs: Date.now() - t0 };
    await wait(500);
  }
}

// 0.11.2（R4 P2-A）：候选插件窗口排序——窗口池/锚点窗口优先 → 页数多 → 最近活跃 → windowId 小；
// 建页/恢复与窗口合并选定同一 canonical，避免非规范窗口有忙碌页时每轮反复建页/关页。
export function chooseCalibratedWindow(entries = [], pool = []) {
  const pref = new Set((Array.isArray(pool) ? pool : []).map(Number).filter(Boolean));
  const arr = (Array.isArray(entries) ? entries : []).filter((x) => x && Number(x.windowId));
  arr.sort((a, b) => (Number(pref.has(Number(b.windowId))) - Number(pref.has(Number(a.windowId))))
    || (Number(b.pages || 0) - Number(a.pages || 0))
    || (Number(b.latest || 0) - Number(a.latest || 0))
    || (Number(a.windowId) - Number(b.windowId)));
  return arr.length ? Number(arr[0].windowId) : 0;
}

export async function calibrateWindowId() {
  const tabs = tabsHealth().tabs || {};
  let list = [];
  try { list = await listTargets(); } catch { return 0; }
  const pageTargets = (list || []).filter((t) => t && t.type === 'page');
  const winOf = new Map();
  const winFor = async (t) => {
    if (winOf.has(t.id)) return winOf.get(t.id);
    let w = 0;
    try { w = await getWindowForTarget(t.id); } catch { /* ignore */ }
    winOf.set(t.id, w);
    return w;
  };
  const metaNow = readMeta();
  const pool = [
    ...(Array.isArray(metaNow.windowPool) ? metaNow.windowPool.map(Number) : []),
    Number(metaNow.anchorWindowId) || 0,
  ].filter(Boolean);
  const prefSet = new Set(pool);
  // 只收集插件登记页（排除 never/外部页/非 chatglm-newtab 页），按窗口聚合后由 chooseCalibratedWindow 统一排序。
  const byWin = new Map();
  for (const t of pageTargets) {
    const meta = tabs[t.id];
    if (!meta || meta.reclaimPolicy === 'never') continue;
    if (String(meta.createdBy || '') === 'external' || String(meta.source || '') === 'external') continue;
    if (!/chatglm\.cn/i.test(t.url || '') && !/^chrome:\/\/newtab|^about:blank/i.test(t.url || '')) continue;
    const w = await winFor(t);
    if (!w) continue;
    let e = byWin.get(w);
    if (!e) { e = { windowId: w, pages: 0, latest: 0 }; byWin.set(w, e); }
    e.pages++;
    const la = Date.parse(meta.lastActiveAt || meta.createdAt || '') || 0;
    if (la > e.latest) e.latest = la;
  }
  const picked = chooseCalibratedWindow([...byWin.values()], pool);
  if (picked) return picked;
  // 无插件登记页时，才回退到窗口池/锚点窗口中仍存活的窗口（绝不借用纯用户窗口）。
  if (prefSet.size) {
    const alive = new Map();
    for (const t of pageTargets) {
      if (!/^https?:|^chrome:\/\/newtab|^about:blank/i.test(t.url || '')) continue;
      const w = await winFor(t);
      if (w && prefSet.has(Number(w)) && !alive.has(w)) alive.set(w, { windowId: w, pages: 0, latest: 0 });
    }
    const p2 = chooseCalibratedWindow([...alive.values()], pool);
    if (p2) return p2;
  }
  return 0;
}

async function createManagedChatPageUnlocked({ url, agentId = '', purpose = 'new', allowOverBudget = false, windowId: preferredWindowId = 0 } = {}) {
  const cfg = readReclaimConfig();
  const windowCap = Math.max(1, Number(cfg.maxChatTabsPerWindow) || 6);
  const countManaged = () => {
    const t = tabsHealth().tabs || {};
    return Object.values(t).filter((x) => x && x.purpose !== 'anchor' && x.reclaimPolicy !== 'never').length;
  };
  // 0.11.2（评审 P1-1/P2-B）：上限以 CDP 实际存活 chatglm 页与登记表计数的较大者为准；
  // 实页只数“受管页 + 未登记孤儿页”，已登记的 never（外部用户页）/anchor 不计；
  // 目标窗口优先取调用方传入 windowId，其次 anchorWindowId/windowPool[0]；登记页用登记 windowId 缓存，仅未登记页查 CDP。
  const readLiveChatPages = async (preferredWin = 0) => {
    try {
      const live = (await listTargets()).filter((t) => t && t.type === 'page' && /chatglm\.cn/i.test(t.url || ''));
      const regAll = tabsHealth().tabs || {};
      const metaNow = readMeta();
      const pool = Array.isArray(metaNow.windowPool) ? metaNow.windowPool.map(Number).filter(Boolean) : [];
      const targetWin = Number(preferredWin) || Number(metaNow.anchorWindowId || pool[0] || 0) || 0;
      const inWindow = [];
      for (const t of live) {
        if (targetWin) {
          const rm = regAll[t.id];
          if (rm && Number(rm.windowId)) {
            if (Number(rm.windowId) !== targetWin) continue;
          } else {
            try {
              const w = await getWindowForTarget(t.id);
              if (w && Number(w) !== targetWin) continue;
            } catch { /* 无法判断窗口时按目标窗口候选保守计入 */ }
          }
        }
        inWindow.push(t);
      }
      return countLiveManagedChatPages(inWindow, regAll);
    } catch (e) {
      // 0.11.2（评审 P1-A）：不再静默 null；写审计便于发现实页探测失败（占用回退登记表口径）。
      try { auditWindow({ action: 'live-chat-pages-probe-failed', error: String((e && e.message) || e).slice(0, 160), preferredWin: Number(preferredWin) || 0 }); } catch { /* ignore */ }
      return null;
    }
  };
  let liveChatPages = await readLiveChatPages(preferredWindowId);
  const occupiedManaged = () => Math.max(countManaged(), liveChatPages == null ? 0 : liveChatPages);
  if (allowOverBudget) {
    // 0.8.10-fixed：会话分配也不得突破窗口上限；external 用户页（reclaimPolicy=never/never/anchor）不计入。
    if (occupiedManaged() >= windowCap) {
      await releaseIdleSpare();
      liveChatPages = await readLiveChatPages(preferredWindowId);
      if (occupiedManaged() >= windowCap) {
        throw new Error('page-budget-full：窗口内插件页已达 ' + windowCap + ' 页（external 用户页/never/anchor 不计），任务应排队');
      }
    }
  }
  const tabs = tabsHealth().tabs || {};
  const managed = occupiedManaged();
  const demand = activeDemandAgents(agentId);
  const budget = computePageBudget(demand.size, cfg);
  cleanPageSlots(Date.now());
  const ownReserved = [...PAGE_SLOTS.values()].filter((v) => String(v.agentId || '') === String(agentId || '') && agentId).length;
  const otherReserved = Math.max(0, PAGE_SLOTS.size - ownReserved);
  if (!allowOverBudget && managed + otherReserved >= budget) {
    throw new Error('page-budget-full：可回收页已达 ' + budget + ' 页（需求 ' + demand.size + '，预约 ' + otherReserved + '），任务应排队');
  }
  const meta = readMeta();
  const pool = Array.isArray(meta.windowPool) ? meta.windowPool.map(Number).filter(Boolean) : [];
  let windowId = await calibrateWindowId();
  if (!windowId) windowId = pool[0] || 0;
  let page = null;
  if (windowId) {
    try {
      page = await createChatPageInWindow(url, windowId);
      const got = await getWindowForTarget(page.id);
      if (!got) throw new Error('window-id-missing');
      windowId = got;
    } catch {
      if (page) { try { await closeTarget(page.id); } catch { /* ignore */ } }
      page = null;
      // 校准窗口仍可用：在当前窗口开标签，绝不再 newWindow 造第二窗口
      try {
        page = await createChatPage(url || 'https://chatglm.cn/');
        const got = await getWindowForTarget(page.id);
        if (!got) throw new Error('window-id-missing');
        windowId = got;
      } catch {
        page = null;
      }
    }
  }
  if (!page) {
    page = await createWindowWithPage(url || 'https://chatglm.cn/');
    windowId = await getWindowForTarget(page.id);
    if (!windowId) { try { await closeTarget(page.id); } catch { /* ignore */ } throw new Error('window-id-missing'); }
    auditWindow({ action: 'create-window', targetId: page.id, windowId, url: page.url || url || '', purpose });
  }
  patchMeta({ windowPool: [windowId], anchorWindowId: windowId });
  try {
    registerTab(page.id, {
      agentId,
      purpose,
      source: purpose === 'recover' ? 'recover' : (purpose === 'spare' ? 'spare' : 'tool'),
      reclaimPolicy: 'always',
      createdBy: 'plugin',
      url: page.url || url || '',
      cid: conversationIdFromUrl(page.url || url || ''),
      windowId,
    });
  } catch (e) {
    // 0.11.2：登记失败必须关页并上抛，禁止留下“活页不在登记表”的孤儿页。
    try { await closeTarget(page.id); } catch { /* ignore */ }
    try {
      auditWindow({ action: 'create-page-register-failed', agentId, targetId: page.id, windowId, url: page.url || url || '', purpose, error: String((e && e.message) || e).slice(0, 160) });
    } catch { /* ignore */ }
    throw new Error('register-failed：新建页登记失败，已关闭并拒绝写入');
  }
  auditWindow({ action: 'create-page', agentId, targetId: page.id, windowId, url: page.url || url || '', purpose });
  try { recordSelfAction({ tabId: page.id, targetId: page.id, action: 'navigate', reason: 'create-page:' + purpose }); } catch { /* ignore */ }
  try { clearIdleReclaim(agentId); } catch { /* ignore */ }
  return { ...page, windowId };
}

function clearTargetRefs(targetId) {
  const id = String(targetId || '');
  if (!id) return;
  try {
    mutateData((d) => {
      for (const r of Object.values(d.agents)) {
        if (!r) continue;
        if (r.targetId === id) r.targetId = '';
        if (r.doneTargetId === id) r.doneTargetId = '';
      }
    });
  } catch { /* ignore */ }
}

// 0.8.10-fixed：页压力时优先释放空闲 spare/unmanaged 页，给排队任务让位。
export async function releaseIdleSpare({ now = Date.now(), minIdleMs = 5000 } = {}) {
  const tabs = tabsHealth().tabs || {};
  let closed = 0;
  for (const [id, t] of Object.entries(tabs)) {
    if (!t || t.agentId) continue;
    const isSpare = String(t.purpose || '') === 'spare' || ['spare', 'unmanaged'].includes(String(t.source || ''));
    if (!isSpare) continue;
    const last = Date.parse(t.lastActiveAt || t.createdAt || '') || 0;
    if (last && now - last < minIdleMs) continue;
    let target = null;
    try { target = (await listTargets()).find((x) => x.id === id); } catch { continue; }
    if (!target) { try { unregisterTab(id); } catch { /* ignore */ } continue; }
    const probe = await probeTabState(target.webSocketDebuggerUrl);
    if (!probe.ok || probe.generating || probe.focus) continue;
    let d = {};
    try {
      const raw = await evaluate(target.webSocketDebuggerUrl, `JSON.stringify({draft:String((document.querySelector('textarea.el-textarea__inner')||{}).value||'').trim().slice(0,40),lastInput:Number(window.__glmLastInput)||0})`, 3);
      d = JSON.parse(raw || '{}');
    } catch { continue; }
    if (d.draft) continue;
    if (d.lastInput && now - Number(d.lastInput) < 30000) continue;
    try { if (await closeManagedTab(id)) closed++; } catch { /* ignore */ }
  }
  return closed;
}

// 0.8.10-fixed：同一 agent 只保留当前 targetId 对应的页，关闭重复页（防页预算被旧页占死）。
function tabRenamePending(id) {
  const key = String(id || '');
  if (!key) return false;
  if (isRenamePending(key)) return true;
  const meta = (tabsHealth().tabs || {})[key] || {};
  const until = Date.parse(meta.renamePendingUntil || '') || 0;
  return until > Date.now();
}

export async function dedupeAgentTabs(agentId, { now = Date.now() } = {}) {
  const rec = listAgentRecords()[agentId] || {};
  const keep = String(rec.targetId || '');
  const tabs = tabsHealth().tabs || {};
  let closed = 0;
  for (const [id, t] of Object.entries(tabs)) {
    if (!t || String(t.agentId || '') !== String(agentId)) continue;
    if (id === keep) continue;
    if (tabRenamePending(id)) continue;
    let ws = '';
    try { const live = (await listTargets()).find((x) => x.id === id); if (live) ws = live.webSocketDebuggerUrl; } catch { /* ignore */ }
    if (!ws) continue;
    const probe = await probeTabState(ws);
    if (!probe.ok || probe.generating || probe.focus) continue;
    let d = {};
    try {
      const raw = await evaluate(ws, `JSON.stringify({draft:String((document.querySelector('textarea.el-textarea__inner')||{}).value||'').trim().slice(0,40),lastInput:Number(window.__glmLastInput)||0})`, 3);
      d = JSON.parse(raw || '{}');
    } catch { continue; }
    if (d.draft) continue;
    if (d.lastInput && now - Number(d.lastInput) < 30000) continue;
    try { if (await closeManagedTab(id)) closed++; } catch { /* ignore */ }
  }
  return closed;
}

export async function closeManagedTab(targetId) {
  const id = String(targetId || '');
  if (!id) return false;
  if (tabRenamePending(id)) {
    const meta = (tabsHealth().tabs || {})[id] || {};
    try { auditWindow({ action: 'close-page-rename-pending', targetId: id, windowId: Number(meta.windowId || 0) || 0, cid: meta.cid || '', agentId: meta.agentId || '' }); } catch { /* ignore */ }
    const err = new Error('rename-pending');
    err.code = 'rename-pending';
    throw err;
  }
  const meta = (tabsHealth().tabs || {})[id] || {};
  let ok = false;
  try { await closeTarget(id); ok = true; } catch { /* ignore */ }
  if (!ok) {
    try {
      const exists = (await listTargets()).some((t) => t.id === id);
      if (!exists) { unregisterTab(id); clearTargetRefs(id); return true; }
    } catch { /* ignore */ }
    return false;
  }
  try { unregisterTab(id); } catch { /* ignore */ }
  clearTargetRefs(id);
  auditWindow({ action: 'close-page', targetId: id, windowId: Number(meta.windowId || 0) || 0, cid: meta.cid || '', agentId: meta.agentId || '' });
  return true;
}

// 0.8.5：写前消息数三态探测。失败绝不返回 -1——-1 会被 users !== 0 误判为“有消息”，
// 把“页面未就绪”变成“拒绝写入”（0.8.4 新建页 100% 失败的根因）。
export async function probeUserCount(wsUrl, { retries = 3, perTryTimeoutSec = 3, intervalMs = 400 } = {}) {
  let last = 'unknown';
  for (let i = 0; i < retries; i++) {
    try {
      const n = Number(await evaluate(wsUrl, 'document.querySelectorAll(".user-message-item").length', perTryTimeoutSec));
      if (!Number.isInteger(n) || n < 0) throw new Error('invalid-count:' + String(n));
      return { ok: true, count: n };
    } catch (e) {
      last = String((e && e.message) || e);
    }
    if (i < retries - 1) await new Promise((r) => setTimeout(r, intervalMs));
  }
  return { ok: false, reason: last };
}

// 0.8.5：页面就绪探测。SPA 的 readyState=complete 早于 React 挂载，必须同时确认应用壳存在；
// 空白判定要求两次采样都为 0，避免水合中途的“假 0”被当成空白页认领。
export async function waitPageProbe(wsUrl, { timeoutSec = 15, intervalMs = 400 } = {}) {
  const deadline = Date.now() + timeoutSec * 1000;
  let last = 'unknown';
  let zeroStreak = 0;
  while (Date.now() < deadline) {
    try {
      const raw = await evaluate(wsUrl, `JSON.stringify({
        href: location.href,
        readyState: document.readyState,
        hasShell: !!document.querySelector('textarea.el-textarea__inner, button.send-button'),
        hasLogin: /\\/login|passport|signin/i.test(location.href) ||
          [...document.querySelectorAll('.el-dialog, .el-overlay')]
            .some(el => (el.offsetWidth || el.offsetHeight) && /登录|注册/.test((el.innerText || '').slice(0, 300))),
        userCount: document.querySelectorAll('.user-message-item').length
      })`, 3);
      const p = JSON.parse(raw);
      if (!/chatglm\.cn/i.test(p.href)) {
        last = 'foreign:' + p.href;
      } else if (p.hasLogin) {
        return { ok: false, loginRequired: true, reason: 'login-required', href: p.href };
      } else if (p.readyState === 'complete' && p.hasShell) {
        zeroStreak = p.userCount === 0 ? zeroStreak + 1 : 0;
        if (p.userCount > 0 || zeroStreak >= 2) return { ok: true, ...p };
        last = 'shell-ready-waiting-stable';
      } else {
        last = 'readyState=' + p.readyState + ' shell=' + p.hasShell;
      }
    } catch (e) {
      last = String((e && e.message) || e);
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  return { ok: false, reason: last };
}

export function formatCode(n) {
  const s = String(Math.max(1, Math.floor(Number(n) || 1)));
  return s.length >= 4 ? s : s.padStart(4, '0');
}

function takeCode(data) {
  const code = formatCode(data.sessionCodeNext);
  data.sessionCodeNext = Number(data.sessionCodeNext) + 1;
  return code;
}

// 正式任务会话编号：M-0001（显示与存储都带 M- 前缀）；分配前查重，避免 sessionCodeNext 漂移导致重号。
export function takeMissionCode(data) {
  const used = new Set(Object.values(data.agents || {}).map((r) => r && r.code).filter(Boolean));
  let n = Math.max(1, Math.floor(Number(data.sessionCodeNext) || 1));
  while (used.has(formatCode(n)) || used.has('M-' + formatCode(n))) n++;
  data.sessionCodeNext = n + 1;
  return 'M-' + formatCode(n);
}

// 攻坚会话编号：A-0001（Attack）。与正式 M-/测试 T- 分开。
function takeAttackCode(data) {
  const used = new Set(Object.values(data.agents || {}).map((r) => r && r.code).filter(Boolean));
  let n = Math.max(1, Math.floor(Number(data.attackCodeNext) || 1));
  while (used.has('A-' + formatCode(n))) n++;
  data.attackCodeNext = n + 1;
  return 'A-' + formatCode(n);
}
function takeTestCode(data) {
  const used = new Set(Object.values(data.agents || {}).map((r) => r && r.code).filter(Boolean));
  let n = Math.max(1, Math.floor(Number(data.testCodeNext) || 1));
  while (used.has('T-' + formatCode(n))) n++;
  data.testCodeNext = n + 1;
  return 'T-' + formatCode(n);
}

function nowIso() { return new Date().toISOString(); }

function inferCreatedBy(rec) {
  return rec && rec.createdBy === 'mcp' ? 'mcp' : 'external';
}

// 0.8.8 会话类别：代码前缀是权威；仅老数据 code 无前缀时用标题兜底。
function inferKind(rec) {
  if (!rec) return 'unknown';
  if (rec.kind && rec.kind !== 'unknown') return String(rec.kind);
  const code = String(rec.code || '');
  if (/^M-\d{4}$/.test(code)) return 'mission';
  if (/^A-\d{4}$/.test(code)) return 'attack';
  if (/^T-\d{4}$/.test(code)) return 'test';
  const m = String(rec.title || '').match(/^(?:【Done-|Done-)?([MA])-\d{4}\b/);
  if (m) return m[1] === 'M' ? 'mission' : 'attack';
  return 'legacy';
}

function taskFromRecord(rec, agentId) {
  const raw = String((rec && (rec.originalTitle || rec.title)) || '');
  const body = raw.replace(/^(?:【Done-|Done-)?(?:(?:#|M-|A-)\d{4}|T-\d{4})[】\s-]*/, '').trim();
  return String((rec && rec.task) || body || agentId || '');
}

function newBinding(rec, cid, status, source, seq) {
  return {
    seq,
    cid: String(cid || ''),
    code: String((rec && rec.code) || ''),
    title: String((rec && rec.title) || ''),
    task: taskFromRecord(rec, ''),
    status,
    source,
    createdBy: inferCreatedBy(rec),
    boundAt: nowIso(),
    doneAt: status === 'done' ? String((rec && rec.doneAt) || nowIso()) : '',
    titleVerified: false,
    titleRollbackFailed: false,
    titleSyncPending: false,
    titleSyncFailCount: 0,
    titleSyncAbandoned: false,
  };
}

// 0.8.7 台账规范化：bindings 是历史事实源，activeCid 指向 current（active/done）。
// 旧记录（无 bindings）按当前 cid + previousConversationId 迁移，幂等。
function normalizeBindings(data) {
  if (!Array.isArray(data.evictedCids)) data.evictedCids = [];
  if (!Array.isArray(data.bindDoneIntents)) data.bindDoneIntents = [];
  if (!Array.isArray(data.doneTitleIntents)) data.doneTitleIntents = [];
  if (!Array.isArray(data.pendingPageCleanup)) data.pendingPageCleanup = [];
  let seq = Math.max(1, Math.floor(Number(data.bindingSeqNext) || 1));

  for (const [agentId, rec] of Object.entries(data.agents || {})) {
    if (!rec || typeof rec !== 'object') continue;
    if (!Array.isArray(rec.releasedCids)) rec.releasedCids = [];
    if (!Array.isArray(rec.bindings)) rec.bindings = [];
    if (rec.evictDeferred === undefined) rec.evictDeferred = false;
    // 旧 M- 标题 + 纯数字 code：迁移为带 M- 的 code，保证漂移比较一致。
    if (/^\d{4}$/.test(String(rec.code || '')) && /^M-/.test(String(rec.title || ''))) {
      rec.code = 'M-' + rec.code;
    }
    rec.kind = inferKind({ ...rec, kind: '' });
    for (const b of rec.bindings) {
      if (b && /^\d{4}$/.test(String(b.code || '')) && /^M-/.test(String(b.title || rec.title || ''))) {
        b.code = 'M-' + b.code;
      }
    }

    const hasCid = (cid) => !!cid && (
      rec.bindings.some((b) => b && b.cid === cid) ||
      rec.releasedCids.includes(cid) ||
      data.evictedCids.some((e) => e && e.cid === cid)
    );

    if (rec.conversationId && !hasCid(rec.conversationId)) {
      rec.bindings.push(newBinding(rec, rec.conversationId, rec.done ? 'done' : 'active', 'legacy', seq++));
    }
    if (rec.previousConversationId && rec.previousConversationId !== rec.conversationId &&
        !hasCid(rec.previousConversationId)) {
      const prevCid = rec.previousConversationId;
      // 跨 agent 历史 cid：不建 binding，记 releasedCids，避免 assert 永久冲突。
      const owner = Object.entries(data.agents).find(([oid, or]) => oid !== agentId && or && (
        or.conversationId === prevCid ||
        (Array.isArray(or.bindings) && or.bindings.some((b) => b && b.cid === prevCid))
      ));
      if (owner) {
        if (!rec.releasedCids.includes(prevCid)) rec.releasedCids.push(prevCid);
      } else {
        rec.bindings.push(newBinding(rec, prevCid, 'archived', 'legacy', seq++));
      }
    }

    let currentSeq = 0;
    for (const b of rec.bindings) {
      if (!b || typeof b !== 'object') continue;
      if (!b.seq) b.seq = seq++;
      seq = Math.max(seq, Number(b.seq) + 1);
      b.cid = String(b.cid || '');
      b.code = String(b.code || rec.code || '');
      b.title = String(b.title || '');
      b.task = String(b.task || taskFromRecord(rec, agentId));
      b.status = ['active', 'done', 'archived', 'released'].includes(b.status) ? b.status : 'archived';
      b.createdBy = b.createdBy === 'mcp' ? 'mcp' : (b.createdBy === 'external' ? 'external' : inferCreatedBy(rec));
      b.titleVerified = !!b.titleVerified;
      b.titleRollbackFailed = !!b.titleRollbackFailed;
      b.titleSyncPending = !!b.titleSyncPending;
      b.titleSyncFailCount = Math.max(0, Number(b.titleSyncFailCount) || 0);
      b.titleSyncAbandoned = !!b.titleSyncAbandoned;
      if (b.status === 'active' || b.status === 'done') currentSeq = Math.max(currentSeq, Number(b.seq) || 0);
    }

    if (rec.conversationId) {
      const cur = rec.bindings.find((b) => b && b.cid === rec.conversationId);
      if (cur) {
        if (rec.done) {
          cur.status = 'done';
          if (!cur.doneAt) cur.doneAt = String(rec.doneAt || nowIso());
        } else if (cur.status === 'done') {
          // 记录已恢复（bind resume / 新开），current 必须是 active。
          cur.status = 'active';
          cur.doneAt = '';
        }
        rec.activeCid = cur.cid;
        if (!rec.task) rec.task = cur.task || taskFromRecord(rec, agentId);
      }
    } else if (!rec.activeCid) {
      rec.activeCid = '';
    }

    // 每 agent 只保留一条 active/done；其余同 cid 的历史保留，多余的 current 降级 archived。
    const currents = rec.bindings.filter((b) => b && (b.status === 'active' || b.status === 'done'));
    if (currents.length > 1) {
      currents.sort((a, b) => (Number(b.seq) || 0) - (Number(a.seq) || 0));
      const keep = rec.activeCid ? currents.find((b) => b.cid === rec.activeCid) || currents[0] : currents[0];
      for (const b of currents) if (b !== keep) b.status = 'archived';
    }
  }
  data.bindingSeqNext = seq;
  return data;
}

function normalizeData(raw) {
  const data = raw && typeof raw === 'object' ? raw : {};
  if (!data.agents || typeof data.agents !== 'object') data.agents = {};
  const used = new Set();
  for (const rec of Object.values(data.agents)) {
    if (!rec || typeof rec !== 'object') continue;
    if (rec.code) used.add(String(rec.code));
    rec.createdBy = rec.createdBy === 'mcp' ? 'mcp' : 'external';
    if (rec.conversationId === undefined) rec.conversationId = '';
    if (rec.title === undefined) rec.title = '';
    if (rec.defaultTitle === undefined) rec.defaultTitle = rec.title || '';
    if (rec.renamed === undefined) rec.renamed = /^(?:【Done-|Done-)?(?:#|M-|T-|A-)\w+\s/.test(String(rec.title || ''));
    if (rec.previousConversationId === undefined) rec.previousConversationId = '';
    if (rec.preferredTitle === undefined) rec.preferredTitle = '';
    if (rec.reservedCid === undefined) rec.reservedCid = '';
    if (rec.reservedTargetId === undefined) rec.reservedTargetId = '';
    if (rec.reservedAt === undefined) rec.reservedAt = '';
  }
  let next = Number(data.sessionCodeNext);
  if (!Number.isFinite(next) || next < 1) {
    next = 1;
    while (used.has(formatCode(next)) || used.has('M-' + formatCode(next))) next++;
  }
  for (const rec of Object.values(data.agents)) {
    if (!rec || typeof rec !== 'object') continue;
    if (!rec.code) {
      while (used.has(formatCode(next)) || used.has('M-' + formatCode(next))) next++;
      rec.code = formatCode(next);
      used.add(rec.code);
      next++;
    }
  }
  data.sessionCodeNext = next;
  let testNext = Number(data.testCodeNext);
  if (!Number.isFinite(testNext) || testNext < 1) {
    testNext = 1;
    while (used.has('T-' + formatCode(testNext))) testNext++;
  }
  data.testCodeNext = testNext;
  let attackNext = Number(data.attackCodeNext);
  if (!Number.isFinite(attackNext) || attackNext < 1) {
    attackNext = 1;
    while (used.has('A-' + formatCode(attackNext))) attackNext++;
  }
  data.attackCodeNext = attackNext;
  normalizeBindings(data);
  return data;
}

function touchBinding(data, rec, source = 'sync') {
  if (!rec || !rec.conversationId) { if (rec) rec.activeCid = ''; return null; }
  if (!Array.isArray(rec.bindings)) rec.bindings = [];
  let seq = Math.max(1, Math.floor(Number(data.bindingSeqNext) || 1));
  let b = rec.bindings.find((x) => x && x.cid === rec.conversationId);
  if (!b) {
    b = newBinding(rec, rec.conversationId, rec.done ? 'done' : 'active', source, seq++);
    rec.bindings.push(b);
    data.bindingSeqNext = seq;
  }
  b.code = String(rec.code || b.code || '');
  b.title = String(rec.title || b.title || '');
  b.task = String(rec.task || b.task || taskFromRecord(rec, rec.agentId || ''));
  b.createdBy = rec.createdBy === 'mcp' ? 'mcp' : (b.createdBy || 'external');
  if (rec.done) {
    b.status = 'done';
    b.doneAt = String(rec.doneAt || b.doneAt || nowIso());
  } else {
    if (b.status === 'done' || b.status === 'archived') { b.status = 'active'; b.doneAt = ''; }
    if (!b.status) b.status = 'active';
  }
  rec.activeCid = b.cid;
  for (const x of rec.bindings) {
    if (x && x !== b && (x.status === 'active' || x.status === 'done')) x.status = 'archived';
  }
  return b;
}

function cleanupReservations(data) {
  const now = Date.now();
  for (const rec of Object.values(data.agents)) {
    if (!rec || !rec.reservedAt) continue;
    const at = Date.parse(rec.reservedAt);
    if (!Number.isFinite(at) || now - at > RESERVE_TTL_MS) {
      rec.reservedCid = '';
      rec.reservedTargetId = '';
      rec.reservedAt = '';
    }
  }
}

function readDataUnsafe() {
  try {
    return normalizeData(JSON.parse(fs.readFileSync(DATA_FILE, 'utf8').replace(/^\uFEFF/, '')));
  } catch {
    return normalizeData({ agents: {} });
  }
}

function writeDataUnsafe(data) {
  fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true });
  const normalized = normalizeData(data);
  assertInvariants(normalized);
  const tmp = DATA_FILE + '.' + PROC.pid + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(normalized, null, 2) + '\n', 'utf8');
  let last;
  for (let i = 0; i < 3; i++) {
    try { fs.renameSync(tmp, DATA_FILE); return; } catch (e) { last = e; sleepSync(30); }
  }
  try { fs.unlinkSync(tmp); } catch { /* ignore */ }
  throw last || new Error('agents.json 写入失败');
}

export function assertInvariants(data) {
  const owners = new Map();
  const claim = (value, id, label) => {
    if (!value) return;
    const key = label + ':' + value;
    if (owners.has(key) && owners.get(key) !== id) {
      throw new Error('agents.json 不变量冲突：' + label + ' ' + value + ' 同时属于 ' + owners.get(key) + ' 和 ' + id);
    }
    owners.set(key, id);
  };
  for (const [id, rec] of Object.entries(data.agents || {})) {
    if (!rec) continue;
    claim(rec.conversationId, id, 'cid');
    claim(rec.reservedCid, id, 'cid');
    claim(rec.targetId, id, 'targetId');
    claim(rec.reservedTargetId, id, 'targetId');
    if (rec.conversationId && rec.reservedCid && rec.conversationId !== rec.reservedCid) {
      throw new Error('agents.json 不变量冲突：' + id + ' 的 cid 与 reservedCid 不一致');
    }
    if (rec.targetId && rec.reservedTargetId && rec.targetId !== rec.reservedTargetId) {
      throw new Error('agents.json 不变量冲突：' + id + ' 的 targetId 与 reservedTargetId 不一致');
    }
    const currents = (rec.bindings || []).filter((b) => b && (b.status === 'active' || b.status === 'done'));
    if (currents.length > 1) {
      throw new Error('agents.json 不变量冲突：' + id + ' 存在多条 current binding');
    }
    for (const b of rec.bindings || []) {
      if (b && b.cid) claim(b.cid, id, 'binding-cid');
    }
  }
}

function sleepSync(ms) {
  if (!ms) return;
  try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); } catch { /* ignore */ }
}

function lockLog(event) {
  try {
    appendJsonLog(path.join(ROOT, 'output', 'scheduler.log'), event, { rootDir: path.join(ROOT, 'output') });
  } catch { /* ignore */ }
}

function acquireLock() {
  if (NO_LOCK) {
    if (LOCK_DELAY) sleepSync(LOCK_DELAY);
    return () => {};
  }
  return acquireFileLock({
    lockPath: DATA_FILE + '.lock',
    label: 'agents.json',
    timeoutMs: LOCK_TIMEOUT_MS,
    retryMs: 20,
    staleMs: 10000,
    corruptStaleMs: 10000,
    deadPidTakeover: true,
    samePidTakeover: true,
    log: lockLog,
    timeoutMessage: 'agents.json 锁超时：另一个进程正在写会话记录',
  });
}

function mutateData(fn) {
  const release = acquireLock();
  try {
    const data = readDataUnsafe();
    cleanupReservations(data);
    const result = fn(data);
    assertInvariants(data);
    writeDataUnsafe(data);
    return result;
  } finally {
    release();
  }
}

function readData() { return readDataUnsafe(); }

export function listAgents() { return readData().agents; }
export function listAgentRecords() { return readData().agents; }

export function allocateSessionCode() {
  return mutateData((data) => takeCode(data));
}

export function syncAgentSession(agentId, patch = {}, options = {}) {
  return mutateData((data) => {
    const rec = data.agents[agentId];
    if (!rec) return null;
    if (options.expectedCid && rec.conversationId && options.expectedCid !== rec.conversationId) {
      return { conflict: true, current: rec.conversationId };
    }
    if (patch.url) {
      const cid = conversationIdFromUrl(patch.url);
      if (cid && rec.conversationId && cid !== rec.conversationId) {
        return { conflict: true, current: rec.conversationId };
      }
      if (cid) rec.conversationId = cid;
    }
    if (patch.conversationId !== undefined) {
      const cid = String(patch.conversationId || '');
      if (cid && rec.conversationId && cid !== rec.conversationId) {
        return { conflict: true, current: rec.conversationId };
      }
      rec.conversationId = cid;
    }
    if (patch.targetId) rec.targetId = String(patch.targetId);
    if (patch.ws) rec.ws = String(patch.ws);
    if (patch.title !== undefined && String(patch.title).trim()) rec.title = String(patch.title);
    if (patch.defaultTitle !== undefined) rec.defaultTitle = String(patch.defaultTitle);
    if (patch.createdBy) rec.createdBy = patch.createdBy === 'mcp' ? 'mcp' : 'external';
    if (patch.renamed !== undefined) rec.renamed = !!patch.renamed;
    if (patch.previousConversationId !== undefined) rec.previousConversationId = String(patch.previousConversationId);
    if (patch.preferredTitle !== undefined) rec.preferredTitle = String(patch.preferredTitle);
    if (patch.lastUsedAt !== undefined) rec.lastUsedAt = String(patch.lastUsedAt);
    if (patch.version !== undefined) rec.version = String(patch.version);
    if (patch.batch !== undefined) rec.batch = String(patch.batch);
    if (patch.contextAt !== undefined) rec.contextAt = String(patch.contextAt);
    if (patch.originalTitle !== undefined) rec.originalTitle = String(patch.originalTitle);
    if (patch.titleRepair !== undefined) rec.titleRepair = (patch.titleRepair && typeof patch.titleRepair === 'object') ? patch.titleRepair : null;
    if (patch.done !== undefined) rec.done = !!patch.done;
    if (patch.doneAt !== undefined) rec.doneAt = String(patch.doneAt);
    if (patch.doneNote !== undefined) rec.doneNote = String(patch.doneNote || '');
    if (patch.doneTargetId !== undefined) rec.doneTargetId = String(patch.doneTargetId);
    if (patch.windowId !== undefined) rec.windowId = Number(patch.windowId) || 0;
    if (patch.task !== undefined) rec.task = String(patch.task || '');
    rec.kind = inferKind({ ...rec, kind: '' });
    rec.updatedAt = nowIso();
    touchBinding(data, rec, patch.source || 'sync');
    return rec;
  });
}

export function reserveWrite(agentId, { cid = '', targetId = '' } = {}) {
  return mutateData((data) => {
    const rec = data.agents[agentId];
    if (!rec) return { ok: false, error: 'no-agent' };
    if (rec.reservedAt && (rec.reservedCid || rec.reservedTargetId)) {
      const at = Date.parse(rec.reservedAt);
      // 0.11.4 修复：同 agent 残留写预约（例如 MCP 重启时 worker 被中断未 releaseWrite）只保护 30s；超过即视为陈旧并允许接管，避免 self-held 让任务反复重排空转 5 分钟。
      const selfStaleMs = 30000;
      if (Number.isFinite(at) && Date.now() - at < selfStaleMs) {
        return { ok: false, error: 'self-held', cid: rec.reservedCid || '', targetId: rec.reservedTargetId || '' };
      }
    }
    for (const [id, other] of Object.entries(data.agents)) {
      if (id === agentId || !other) continue;
      if (cid && (other.conversationId === cid || other.reservedCid === cid)) {
        return { ok: false, error: 'cid-held', owner: id, cid };
      }
      if (targetId && (other.targetId === targetId || other.reservedTargetId === targetId)) {
        return { ok: false, error: 'target-held', owner: id, targetId };
      }
    }
    rec.reservedCid = cid;
    rec.reservedTargetId = targetId;
    rec.reservedAt = nowIso();
    return { ok: true };
  });
}

export function releaseWrite(agentId) {
  return mutateData((data) => {
    const rec = data.agents[agentId];
    if (!rec) return false;
    rec.reservedCid = '';
    rec.reservedTargetId = '';
    rec.reservedAt = '';
    rec.updatedAt = nowIso();
    return true;
  });
}

export function switchAgentToNewChat(agentId, { expectedPreviousCid = '', url = '', title = '', targetId = '', preferredTitle = '', previousStatus = 'archived' } = {}) {
  return mutateData((data) => {
    const rec = data.agents[agentId];
    if (!rec) return null;
    if (expectedPreviousCid && rec.conversationId && rec.conversationId !== expectedPreviousCid) {
      return { conflict: true, current: rec.conversationId };
    }
    const old = rec.conversationId || expectedPreviousCid || '';
    if (old) rec.previousConversationId = old;
    const newCid = conversationIdFromUrl(url) || '';
    if (old && old !== newCid) {
      const oldB = (rec.bindings || []).find((b) => b && b.cid === old);
      if (oldB && (oldB.status === 'active' || oldB.status === 'done')) {
        oldB.status = previousStatus === 'done' ? 'done' : 'archived';
        if (oldB.status === 'done' && !oldB.doneAt) oldB.doneAt = nowIso();
      }
    }
    rec.conversationId = newCid;
    rec.title = String(title || '');
    rec.defaultTitle = String(title || '');
    rec.renamed = false;
    rec.preferredTitle = String(preferredTitle || '');
    rec.createdBy = 'mcp';
    rec.done = false;
    rec.doneAt = '';
    rec.activeCid = newCid;
    if (targetId) rec.targetId = targetId;
    rec.reservedCid = '';
    rec.reservedTargetId = '';
    rec.reservedAt = '';
    rec.updatedAt = nowIso();
    if (newCid) touchBinding(data, rec, 'new_chat');
    return { ok: true, rec };
  });
}

export function resetAgentForNewChat(agentId, previousUrl = '') {
  return mutateData((data) => {
    const rec = data.agents[agentId];
    if (!rec) return null;
    const prev = rec.conversationId || conversationIdFromUrl(previousUrl);
    if (prev) {
      rec.previousConversationId = prev;
      const prevB = (rec.bindings || []).find((b) => b && b.cid === prev);
      if (prevB && prevB.status === 'active') prevB.status = 'archived';
    }
    rec.conversationId = '';
    rec.activeCid = '';
    rec.title = '';
    rec.defaultTitle = '';
    rec.renamed = false;
    rec.createdBy = 'mcp';
    rec.done = false;
    rec.doneAt = '';
    rec.reservedCid = '';
    rec.reservedTargetId = '';
    rec.reservedAt = '';
    rec.updatedAt = nowIso();
    return rec;
  });
}

// 0.8.10 两阶段会话分配：begin 只写 pending，不动旧 cid/target/version/code。
export function beginAgentSessionAllocation(agentId, { reason = 'no-session', version = '', batch = '', restoreCid = '', restoreCode = '' } = {}) {
  return mutateData((data) => {
    let rec = data.agents[agentId];
    if (!rec) {
      const now = nowIso();
      rec = {
        code: allocateCodeForAgent(data, agentId),
        createdAt: now,
        conversationId: '',
        title: '',
        defaultTitle: '',
        renamed: false,
        previousConversationId: '',
        createdBy: 'mcp',
        bindings: [],
      };
      data.agents[agentId] = rec;
    }
    const nowMs = Date.now();
    const reservedAt = Date.parse(rec.reservedAt || '') || 0;
    if (reservedAt && nowMs - reservedAt < 120000) return { wait: true, kind: 'reserve' };
    if (rec.pendingAllocation) {
      const started = Date.parse(rec.pendingAllocation.startedAt || '') || 0;
      if (started && nowMs - started <= 120000) return { wait: true, kind: 'pending' };
      rec.pendingAllocation = null;
    }
    const txnId = 'txn-' + nowMs.toString(36) + '-' + Math.random().toString(36).slice(2, 8);
    rec.pendingAllocation = {
      txnId,
      reason: String(reason || 'no-session'),
      startedAt: new Date(nowMs).toISOString(),
      oldCid: String(rec.conversationId || ''),
      oldTargetId: String(rec.targetId || ''),
      oldCode: String(rec.code || ''),
      oldVersion: String(rec.version || ''),
      oldBatch: String(rec.batch || ''),
      fromVersion: String(rec.version || ''),
      toVersion: String(version || ''),
      toBatch: String(batch || ''),
      newCode: allocateCodeForAgent(data, agentId),
      restoreCid: String(restoreCid || ''),
      restoreCode: String(restoreCode || ''),
      reservedCid: String(rec.reservedCid || ''),
      reservedTargetId: String(rec.reservedTargetId || ''),
      reservedAt: String(rec.reservedAt || ''),
    };
    rec.updatedAt = nowIso();
    return { ...rec.pendingAllocation };
  });
}

export function commitAgentSessionAllocation(agentId, txnId, page = {}) {
  return mutateData((data) => {
    const rec = data.agents[agentId];
    if (!rec) throw new Error('no-agent');
    const txn = rec.pendingAllocation;
    if (!txn || txn.txnId !== txnId) throw new Error('allocation-stale');
    const now = nowIso();
    if (txn.oldCid) {
      const snapshot = {
        code: txn.oldCode,
        title: String(rec.title || ''),
        defaultTitle: String(rec.defaultTitle || ''),
        done: !!rec.done,
        doneAt: String(rec.doneAt || ''),
        doneTargetId: String(rec.doneTargetId || ''),
        version: txn.oldVersion,
        batch: txn.oldBatch,
        task: String(rec.task || ''),
        originalTitle: String(rec.originalTitle || ''),
        createdBy: inferCreatedBy(rec),
        lastUsedAt: String(rec.lastUsedAt || ''),
      };
      const oldB = (rec.bindings || []).find((b) => b && b.cid === txn.oldCid);
      if (oldB) Object.assign(oldB, snapshot, { status: rec.done ? 'done' : 'archived', restoreFailed: !!oldB.restoreFailed });
      else rec.bindings.push({ seq: 1 + Math.max(0, ...rec.bindings.map((b) => Number(b && b.seq) || 0)), cid: txn.oldCid, ...snapshot, status: rec.done ? 'done' : 'archived', restoreFailed: false });
    }
    const newCid = String(txn.restoreCid || conversationIdFromUrl(page.url) || '');
    rec.code = String(txn.restoreCode || txn.newCode);
    rec.conversationId = newCid;
    rec.targetId = String(page.id || '');
    rec.ws = String(page.ws || '');
    rec.version = String(txn.toVersion || '');
    rec.batch = String(txn.toBatch || '');
    rec.title = '';
    rec.defaultTitle = '';
    rec.renamed = false;
    rec.done = false;
    rec.doneAt = '';
    rec.doneTargetId = '';
    rec.createdBy = 'mcp';
    rec.previousConversationId = txn.oldCid;
    if (page.windowId !== undefined) rec.windowId = Number(page.windowId) || 0;
    if (txn.restoreCid) {
      const b = (rec.bindings || []).find((x) => x && x.cid === txn.restoreCid);
      if (b) { b.status = 'active'; b.lastUsedAt = now; }
    }
    rec.pendingAllocation = null;
    if (rec.reservedAt === txn.reservedAt) {
      rec.reservedCid = '';
      rec.reservedTargetId = '';
      rec.reservedAt = '';
    }
    rec.updatedAt = now;
    return rec;
  });
}

export function abortAgentSessionAllocation(agentId, txnId) {
  return mutateData((data) => {
    const rec = data.agents[agentId];
    if (!rec || !rec.pendingAllocation || rec.pendingAllocation.txnId !== txnId) return false;
    rec.reservedCid = rec.pendingAllocation.reservedCid || '';
    rec.reservedTargetId = rec.pendingAllocation.reservedTargetId || '';
    rec.reservedAt = rec.pendingAllocation.reservedAt || '';
    rec.pendingAllocation = null;
    rec.updatedAt = nowIso();
    return true;
  });
}

export function markBindingRestoreFailed(agentId, cid) {
  return mutateData((data) => {
    const rec = data.agents[agentId];
    if (!rec) return false;
    const b = (rec.bindings || []).find((x) => x && x.cid === cid);
    if (!b) return false;
    b.restoreFailed = true;
    rec.updatedAt = nowIso();
    return true;
  });
}

export function dropPendingAllocations() {
  return mutateData((data) => {
    const dropped = [];
    for (const [agentId, rec] of Object.entries(data.agents || {})) {
      if (rec && rec.pendingAllocation) {
        dropped.push({ agentId, txnId: rec.pendingAllocation.txnId, reason: rec.pendingAllocation.reason });
        rec.pendingAllocation = null;
      }
    }
    return dropped;
  });
}


function isCrashPage(page) {
  const url = String(page.url || '');
  const title = String(page.title || '');
  return /chrome:\/\/crash|chrome:\/\/kill/i.test(url) || /Aw,?\s*Snap|崩溃/i.test(title);
}

// 0.11.2（评审 P1-3）：恢复时只复用插件可回收的已登记页；排除外部用户页/never/anchor/他 agent 占用页。
// 优先同 agent，其次无主（agentId 为空）的插件页；没有命中返回 null 由调用方新建。
export function pickRegisteredRecoveryTarget({ tabs = {}, live = [], targetCid = '', agentId = '' } = {}) {
  const cid = String(targetCid || '');
  if (!cid) return null;
  const regs = tabs || {};
  const alive = new Map((Array.isArray(live) ? live : []).filter((t) => t && t.type === 'page' && t.id).map((t) => [String(t.id), t]));
  const candidates = [];
  for (const [rid, meta] of Object.entries(regs)) {
    if (!meta || String(meta.cid || '') !== cid) continue;
    if (meta.reclaimPolicy === 'never' || meta.purpose === 'anchor') continue;
    if (meta.createdBy === 'external' || meta.source === 'external' || meta.source === 'unmanaged') continue;
    if (meta.createdBy !== undefined && meta.createdBy !== 'plugin') continue;
    const hit = alive.get(String(rid));
    if (!hit || isCrashPage(hit) || !/chatglm\.cn/i.test(hit.url || '')) continue;
    if (conversationIdFromUrl(hit.url) !== cid) continue;
    candidates.push({ meta, hit });
  }
  if (!candidates.length) return null;
  const own = candidates.find((x) => String(x.meta.agentId || '') === String(agentId || ''));
  const free = candidates.find((x) => !String(x.meta.agentId || ''));
  const picked = own || free;
  return picked ? picked.hit : null;
}

async function findReusableBlankPage(agentId) {
  try {
    const targets = await listTargets();
    const tabs = tabsHealth().tabs || {};
    const recs = readData().agents || {};
    const busy = new Set(Object.values(recs).map((r) => r && r.targetId).filter(Boolean));
    const candidates = targets.filter((t) => t.type === 'page' && /chatglm\.cn/i.test(t.url || '') && isBlankPage(t) && !busy.has(t.id));
    for (const t of candidates) {
      const meta = tabs[t.id];
      if (!meta) continue; // 未登记页不导航
      if (meta.agentId && meta.agentId !== agentId) continue;
      const probe = await waitPageProbe(t.webSocketDebuggerUrl, { timeoutSec: 6 });
      if (probe.ok && probe.userCount === 0) {
        // 直接读取所有输入框 value（不依赖焦点）；有草稿或读不到都不复用。
        try {
          const raw = await evaluate(t.webSocketDebuggerUrl, `JSON.stringify({
            text: String((document.querySelector('textarea.el-textarea__inner') || {}).value || '').trim().slice(0, 80)
          })`, 5);
          const d = JSON.parse(raw);
          if (String(d.text || '').trim()) continue;
        } catch { continue; }
        return t;
      }
    }
  } catch { /* CDP 未就绪 */ }
  return null;
}

// A21：会话已删除判定——仅当“导航落定后连续 3 次复核均同源空白、非登录/中间态（ready!=='loading'）”才判删除。
// 任一采样落到会话页(hasCid)/登录页(loginVisible)/非 loading 中 → 不判删除（走瞬时/鉴权失败出口，防假失败）。
export function isConfirmedConversationDeleted(samples) {
  const arr = Array.isArray(samples) ? samples : [];
  if (arr.length < 3) return false;
  return arr.every((s) => s && s.sameHost === true && s.hasCid !== true && s.loginVisible !== true && s.ready !== 'loading');
}

export async function ensureAgentPage(agentId, options = {}) {
  const create = options.create !== false;
  const forceNew = !!options.forceNew;
  const data = readData();
  const rec = data.agents[agentId];

  if (!forceNew && rec && rec.targetId) {
    try {
      const list = await listTargets();
      const hit = list.find((t) => t.id === rec.targetId && t.type === 'page');
      if (hit && isCrashPage(hit)) {
        throw new Error(`页面崩溃：agent ${agentId} 的标签页不可用；请告知用户/维护者关闭崩溃标签页后重试`);
      }
      const hitCid = conversationIdFromUrl(hit && hit.url);
      const sameConversation = rec.conversationId ? hitCid === rec.conversationId : isBlankPage(hit);
      if (hit && /chatglm\.cn/i.test(hit.url || '') && sameConversation) {
        if (options.readOnly) {
          return { ...hit, agentId, createdBy: rec.createdBy, code: rec.code };
        }
        try { touchTab(hit.id); } catch { /* ignore */ }
        const updated = mutateData((d) => {
          const r = d.agents[agentId];
          if (!r) return null;
          r.targetId = hit.id;
          r.ws = hit.webSocketDebuggerUrl;
          r.updatedAt = nowIso();
          return r;
        });
        if (updated) {
          try { clearIdleReclaim(agentId); } catch { /* ignore */ }
          return { ...hit, agentId, createdBy: rec.createdBy, code: rec.code };
        }
      }
      if (!create && hit && /chatglm\.cn/i.test(hit.url || '')) {
        return { ...hit, agentId, createdBy: rec.createdBy, code: rec.code, drift: true };
      }
    } catch (e) {
      if (String(e && e.message ? e.message : e).includes('页面崩溃')) throw e;
      /* CDP 未就绪，继续恢复/新建 */
    }
  }

  if (!create) return null;

  if (!forceNew && rec && rec.conversationId) {
    const targetCid = rec.conversationId;
    const oldTargetId = rec.targetId || '';
    let page = null;
    // 0.11.2：优先复用“已登记且存活、cid 相同”的页面，避免旧指针失效时反复新建同会话副本。
    // 评审 P1-3：只复用插件可回收页（排除外部用户页/never/anchor/他 agent 占用页）。
    try {
      const live = await listTargets();
      const hit = pickRegisteredRecoveryTarget({ tabs: tabsHealth().tabs || {}, live, targetCid, agentId });
      if (hit) page = hit;
    } catch { /* ignore */ }
    try {
      const reusable = page ? null : await findReusableBlankPage(agentId);
      if (reusable) {
        try {
          await evaluate(reusable.webSocketDebuggerUrl, 'location.href = ' + JSON.stringify(CHAT_BASE + targetCid) + '; "nav"', 20);
          registerTab(reusable.id, { agentId, purpose: 'recover', url: CHAT_BASE + targetCid, cid: targetCid });
          page = { ...reusable, url: CHAT_BASE + targetCid };
        } catch {
          // 0.11.2：活页保留登记（不注销不关页），后续由回收/上半部分复用流程处理。
          try { markTabIdle(reusable.id); } catch { /* ignore */ }
          page = null;
        }
      }
      if (!page) page = await createManagedChatPage({ url: CHAT_BASE + targetCid, agentId, purpose: 'recover' });
      for (let i = 0; i < 18; i++) {
        const latest = (await listTargets()).find((t) => t.id === page.id);
        if (latest && conversationIdFromUrl(latest.url) === targetCid) break;
        await new Promise((r) => setTimeout(r, 500));
      }
      const latest = (await listTargets()).find((t) => t.id === page.id);
      if (!latest || !/chatglm\.cn/i.test(latest.url || '') || conversationIdFromUrl(latest.url) !== targetCid) {
        // 记录 cid 打开后回落空白/首页：不凭单次 URL 快照判删除——有界复核（导航落定后再 3 次×700ms），
        // 仍为空白且非登录/跳转中间态才判“原会话已删除”；登录页/中间态归既有瞬时/鉴权失败出口。
        let deletedConfirmed = false;
        if (latest && /chatglm\.cn/i.test(latest.url || '') && !conversationIdFromUrl(latest.url)) {
          const samples = [];
          let notDeleted = false;
          for (let k = 0; k < 3; k++) {
            await new Promise((r) => setTimeout(r, 700));
            const lst = await listTargets();
            const cur = lst.find((t) => t.id === page.id);
            const u = String((cur && cur.url) || '');
            if (!/chatglm\.cn/i.test(u) || /passport|signin|\/login/i.test(u)) { notDeleted = true; break; }
            const hasCid = !!conversationIdFromUrl(u);
            if (hasCid) { notDeleted = true; break; }
            let loginVisible = false;
            let ready = 'complete';
            try {
              const probeWs = (cur && cur.webSocketDebuggerUrl) || latest.webSocketDebuggerUrl;
              const raw = await evaluate(probeWs, `JSON.stringify((() => { const loginVisible = [...document.querySelectorAll('.el-dialog, .el-overlay, [role="dialog"]')].some(el => (el.offsetWidth || el.offsetHeight) && /登录|注册|login|sign in/i.test((el.innerText || '').slice(0, 200))); return { loginVisible, ready: document.readyState }; })())`, 5);
              const st = JSON.parse(raw || '{}');
              loginVisible = st.loginVisible === true;
              ready = String(st.ready || 'complete');
            } catch { /* 探测失败按未知继续复核 */ }
            if (loginVisible) { notDeleted = true; break; }
            samples.push({ sameHost: true, hasCid: false, loginVisible: false, ready });
          }
          deletedConfirmed = !notDeleted && isConfirmedConversationDeleted(samples);
        }
        try { await closeManagedTab(page.id); } catch { /* ignore */ }
        if (deletedConfirmed) {
          const gone = new Error('原会话已被删除或不存在（打开后回落到首页/空白页，复核 3 次仍空白）：' + String(targetCid || '').slice(0, 16));
          gone.code = 'conversation-deleted';
          throw gone;
        }
        throw new Error('恢复会话失败：新页未落到记录会话，已拒绝写入');
      }
      const ready = await waitPageProbe(latest.webSocketDebuggerUrl, { timeoutSec: 15 });
      if (!ready.ok) {
        try { await closeManagedTab(page.id); } catch { /* ignore */ }
        throw new Error('恢复页未就绪（' + ready.reason + '），已关闭，请重试');
      }
      const result = mutateData((d) => {
        const r = d.agents[agentId];
        if (!r) return { conflict: true, reason: 'no-agent' };
        if (r.conversationId && r.conversationId !== targetCid) {
          return { conflict: true, reason: 'cid-changed', current: r.conversationId };
        }
        const owner = Object.entries(d.agents).find(([id, x]) => id !== agentId && x && x.targetId === page.id);
        if (owner) return { conflict: true, reason: 'target-held', owner: owner[0] };
        r.targetId = page.id;
        r.ws = page.webSocketDebuggerUrl;
        r.windowId = Number(page.windowId || (tabsHealth().tabs[page.id] || {}).windowId || 0);
        r.updatedAt = nowIso();
        return { ok: true };
      });
      if (!result || result.conflict) {
        try { await closeManagedTab(page.id); } catch { /* ignore */ }
        throw new Error('恢复会话冲突：记录已被并发修改，已拒绝写入（' + JSON.stringify(result) + '）');
      }
      // 0.11.2（评审 P3）：复用命中无主页/自有页后回写登记归属，确保同一页不会被两个 agent 共用。
      try {
        registerTab(page.id, {
          agentId, purpose: 'recover', source: 'recover', reclaimPolicy: 'always', createdBy: 'plugin',
          url: CHAT_BASE + targetCid, cid: targetCid, windowId: Number(page.windowId || (tabsHealth().tabs[page.id] || {}).windowId || 0) || 0,
        });
      } catch { /* 已登记页更新失败不阻断；回收保护仍按 cid/agent 判定 */ }
      if (oldTargetId && oldTargetId !== page.id) {
        try {
          const old = (await listTargets()).find((t) => t.id === oldTargetId);
          const oldCid = conversationIdFromUrl(old && old.url);
          let safeToClose = old && (isBlankPage(old) || (oldCid && oldCid === targetCid));
          if (safeToClose) {
            // 旧页可能是用户点了“新对话”的空白页并写了草稿；有草稿一律保留登记，不关也不注销。
            let draft = false;
            try {
              const raw = await evaluate(old.webSocketDebuggerUrl, `JSON.stringify({
                text: String((document.querySelector('textarea.el-textarea__inner') || {}).value || '').trim().slice(0, 80)
              })`, 5);
              draft = !!String(JSON.parse(raw).text || '').trim();
            } catch {
              // 0.11.2（评审 P2-1）：读草稿失败时保守处理——空白页可能正被用户写“新对话”，视为有草稿保留；
              // 同 cid 的插件旧页读失败按不可用旧页关闭（避免孤儿/重复页占满上限）。
              draft = isBlankPage(old);
            }
            if (draft) safeToClose = false;
          }
          if (safeToClose) {
            const closedOld = await closeManagedTab(oldTargetId).catch(() => false);
            if (!closedOld && old) { try { markTabIdle(oldTargetId); } catch { /* ignore */ } }
          } else if (old) {
            // 0.11.2：绝不 unregister 活页；保留登记继续计入上限，后续回收可重试。
            try { markTabIdle(oldTargetId); } catch { /* ignore */ }
          }
        } catch { /* ignore */ }
      }
      if (rec.done) {
        try {
          mutateData((d) => {
            const r = d.agents[agentId];
            if (!r) return;
            r.done = false;
            r.doneAt = '';
            r.doneTargetId = '';
            r.updatedAt = nowIso();
          });
        } catch { /* ignore */ }
      }
      try { clearIdleReclaim(agentId); } catch { /* ignore */ }
      return { ...latest, agentId, createdBy: rec.createdBy, code: rec.code, recovered: true, driftedTargetId: oldTargetId };
    } catch (e) {
      if (page) { try { await closeManagedTab(page.id); } catch { /* ignore */ } }
      throw e;
    }
  }

  if (!forceNew) {
    try {
      const pick = await findReusableBlankPage(agentId);
      if (pick) {
        const result = mutateData((d) => {
          const r = d.agents[agentId];
          const owner = Object.entries(d.agents).find(([id, x]) => id !== agentId && x && x.targetId === pick.id);
          if (owner) return { conflict: true, owner: owner[0] };
          const now = nowIso();
          const next = r || {
            code: allocateCodeForAgent(d, agentId),
            createdAt: now,
            title: '',
            defaultTitle: '',
            renamed: false,
            previousConversationId: '',
          };
          next.targetId = pick.id;
          next.ws = pick.webSocketDebuggerUrl;
          next.conversationId = conversationIdFromUrl(pick.url);
          next.createdBy = 'mcp';
          next.kind = inferKind(next);
          next.windowId = Number((tabsHealth().tabs[pick.id] || {}).windowId || next.windowId || 0);
          next.reservedCid = '';
          next.reservedTargetId = '';
          next.reservedAt = '';
          next.updatedAt = now;
          d.agents[agentId] = next;
          return { ok: true, code: next.code };
        });
        if (result && result.ok) {
          try {
            registerTab(pick.id, {
              agentId,
              purpose: 'new',
              url: pick.url || '',
              cid: conversationIdFromUrl(pick.url || ''),
            });
          } catch { /* 登记失败不阻断认领；status 会告警 */ }
          try { clearIdleReclaim(agentId); } catch { /* ignore */ }
          return { ...pick, agentId, createdBy: 'mcp', code: result.code };
        }
      }
    } catch { /* CDP not ready */ }
  }

  if (!create) return null;

  const page = await createManagedChatPage({ agentId, purpose: 'new' });
  const firstTarget = (await listTargets()).find((t) => t.id === page.id);
  if (!firstTarget || isCrashPage(firstTarget)) {
    try { await closeManagedTab(page.id); } catch { /* ignore */ }
    throw new Error(`页面崩溃：agent ${agentId} 的新标签页不可用，请重试或手动检查 Chrome`);
  }
  const first = await waitPageProbe(firstTarget.webSocketDebuggerUrl, { timeoutSec: 15 });
  if (!first.ok) {
    try { await closeManagedTab(page.id); } catch { /* ignore */ }
    if (first.loginRequired) throw new Error('会话未登录，请告知用户本人在 Chrome 中登录 chatglm.cn 后重试');
    throw new Error('新标签页未就绪（' + first.reason + '），已关闭，请重试');
  }
  const latest = (await listTargets()).find((t) => t.id === page.id);
  if (!latest || isCrashPage(latest)) {
    try { await closeManagedTab(page.id); } catch { /* ignore */ }
    throw new Error(`页面崩溃：agent ${agentId} 的新标签页不可用，请重试或手动检查 Chrome`);
  }
  const ready = latest.webSocketDebuggerUrl === firstTarget.webSocketDebuggerUrl
    ? first
    : await waitPageProbe(latest.webSocketDebuggerUrl, { timeoutSec: 10 });
  if (!ready.ok) {
    try { await closeManagedTab(page.id); } catch { /* ignore */ }
    if (ready.loginRequired) throw new Error('会话未登录，请告知用户本人在 Chrome 中登录 chatglm.cn 后重试');
    throw new Error('新标签页未就绪（' + ready.reason + '），已关闭，请重试');
  }
  if (!isBlankUrl(latest.url) || ready.userCount !== 0) {
    try { await closeManagedTab(page.id); } catch { /* ignore */ }
    throw new Error('新标签页不是空白会话（url=' + latest.url + ' users=' + ready.userCount + '），已拒绝认领');
  }
  const result = mutateData((d) => {
    const owner = Object.entries(d.agents).find(([id, x]) => id !== agentId && x && x.targetId === page.id);
    if (owner) return { conflict: true, owner: owner[0] };
    const now = nowIso();
    const r = d.agents[agentId] || {
      code: allocateCodeForAgent(d, agentId),
      createdAt: now,
      title: '',
      defaultTitle: '',
      renamed: false,
      previousConversationId: '',
    };
    r.targetId = page.id;
    r.ws = page.webSocketDebuggerUrl;
    r.conversationId = conversationIdFromUrl(latest.url);
    r.createdBy = 'mcp';
    r.kind = inferKind(r);
    r.windowId = Number(page.windowId || 0) || r.windowId || 0;
    r.reservedCid = '';
    r.reservedTargetId = '';
    r.reservedAt = '';
    r.updatedAt = now;
    d.agents[agentId] = r;
    return { ok: true, code: r.code };
  });
  if (!result || result.conflict) {
    try { await closeManagedTab(page.id); } catch { /* ignore */ }
    throw new Error('新页认领冲突：' + JSON.stringify(result));
  }
  return { ...latest, agentId, createdBy: 'mcp', code: result.code };
}

const TEST_AGENT_RE = /^(mcp-test-|iso-|session-test-|bind-test-?|reuse-test-?|no-page-|plugin-self-review-|lock-test-|reg-|full-test-|stdio)/;
const ATTACK_AGENT_RE = /^(?:attack-|atk-|glm-attack-)/;

function allocateCodeForAgent(data, agentId) {
  if (TEST_AGENT_RE.test(String(agentId))) return takeTestCode(data);
  if (ATTACK_AGENT_RE.test(String(agentId))) return takeAttackCode(data);
  return takeMissionCode(data);
}

export function seedTestAgent(agentId, patch = {}) {
  if (!TEST_AGENT_RE.test(String(agentId))) {
    throw new Error('seedTestAgent 拒绝非测试 agent：' + agentId);
  }
  // 测试会话统一 T-xxxx，禁止占用正式 #xxxx 编号。
  if (patch.code && !/^T-\d{4}$/.test(String(patch.code))) {
    patch = { ...patch, code: 'T-' + formatCode(patch.code) };
  }
  return mutateData((data) => {
    const now = nowIso();
    const rec = data.agents[agentId] || {
      code: takeTestCode(data),
      createdAt: now,
      conversationId: '',
      title: '',
      defaultTitle: '',
      renamed: false,
      previousConversationId: '',
      createdBy: 'mcp',
    };
    Object.assign(rec, patch, { updatedAt: now });
    data.agents[agentId] = rec;
    return rec;
  });
}

export async function removeAgent(agentId, options = {}) {
  if (!options.allowAny && !TEST_AGENT_RE.test(String(agentId))) {
    throw new Error('removeAgent 拒绝删除非测试 agent：' + agentId);
  }
  const data = readData();
  const rec = data.agents[agentId];
  if (rec && rec.targetId) {
    try { await closeManagedTab(rec.targetId); } catch { /* ignore */ }
  }
  return mutateData((d) => {
    delete d.agents[agentId];
    return true;
  });
}

// 0.8.6：执行层探测。失败返回 ok:false，调用方必须跳过（视为在用）。
export async function probeTabState(wsUrl) {
  try {
    const raw = await evaluate(wsUrl, `(() => {
      const answers = [...document.querySelectorAll('.assistant-message-item')];
      const users = [...document.querySelectorAll('.user-message-item')];
      const lastAns = answers[answers.length - 1];
      const lastUser = users[users.length - 1];
      const btn = document.querySelector('button.send-button');
      const pending = !!lastUser && (!lastAns || (lastUser.compareDocumentPosition(lastAns) & Node.DOCUMENT_POSITION_PRECEDING));
      return JSON.stringify({
        visible: document.visibilityState === 'visible',
        focus: document.hasFocus(),
        generating: !!(btn && btn.disabled && pending),
      });
    })()`, 2);
    const state = JSON.parse(raw || '{}');
    return { ok: true, ...state };
  } catch {
    return { ok: false };
  }
}

export function isServerLockLive(lockPath = path.join(ROOT, 'output', 'mcp-server.lock')) {
  try {
    const raw = JSON.parse(fs.readFileSync(lockPath, 'utf8').replace(/^\uFEFF/, ''));
    if (!raw.pid) return false;
    try { process.kill(raw.pid, 0); return true; } catch { return false; }
  } catch {
    // 锁文件存在但损坏/读不到：按 fail-safe 视为运行中，拒绝 --all。
    try { return fs.existsSync(lockPath); } catch { return false; }
  }
}

// 0.8.6：升级迁移。存量 agents.json 若存在同 cid 多记录（0.8.5 允许绑定），
// 保留最近使用的一条，其余清 conversationId/targetId 并写 audit，避免不变量锁死所有写入。
export function migrateSharedCids() {
  const result = mutateData((d) => {
    const byCid = new Map();
    for (const [id, r] of Object.entries(d.agents)) {
      if (!r || !r.conversationId) continue;
      if (!byCid.has(r.conversationId)) byCid.set(r.conversationId, []);
      byCid.get(r.conversationId).push([id, r]);
    }
    const migrated = [];
    for (const [cid, list] of byCid) {
      if (list.length < 2) continue;
      list.sort((a, b) => (Date.parse(b[1].lastUsedAt || b[1].updatedAt || '') || 0) - (Date.parse(a[1].lastUsedAt || a[1].updatedAt || '') || 0));
      for (const [id, r] of list.slice(1)) {
        r.conversationId = '';
        r.activeCid = '';
        r.targetId = '';
        r.done = false;
        r.doneAt = '';
        r.doneTargetId = '';
        const b = (r.bindings || []).find((x) => x && x.cid === cid);
        if (b) {
          b.status = 'released';
          b.releasedCid = cid;
          b.cid = '';
        }
        if (!Array.isArray(r.releasedCids)) r.releasedCids = [];
        if (!r.releasedCids.includes(cid)) r.releasedCids.push(cid);
        r.updatedAt = nowIso();
        migrated.push({ agentId: id, cid });
      }
    }
    return migrated;
  });
  return result || [];
}

// 0.8.6：升级/启动时把“记录里已有、页面 cid 可校验”的 targetId 补登记（仅限记录，禁止按 URL 扫描）。
export async function adoptRecordedTabs() {
  let targets;
  try { targets = await listTargets(); } catch { return { ok: false, skipped: 'chrome-down' }; }
  const byId = new Map(targets.map((t) => [t.id, t]));
  const tabs = tabsHealth().tabs || {};
  const data = readData();
  let adopted = 0;
  for (const [agentId, rec] of Object.entries(data.agents)) {
    if (!rec || !rec.targetId || tabs[rec.targetId]) continue;
    const target = byId.get(rec.targetId);
    if (!target || !/chatglm\.cn/i.test(target.url || '')) continue;
    const pageCid = conversationIdFromUrl(target.url);
    if (rec.conversationId && !pageCid) continue;
    if (rec.conversationId && pageCid && pageCid !== rec.conversationId) continue;
    try {
      registerTab(rec.targetId, { agentId, purpose: 'adopt', url: target.url, cid: pageCid });
      adopted++;
    } catch { /* ignore */ }
  }
  return { ok: true, adopted };
}

// ---- 0.8.6: 标签页回收 ----

function readReclaimConfig() {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8').replace(/^\uFEFF/, ''));
    const idle = Math.max(1, Number(raw.idleCloseMinutes ?? raw.idleTabMinutes) || 3);
    return {
      tabReclaim: raw.tabReclaim !== false,
      maxChatTabs: Math.max(1, Number(raw.maxChatTabs) || 6),
      maxChatTabsPerWindow: Math.max(1, Number(raw.maxChatTabsPerWindow) || 6),
      maxPluginWindows: 1,
      idleCloseMinutes: idle,
      idleTabMinutes: idle,
      visibleGraceMinutes: Math.max(0, Number(raw.visibleGraceMinutes) || 10),
      doneGraceMinutes: Number.isFinite(Number(raw.doneGraceMinutes)) ? Math.max(0, Number(raw.doneGraceMinutes)) : 1,
      minTabAgeSeconds: Math.max(0, Number(raw.minTabAgeSeconds ?? 60)),
      pageBudgetMax: Math.max(1, Math.min(
        Math.max(1, Number(raw.maxChatTabsPerWindow) || 6),
        Number(raw.pageBudgetMax) || 4
      )),
      pageBudgetPerDemand: Math.max(1, Number(raw.pageBudgetPerDemand) || 2),
      pageBudgetWindowSec: Math.max(10, Number(raw.pageBudgetWindowSec) || 60),
      externalPageCap: Math.max(0, Number(raw.externalPageCap) || 2),
      externalReclaimPolicy: String(raw.externalReclaimPolicy || 'never'),
    };
  } catch {
    return {
      tabReclaim: true, maxChatTabs: 6, maxChatTabsPerWindow: 6, maxPluginWindows: 1,
      idleCloseMinutes: 3, idleTabMinutes: 3, visibleGraceMinutes: 10, doneGraceMinutes: 1,
      minTabAgeSeconds: 60, pageBudgetMax: 4, pageBudgetPerDemand: 2, pageBudgetWindowSec: 60,
      externalPageCap: 2, externalReclaimPolicy: 'never',
    };
  }
}

// 0.8.6：纯函数回收决策。输入 tabs/agents/targets/inFlight/now/cfg，输出待关与决策。
// 执行层（reclaimTabs）在真正 close 前再做焦点/生成中复检。
export function decideReclaim({ tabs = {}, agents = {}, targets = [], inFlight = [], now = Date.now(), cfg = {}, busyAgents = [], busyCids = [] } = {}) {
  const maxChatTabs = Math.max(1, Number(cfg.maxChatTabs) || 6);
  const idleMs = Math.max(1, Number(cfg.idleCloseMinutes ?? cfg.idleTabMinutes) || 3) * 60000;
  const graceMinutes = Number.isFinite(Number(cfg.doneGraceMinutes)) ? Math.max(0, Number(cfg.doneGraceMinutes)) : 1;
  const graceMs = graceMinutes * 60000;
  const minAgeMs = Math.max(0, Number(cfg.minTabAgeSeconds ?? 60)) * 1000;
  // 0.11.2：queued/running 任务对应 agent/cid 的页受保护（与 idle-watchdog busyAgentsOf 口径一致）。
  const guard = {
    agents: new Set((Array.isArray(busyAgents) ? busyAgents : []).map(String).filter(Boolean)),
    cids: new Set((Array.isArray(busyCids) ? busyCids : []).map(String).filter(Boolean)),
  };

  const byId = new Map((targets || []).map((t) => [t.id, t]));
  const inflight = new Set(inFlight || []);
  const activeTargets = new Set();
  const doneRecords = [];
  for (const rec of Object.values(agents || {})) {
    if (!rec) continue;
    // 0.8.8：只有“有会话 cid 且未 Done”的记录才算活跃保护；空白页不保护。
    if (!rec.done && rec.conversationId && rec.targetId) activeTargets.add(rec.targetId);
    if (rec.done && rec.doneTargetId) doneRecords.push(rec);
  }

  const toClose = [];
  const decisions = [];
  const ids = Object.keys(tabs || {});
  for (const id of ids) {
    const tab = tabs[id] || {};
    const target = byId.get(id);
    if (!target) { decisions.push({ id, action: 'unregister', reason: 'target-gone' }); continue; }
    if (tab.purpose === 'anchor') {
      if (tab.createdBy === 'external') { decisions.push({ id, action: 'keep', reason: 'anchor-external' }); continue; }
      toClose.push({ id, reason: 'anchor-deprecated' });
      continue;
    }
    const tabExternal = String(tab.createdBy || '') === 'external' || String(tab.source || '') === 'external';
    if (tab.reclaimPolicy === 'never' || tabExternal) {
      decisions.push({ id, action: 'keep', reason: tabExternal ? 'external-user-page' : 'reclaim-policy-never' });
      continue;
    }
    if (tabActiveForGuard(tab, guard)) { decisions.push({ id, action: 'skip', reason: 'agent-active' }); continue; }
    if (inflight.has(id)) { decisions.push({ id, action: 'skip', reason: 'inflight' }); continue; }
    const created = Date.parse(tab.createdAt || '') || 0;
    if (created && now - created < minAgeMs) { decisions.push({ id, action: 'skip', reason: 'young' }); continue; }
    if (!/chatglm\.cn/i.test(target.url || '')) {
      // 0.11.2（评审 P1-2）：外部用户页保留（never）；插件创建页导航到外域后按普通空闲/超限回收关闭（不置 never、不注销）。
      if (String(tab.createdBy || '') === 'external' || String(tab.source || '') === 'external') {
        decisions.push({ id, action: 'keep', reason: 'foreign-external' });
        continue;
      }
      const lastForeign = Date.parse(tab.lastActiveAt || tab.createdAt || '') || 0;
      if (lastForeign && now - lastForeign > idleMs) { toClose.push({ id, reason: 'foreign-url' }); continue; }
      decisions.push({ id, action: 'keep', reason: 'foreign-active' });
      continue;
    }

    const isLogin = /\/login|passport|signin/i.test(target.url || '') || !!target.login;
    const doneRec = doneRecords.find((r) => r.doneTargetId === id);
    if (doneRec) {
      const doneAt = Date.parse(doneRec.doneAt || '') || 0;
      // 0.8.8：bind 查看 Done 会刷新 lastUsedAt，按最近一次触碰起算 grace，避免 bind→close 循环。
      const lastTouch = Math.max(doneAt, Date.parse(doneRec.lastUsedAt || '') || 0);
      if (!isLogin && lastTouch > 0 && now - lastTouch >= graceMs && !activeTargets.has(id)) {
        toClose.push({ id, reason: 'done' });
        continue;
      }
      decisions.push({ id, action: 'skip', reason: isLogin ? 'login-page' : 'done-grace-or-active' });
      continue;
    }

    const last = Date.parse(tab.lastActiveAt || tab.createdAt || '') || 0;
    // 0.8.8：活跃会话空闲超时也回收；会话可按 cid 恢复，关页不丢历史。
    if (now - last > idleMs) {
      toClose.push({ id, reason: 'idle' });
      continue;
    }
    decisions.push({ id, action: 'keep', reason: 'active-or-fresh' });
  }

  const live = ids.filter((id) => {
    const t = byId.get(id);
    if (!t || !/chatglm\.cn/i.test(t.url || '')) return false;
    if (/\/login|passport|signin/i.test(t.url || '') || t.login) return false;
    const meta = tabs[id] || {};
    if (meta.reclaimPolicy === 'never') return false;
    if (meta.purpose === 'anchor') return false;
    return !toClose.some((x) => x.id === id);
  });
  const total = live.length + toClose.length;
  if (total > maxChatTabs) {
    const sorted = live.slice().sort((a, b) =>
      (Date.parse((tabs[a] || {}).lastActiveAt || '') || 0) - (Date.parse((tabs[b] || {}).lastActiveAt || '') || 0));
    let needed = total - maxChatTabs;
    for (const id of sorted) {
      if (needed <= 0) break;
      if (activeTargets.has(id) || inflight.has(id) || tabActiveForGuard(tabs[id], guard)) continue;
      if (doneRecords.some((r) => r.doneTargetId === id)) continue;
      const capCreated = Date.parse((tabs[id] || {}).createdAt || '') || 0;
      if (capCreated && now - capCreated < minAgeMs) continue;
      const target = byId.get(id);
      if (target && (/\/login|passport|signin/i.test(target.url || '') || target.login)) continue;
      toClose.push({ id, reason: 'cap' });
      needed--;
    }
  }

  return { toClose, decisions };
}

export async function reclaimTabs({ dryRun = false, all = false, reason = '', budgetMs = 2000, cfg = null } = {}) {
  const started = Date.now();
  const effectiveCfg = { ...readReclaimConfig(), ...(cfg || {}) };
  if (!effectiveCfg.tabReclaim && !all) return { ok: true, skipped: 'disabled' };
  const health = tabsHealth();
  const tabs = health.tabs || {};
  const ids = Object.keys(tabs);
  if (!ids.length) return { ok: true, checked: 0, closed: 0 };
  const lastReclaim = Date.parse(health.lastReclaimAt || '') || 0;
  if (!all && !dryRun && /^tool:/.test(reason) && Date.now() - lastReclaim < 60 * 1000) {
    return { ok: true, checked: ids.length, closed: 0, skipped: 'throttled' };
  }

  let targets;
  try { targets = await listTargets(); }
  catch (e) { return { ok: false, skipped: 'chrome-down', error: String((e && e.message) || e) }; }
  const byId = new Map(targets.map((t) => [t.id, t]));
  const data = readData();
  const rguard = activeTaskGuard();

  let toClose = [];
  if (all) {
    // server 运行中无法看到 server 进程里的 in-flight；显式拒绝，避免拦腰关页。
    try {
      if (isServerLockLive()) {
        return { ok: false, skipped: 'server-running', error: 'MCP server 运行中，--all 需先 stop' };
      }
    } catch { /* ignore */ }
    toClose = ids.map((id) => ({ id, reason: 'all' }));
  } else {
    const plan = decideReclaim({
      tabs,
      agents: data.agents,
      targets: targets.map((t) => ({ id: t.id, url: t.url })),
      inFlight: inflightSnapshot(),
      now: started,
      cfg: effectiveCfg,
      busyAgents: [...rguard.agents],
      busyCids: [...rguard.cids],
    });
    toClose = plan.toClose;
    // 目标已消失的登记项直接注销（不关任何页）；外部用户页/外域外部页/外部 anchor 补记 never（不计预算、不回收）。
    for (const d of plan.decisions) {
      if (dryRun) continue;
      if (d.action === 'unregister') { try { unregisterTab(d.id); } catch { /* ignore */ } }
      else if (['external-user-page', 'foreign-external', 'anchor-external'].includes(String(d.reason || ''))) {
        try { touchTab(d.id, { reclaimPolicy: 'never' }); } catch { /* ignore */ }
      }
    }
  }

  let closed = 0;
  const closedIds = [];
  for (const item of toClose) {
    if (Date.now() - started > budgetMs) break;
    const target = byId.get(item.id);
    if (!target) { if (!dryRun) { try { unregisterTab(item.id); } catch { /* ignore */ } } continue; }
    const foreignTarget = !/chatglm\.cn/i.test(target.url || '');
    if (foreignTarget) {
      // 0.11.2（评审 P1-2）：仅外部用户页保留 never；插件创建页导航到外域后按普通回收关闭（all 或空闲/超限时）。
      const tm = tabs[item.id] || {};
      const externalPage = String(tm.createdBy || '') === 'external' || String(tm.source || '') === 'external' || tm.reclaimPolicy === 'never';
      if (externalPage) {
        if (!dryRun && tm.reclaimPolicy !== 'never') { try { touchTab(item.id, { reclaimPolicy: 'never' }); } catch { /* ignore */ } }
        continue;
      }
    }
    if (isInFlight(item.id)) continue;
    // 执行层复检活跃任务保护，避免计划后到关闭前有新任务开始（TOCTOU）；all 模式同样默认保护活跃任务页（评审 P3）。
    {
      const freshGuard = activeTaskGuard();
      const tabNow = (tabsHealth().tabs || {})[item.id] || tabs[item.id] || {};
      if (tabActiveForGuard(tabNow, freshGuard)) continue;
    }

    if (!all && foreignTarget) {
      // 0.11.2（评审 P2-A）：插件外域页关闭前查可见/焦点；用户正在看的页跳过并续期，不误关。
      try {
        const vis = String(await evaluate(target.webSocketDebuggerUrl, 'String(document.visibilityState || "") + ":" + String(!!document.hasFocus())', 3));
        if (/visible/i.test(vis) || /:true\b/.test(vis)) {
          if (!dryRun) { try { touchTab(item.id, { lastActiveAt: new Date().toISOString() }); } catch { /* ignore */ } }
          continue;
        }
      } catch {
        continue; // 读不到活跃态时保守不关
      }
    }

    if (!all && !foreignTarget) {
      // 执行层复检：焦点 / 生成中；探测失败视为在用，跳过不关。
      const probe = await probeTabState(target.webSocketDebuggerUrl);
      if (!probe.ok) continue;
      if (probe.focus) continue;
      if (probe.generating) continue;
      if (item.reason === 'idle' && probe.visible && !probe.focus) {
        const since = Date.parse((tabs[item.id] || {}).visibleSince || '') || 0;
        if (!since) {
          if (!dryRun) { try { touchTab(item.id, { visibleSince: new Date().toISOString() }); } catch { /* ignore */ } }
          continue;
        }
        if (Date.now() - since < (effectiveCfg.visibleGraceMinutes || 10) * 60000) continue;
      }
    }

    if (!all && !foreignTarget) {
      // 回收前草稿探测：有草稿或读取失败不关，保留登记（继续计入上限与后续重试），禁止注销后留活页。
      let draft = true;
      try {
        const raw = await evaluate(target.webSocketDebuggerUrl, `JSON.stringify({
          text: String((document.querySelector('textarea.el-textarea__inner') || {}).value || '').trim().slice(0, 80)
        })`, 5);
        draft = !!String(JSON.parse(raw).text || '').trim();
      } catch { draft = true; }
      if (draft) {
        try { markTabIdle(item.id); } catch { /* ignore */ }
        continue;
      }
    }

    let ok = false;
    if (dryRun) ok = true;
    else {
      try { ok = await closeManagedTab(item.id); } catch (e) { if (!(e && e.code === 'rename-pending')) throw e; ok = false; }
    }
    if (!ok) continue;
    closed++;
    closedIds.push(item.id);
    if (!dryRun) {
      const tabInfo = tabs[item.id] || {};
      auditReclaim({
        agentId: 'reclaim',
        action: 'reclaim-close',
        targetId: item.id,
        conversationId: tabInfo.cid || '',
        windowId: Number(tabInfo.windowId || 0) || 0,
        reason: item.reason,
        trigger: reason,
      });
      auditWindow({ action: 'reclaim-close', targetId: item.id, windowId: Number(tabInfo.windowId || 0) || 0, cid: tabInfo.cid || '', agentId: tabInfo.agentId || '', reason: item.reason });
      try {
        mutateData((d) => {
          for (const r of Object.values(d.agents)) {
            if (!r) continue;
            if (r.targetId === item.id) r.targetId = '';
            if (r.doneTargetId === item.id) r.doneTargetId = '';
          }
        });
      } catch { /* ignore */ }
    }
  }

  let retired = 0;
  if (!dryRun && !all) {
    try { retired = (await retireEmptyPoolWindows()).retired || 0; } catch { /* ignore */ }
  }
  if (!dryRun) { try { setLastReclaimAt(new Date().toISOString()); } catch { /* ignore */ } }
  return { ok: true, checked: ids.length, closed, closedIds, retired, reason, dryRun, all };
}

// 回收插件页：只动 tabs.json 登记的页；不动用户页；Done 优先，其次空闲/上限。
export async function retireEmptyPoolWindows() {
  const meta = readMeta();
  const pool = Array.isArray(meta.windowPool) ? meta.windowPool.map(Number).filter(Boolean) : [];
  if (pool.length <= 1) return { retired: 0 };
  let retired = 0;
  const keep = [pool[0]];
  for (let i = 1; i < pool.length; i++) {
    const win = pool[i];
    const tabs = tabsHealth().tabs || {};
    const chat = Object.values(tabs).filter((t) => t && t.purpose !== 'anchor' && Number(t.windowId) === win);
    if (chat.length > 0) { keep.push(win); continue; }
    const anchors = Object.entries(tabs).filter(([, t]) => t && t.purpose === 'anchor' && Number(t.windowId) === win);
    for (const [id] of anchors) {
      try { await closeTarget(id); } catch { /* ignore */ }
      try { unregisterTab(id); } catch { /* ignore */ }
    }
    auditWindow({ action: 'retire-window', windowId: win, reason: 'empty-secondary' });
    retired++;
  }
  if (retired) patchMeta({ windowPool: keep, anchorWindowId: keep[0] || 0 });
  return { retired, pool: keep };
}
