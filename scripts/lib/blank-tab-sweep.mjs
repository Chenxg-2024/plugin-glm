// 0.11.6 空白页清扫：定义/分类/四道防线工具（纯逻辑 + deps 注入可测）。
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
// 空白页：chrome://newtab* / about:blank / 非 chatglm chrome://*；chatglm 无 cid 且无消息；tabs.json 无归属无占用且无消息；本插件 Chrome 内孤儿空白 chatglm 页。
const BUILTIN_RE = /^(chrome:\/\/(newtab|new-tab-page|chrome-urls)|about:blank)/i;
const ANY_CHROME_RE = /^chrome:\/\//i;
const DEVTOOLS_RE = /^devtools:\/\//i;
const CHATGLM_RE = /^https?:\/\/([^/]*\.)?chatglm\.cn(\/|$)/i;

export function urlClass(url) {
  const u = String(url || '');
  if (DEVTOOLS_RE.test(u)) return 'devtools';
  if (BUILTIN_RE.test(u) || u === '' || u === 'about:blank') return 'builtin-blank';
  if (ANY_CHROME_RE.test(u)) return 'chrome-internal';
  if (CHATGLM_RE.test(u)) return 'chatglm';
  return 'external';
}

export function chatglmCidOf(url) { const m = String(url || '').match(/chatglm\.cn\/chat\/[^/]+\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-f]{16,})/i); return m ? m[1] : ''; }

// classifyTarget(target, tab, probe) -> { klass, closeable, reason }
export function classifyTarget(target, tab, probe, { now = Date.now(), graceSec = 15, reason = 'watchdog', releaseAgentId = '' } = {}) {
  const url = String((target && target.url) || '');
  const uc = urlClass(url);
  const t = tab && typeof tab === 'object' ? tab : null;
  const releasable = !!(t && releaseAgentId && String(t.agentId || '') === String(releaseAgentId));
  if (t && t.protected === true && !releasable) return { klass: 'protected', closeable: false, reason: 'protected-flag' };
  if (uc === 'devtools' || uc === 'external') return { klass: 'external', closeable: false, reason: 'external' };
  if (uc === 'chrome-internal' || uc === 'builtin-blank') {
    return { klass: 'builtin-blank', closeable: true, reason: 'builtin-blank' };
  }
  const cid = chatglmCidOf(url);
  if (cid) {
    // 同 cid 多页去重由 sweepBlankTabs 处理；非空白页不按空白规则关
    const hasTask = !!(t && (t.occupied === true || t.purpose === 'task' || t.purpose === 'rebind' || t.rebind === true) && !releasable);
    return { klass: hasTask ? 'protected' : 'chatglm-nonblank', closeable: false, reason: hasTask ? 'task-page' : 'has-cid' };
  }
  // chatglm 无 cid：看 probe（messages/login）
  const p = probe && typeof probe === 'object' ? probe : null;
  if (!p || p.ok === false) return { klass: 'protected', closeable: false, reason: 'probe-failed-or-unavailable' };
  if (p.login === true) return { klass: 'login', closeable: false, reason: 'login-page' };
  if (Number(p.messages || 0) > 0) return { klass: 'chatglm-nonblank', closeable: false, reason: 'has-messages' };
  if (t && (t.occupied === true || t.purpose === 'task' || t.purpose === 'rebind' || t.rebind === true) && !releasable) return { klass: 'protected', closeable: false, reason: 'occupied' };
  if (t && t.renamePendingUntil && Date.parse(t.renamePendingUntil) > now) return { klass: 'protected', closeable: false, reason: 'rename-pending' };
  const ageMs = t ? Math.max(0, now - (Date.parse(t.createdAt || t.lastActiveAt || '') || now)) : 0;
  if (!t) return { klass: 'orphan-blank', closeable: true, reason: 'orphan-blank' };
  if (reason === 'event') return { klass: 'chatglm-blank', closeable: true, reason: 'event-immediate' };
  if (ageMs >= Math.max(0, Number(graceSec) || 0) * 1000) return { klass: 'chatglm-blank', closeable: true, reason: 'blank-grace-elapsed' };
  return { klass: 'chatglm-blank', closeable: false, reason: 'within-grace' };
}

export async function sweepBlankTabs({ now = Date.now(), graceSec = 15, reason = 'watchdog', keepAtLeastOneTab = true, dryRun = false, deps = null, audit = null, releaseAgentId = '' } = {}) {
  const D = deps || await defaultDeps();
  const stats = { scanned: 0, closed: 0, unregistered: 0, kept: 0, errors: 0, details: [] };
  let targets = [];
  try { targets = await D.listTargets(); } catch { return { ...stats, error: 'listTargets-failed' }; }
  const pages = (targets || []).filter((x) => x && (x.type === 'page' || !x.type));
  let tabs = {};
  try { const raw = await D.readTabs(); tabs = (raw && typeof raw === 'object' && !Array.isArray(raw)) ? raw : {}; } catch { tabs = {}; }
  stats.scanned = pages.length;
  const liveIds = new Set(pages.map((p) => p.id));
  // ghost：tabs 登记但 target 不在（注销登记）；listTargets 空数组而登记非空 → 视为瞬时异常，不注销（防误清）
  if (pages.length === 0 && Object.keys(tabs).length > 0) {
    stats.details.push({ action: 'sweep-skipped-empty-targets', registered: Object.keys(tabs).length });
  } else {
    for (const id of Object.keys(tabs)) {
      if (!liveIds.has(id)) {
        stats.unregistered++;
        stats.details.push({ targetId: id, action: 'unregister-ghost' });
        if (!dryRun) {
          try { await D.unregisterTab(id); } catch { stats.errors++; }
          try { (audit || D.audit || (() => {}))({ action: 'tab-ghost-cleaned', targetId: id, reason }); } catch { /* ignore */ }
        }
      }
    }
  }
  // 两遍：先分类，再按 keepAtLeastOneTab 保证关后至少剩 1 页（优先保留内建空白页）
  const entries = [];
  const cidKeep = new Map();
  for (const p of pages) {
    const tab = tabs[p.id] || null;
    const uc = urlClass(p.url);
    let probe = null;
    if (uc === 'chatglm' && !chatglmCidOf(p.url)) {
      try { probe = await D.probeMessages(p.webSocketDebuggerUrl || p.ws); } catch { probe = { ok: false }; }
      if (probe && probe.ok !== false) probe = { ok: true, messages: Number(probe.messages || 0), login: probe.login === true };
      else probe = { ok: false };
    }
    const c = classifyTarget(p, tab, probe, { now, graceSec, reason, releaseAgentId });
    const e = { p, c, close: c.closeable, why: c.reason, tab };
    const cid = uc === 'chatglm' ? chatglmCidOf(p.url) : '';
    if (cid) {
      const prev = cidKeep.get(cid);
      if (!prev) cidKeep.set(cid, e);
      else {
        const occ = (tb) => !!(tb && (tb.occupied === true || tb.purpose === 'task' || tb.purpose === 'rebind'));
        if (occ(tab) && !occ(prev.tab)) {
          prev.close = true; prev.why = 'same-cid-dup'; prev.c = { ...prev.c, klass: 'chatglm-dup-cid', closeable: true };
          cidKeep.set(cid, e);
        } else {
          e.close = true; e.why = 'same-cid-dup'; e.c = { ...c, klass: 'chatglm-dup-cid', closeable: true };
        }
      }
    }
    entries.push(e);
  }
  if (keepAtLeastOneTab && entries.length > 0) {
    const closable = entries.filter((e) => e.close);
    const remaining = entries.length - closable.length;
    if (remaining <= 0 && closable.length > 0) {
      const keep = closable.find((e) => e.c.klass === 'builtin-blank') || closable[closable.length - 1];
      keep.close = false;
      keep.why = 'keep-at-least-one';
    }
  }
  for (const e of entries) {
    const { p, c, close, why } = e;
    if (!close) {
      stats.kept++;
      if (c.klass === 'chatglm-blank' && why === 'within-grace') stats.details.push({ targetId: p.id, action: 'keep-within-grace', klass: c.klass });
      if (why === 'keep-at-least-one') stats.details.push({ targetId: p.id, action: 'keep-at-least-one', klass: c.klass });
      continue;
    }
    stats.details.push({ targetId: p.id, action: 'close', klass: c.klass, reason: why, url: String(p.url || '').slice(0, 120) });
    if (dryRun) { stats.closed++; continue; }
    try {
      await D.closeTarget(p.id);
      stats.closed++;
      try { await D.unregisterTab(p.id); } catch { /* ignore */ }
      try { (audit || D.audit || (() => {}))({ action: 'blank-tab-closed', targetId: p.id, url: String(p.url || '').slice(0, 200), klass: c.klass, reason: why, trigger: reason, tick: new Date(now).toISOString() }); } catch { /* ignore */ }
    } catch { stats.errors++; }
  }
  return stats;
}

export async function defaultDeps() {
  const cdp = await import('./cdp.mjs');
  const tabReg = await import('./tab-registry.mjs');
  const as = await import('./agent-sessions.mjs');
  const lr = await import('./log-rotate.mjs');
  return {
    listTargets: async () => (typeof cdp.listTargets === 'function' ? cdp.listTargets() : (cdp.listPages ? cdp.listPages() : [])),
    readTabs: () => { try { return (tabReg.tabsHealth().tabs) || {}; } catch { return {}; } },
    unregisterTab: async (id) => { try { tabReg.unregisterTab(id); } catch { /* ignore */ } },
    closeTarget: async (id) => { await as.closeManagedTab(id); },
    probeMessages: async (ws) => {
      const raw = await cdp.evaluate(ws, "JSON.stringify((()=>{const msgs=document.querySelectorAll('.user-message-item').length;const vis=(e)=>!!(e.offsetWidth||e.offsetHeight);const login=[...document.querySelectorAll('.el-dialog,[role=dialog]')].some(el=>vis(el)&&/登录|注册|login|sign in/i.test(String(el.innerText||'').slice(0,200)));return {messages:msgs,login};})())", 5);
      const j = JSON.parse(raw || '{}');
      return { ok: true, messages: Number(j.messages || 0), login: j.login === true };
    },
    audit: (ev) => { try { lr.appendJsonLog(ROOT + '/output/agent-audit.log', { ts: new Date().toISOString(), ...ev }, { rootDir: ROOT + '/output' }); } catch { /* ignore */ } },
  };
}
