import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { appendJsonLog } from './log-rotate.mjs';
import { ensureChromeReady } from './heal.mjs';
import { resolveProfile } from './profile.mjs';
import { listTargets, evaluate, getWindowForTarget, activateTarget } from './cdp.mjs';
import {
  ensureAgentPage,
  createManagedChatPage,
  waitPageProbe,
  beginAgentSessionAllocation,
  commitAgentSessionAllocation,
  abortAgentSessionAllocation,
  markBindingRestoreFailed,
  dropPendingAllocations,
  listAgents,
  listAgentRecords,
  syncAgentSession,
  switchAgentToNewChat,
  resetAgentForNewChat,
  reserveWrite,
  releaseWrite,
  removeAgent,
  conversationIdFromUrl,
  parseChatUrl,
  isBlankUrl,
  probeUserCount,
  reclaimTabs,
  releaseIdleSpare,
  dedupeAgentTabs,
  closeManagedTab,
} from './agent-sessions.mjs';
import {
  pageStatus,
  ensureLoggedIn,
  ensureChatMode,
  ensureDeepModel,
  newChat,
  startPrompt,
  waitForReply,
  sendPrompt,
  uploadAndAsk,
  listSidebarSessions,
  bindSidebarSession,
  renameSession,
  buildDoneTitle,
  parseSessionTitle,
  DETECT_GENERATING_JS,
  ANSWER_EXTRACT_SOURCE,
} from './glm-page.mjs';
import { markInFlight, unmarkInFlight, markRenamePending, unmarkRenamePending, tabsHealth, touchTab } from './tab-registry.mjs';
import { createTask, createTaskDedup, updateTask, completeTask, finalizeTask, markDelivered, migrateLegacyDeliveryFields, mutateTasks, requestDone, claimDoneApply, renewDoneClaim, clearDoneClaim, markDoneWarning, touchTask, getTask, readTasks, findTaskByPrompt, latestTaskForAgent, recentTaskResults, normalizeTaskStatus, displayTaskState, taskAgeSec, heartbeatAgeSec } from './task-store.mjs';
import { computeRequestHash, fileContentDigest } from './request-dedup.mjs';
import { listResults as listCachedResults, cacheInfo, getResult as getCachedTaskResult, putResult as putCachedTaskResult, markDelivered as markCachedDelivered } from './task-result-cache.mjs';
import { noPageStatusFields, readAgentReclaimAt } from './status-semantics.mjs';
import { waitWithPageRecovery } from './wait-recovery.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');
const CONFIG_FILE = path.join(ROOT, 'config.json');

// 资源清理统一入口：closeManagedTab 抛错/返回 false 时留 agent-audit，不升级为任务失败。
async function closeManagedTabSafely(targetId, reason) {
  const id = String(targetId || '');
  if (!id) return false;
  try {
    const ok = await closeManagedTab(id);
    if (!ok) auditLog({ action: 'close-page-miss', reason, targetId: id });
    return ok;
  } catch (e) {
    if (e && e.code === 'rename-pending') return false;
    auditLog({ action: 'close-page-failed', reason, targetId: id, error: String((e && e.message) || e) });
    return false;
  }
}

async function activatePageBestEffort(page) {
  if (!page || !page.id) return false;
  try {
    const ok = await activateTarget(page.id);
    auditLog({ action: 'task-page-activate', targetId: page.id, ok: !!ok });
    return ok;
  } catch (e) {
    auditLog({ action: 'task-page-activate-failed', targetId: page.id, error: String((e && e.message) || e).slice(0, 200) });
    return false;
  }
}

async function waitForReplyWithRecovery({ agentId, page, started, expectedCid, timeoutSec, deadline, setPage }) {
  const end = Number(deadline) || (Date.now() + Math.max(30, Number(timeoutSec) || 600) * 1000);
  let current = page;
  const getPage = () => current;
  const waitOnce = async ({ remainingSec }) => waitForReply(
    getPage().webSocketDebuggerUrl,
    started,
    Math.max(30, Number(remainingSec) || Number(timeoutSec) || 600),
    expectedCid
  );
  const recoverPage = async (attempt, error) => {
    auditLog({ action: 'task-page-recover', agentId, attempt, expectedCid: String(expectedCid || ''), error: String((error && error.message) || error).slice(0, 300) });
    try {
      await ensureChromeReady();
      const cid = String(expectedCid || conversationIdFromUrl(started && started.url || '') || '');
      try { releaseWrite(agentId); } catch { /* ignore */ }
      const rec = listAgentRecords()[agentId] || {};
      if (cid && String(rec.conversationId || '') !== cid) {
        try { syncChecked(agentId, { conversationId: cid }, rec.conversationId || ''); } catch { /* recovery still may work by target */ }
      }
      const fresh = await ensureAgentPage(agentId, { create: true });
      const freshCid = String(cid || conversationIdFromUrl(fresh.url || '') || '');
      try { mustReserve(agentId, freshCid, fresh.id); } catch (re) { auditLog({ action: 'task-page-recover-reserve-failed', agentId, attempt, error: String((re && re.message) || re).slice(0, 300) }); throw re; }
      current = fresh;
      if (typeof setPage === 'function') setPage(fresh);
      await activatePageBestEffort(fresh);
      auditLog({ action: 'task-page-recover-ready', agentId, attempt, targetId: fresh.id, cid });
    } catch (re) {
      auditLog({ action: 'task-page-recover-error', agentId, attempt, error: String((re && re.message) || re).slice(0, 400) });
      throw re;
    }
  };
  return waitWithPageRecovery({
    waitOnce,
    recoverPage,
    deadline: end,
    maxAttempts: 2,
    log: ({ attempt, error }) => auditLog({ action: 'task-page-recover-retry', agentId, attempt, error: String((error && error.message) || error).slice(0, 200) }),
  });
}

// 生成超时后尝试点击停止按钮，避免下一任务复用仍在生成的页面。

async function ensureNotGenerating(ws, agentId) {
  let last = '';
  for (let i = 0; i < 12; i++) {
    const st = await pageAnswerState(ws);
    if (!st || !st.ok) {
      last = (st && st.error) || 'page-state-unavailable';
      auditLog({ agentId, action: 'send-probe-unknown', attempt: i + 1, error: last });
      await new Promise((r) => setTimeout(r, 1000));
      continue;
    }
    if (st.buttonPresent === false) {
      last = 'send-button-missing';
      auditLog({ agentId, action: 'send-probe-unknown', attempt: i + 1, error: last });
      await new Promise((r) => setTimeout(r, 1000));
      continue;
    }
    if (!st.generating) return st;
    auditLog({ agentId, action: 'send-blocked-generating', attempt: i + 1 });
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error('generating-unknown：无法确认页面空闲（' + (last || 'generating') + '），已拒绝发送；请 glm_new_chat 或等待完成');
}

// 发送前同锁持久化 phase='sending' 与消息基线；写失败必须 fail-closed，禁止继续发送。
async function markTaskSending(taskId, baseline = {}) {
  const id = String(taskId || '');
  if (!id) throw new Error('task-id-required');
  const patch = { phase: 'sending', heartbeatAt: new Date().toISOString() };
  if (Number.isFinite(Number(baseline.userMsgCount))) patch.userMsgBaseline = Number(baseline.userMsgCount);
  if (Number.isFinite(Number(baseline.assistantCount))) patch.assistantMsgBaseline = Number(baseline.assistantCount);
  const out = await updateTask(id, patch);
  if (!out || !out.taskId) throw new Error('sending-persist-failed：发送前无法落盘，已中止发送');
}

// 仅测试：强制 glm_sessions 跳过 Chrome，验证离线降级。
let SESSIONS_LOCAL_ONLY = false;
export function configureSessionsTest({ localOnly = false } = {}) {
  SESSIONS_LOCAL_ONLY = !!localOnly;
}

let configWarned = false;
function readServerVersion() {
  try { return String(JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version || 'unknown'); }
  catch { return 'unknown'; }
}
function readConfig() {
  try { return JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8').replace(/^\uFEFF/, '')); }
  catch (e) {
    if (!configWarned) {
      configWarned = true;
      try { console.error('[WARN] config.json 缺失或不可解析，使用默认值: ' + String((e && e.message) || e)); } catch { /* ignore */ }
    }
    return {};
  }
}

function shortHash(text) {
  let h = 2166136261;
  const s = String(text || '');
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(16).padStart(8, '0').slice(0, 8);
}

function projectRootOf(files) {
  const dirs = (Array.isArray(files) ? files : []).map((f) => path.dirname(path.resolve(ROOT, String(f)))).filter(Boolean);
  let common = dirs[0] || ROOT;
  for (const d of dirs.slice(1)) {
    let cur = d;
    while (common && cur !== common && !cur.startsWith(common + path.sep)) {
      const parent = path.dirname(common);
      if (parent === common) break;
      common = parent;
    }
  }
  // 同一项目的不同文件可能只共享子目录；向上找项目标志，避免 docs/ 与根目录被当成两个项目。
  let cur = common;
  while (cur) {
    if (fs.existsSync(path.join(cur, 'AGENTS.md')) || fs.existsSync(path.join(cur, '.git')) || fs.existsSync(path.join(cur, 'package.json'))) {
      return cur;
    }
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return common;
}

// 0.8.8：自评审按项目+版本复用独立会话；project=按文件公共目录，fixed=全局固定，new=每次临时。
export function selfReviewAgentId(files, version = '', isolate = false) {
  const mode = String(readConfig().selfReviewReuse || 'project').toLowerCase();
  if (mode === 'new') return 'plugin-self-review-' + Date.now().toString(36);
  if (mode === 'fixed') return 'plugin-self-review-fixed';
  const p = shortHash(String(projectRootOf(files)).toLowerCase()).slice(0, 4);
  const v = shortHash(String(version || '0.0.0')).slice(0, 3);
  const suffix = isolate ? '-' + shortHash(String(Date.now())).slice(0, 4) : '';
  return ('plugin-self-review-' + p + '-' + v + suffix).slice(0, 32);
}

// fixed-v4：glm_review 固定项目+版本评审会话，独立于调用方 agentId；只有配置 reviewReuse=agent 回退旧行为。
export function reviewSessionAgentId(files, version = '', mode = '') {
  const m = String(mode || readConfig().reviewReuse || 'project').toLowerCase();
  if (m === 'agent') return '';
  if (m === 'fixed') return 'plugin-review-fixed';
  const vNorm = normalizeVersionString(String(version || '0.0.0'), String(version || '')).version || String(version || '0.0.0');
  const p = shortHash(String(projectRootOf(files)).toLowerCase()).slice(0, 6);
  const v = shortHash(vNorm).slice(0, 4);
  return ('plugin-review-' + p + '-' + v).slice(0, 32);
}

let REVIEW_REUSE_TEST = null;
export function configureReviewReuseTest(mode = null) { REVIEW_REUSE_TEST = mode ? String(mode) : null; }

function reviewReuseMode() {
  const raw = String(REVIEW_REUSE_TEST || readConfig().reviewReuse || 'project').toLowerCase();
  if (['project', 'agent', 'fixed'].includes(raw)) return raw;
  auditLog({ action: 'review-reuse-invalid', value: raw });
  return 'project';
}

import { repairTaskInput, sanitizeTitle, sanitizeAgentId, normalizeVersionString, sanitizeBatch, redactLocalPaths, clipText, LIMITS } from './task-repair.mjs';

function normalizeContext(args = {}) {
  const rawVersion = String(args.version || '').trim();
  const v = normalizeVersionString(rawVersion, readServerVersion());
  const b = sanitizeBatch(args.batch);
  return { version: v.version, batch: b.batch, versionGiven: !!rawVersion, batchGiven: !!String(args.batch || '').trim() };
}

export const AGENT_SCHEMA = {
  type: 'string',
  description: '调用方标识（1-32 字符，字母数字 ._-），默认 default；同一 id 复用同一会话',
};

const VERSION_SCHEMA = {
  type: 'string',
  description: '项目版本号（如 0.8.8）；不同版本禁止复用同一会话',
};
const BATCH_SCHEMA = {
  type: 'string',
  description: '批次/阶段标识（如 D1-D3、P0-P2），写入任务台账与日志',
};

// 网页版 GLM 只能看到文字结果与 glm_review 上传的附件，不能读取本机路径、
// 不能调用本机工具。prompt/instruction 中出现本机路径时直接拒绝，避免无效交付。
const LOCAL_PATH_RE = /(?<![A-Za-z0-9+.-])[A-Za-z]:[\\/]|\\\\[^\\\s"'`]+\\|file:\/\/|\/Users\/|\/home\//;
const MAX_DELIVERY_CHARS = 75 * 1000;

function textChars(value) {
  return [...String(value || '')].length;
}

// 0.8.10-fixed：路径与超长不再直接拒绝，改为清洗/截断并继续调度（修复记录由 runTool 汇总）。
export function assertTextOnly(text, field) {
  return redactLocalPaths(String(text == null ? '' : text)).text;
}

export function assertDeliveryBudget(text, field) {
  return clipText(String(text == null ? '' : text), LIMITS.text).text;
}

function assertWritable(agentId, allowExternal) {
  const rec = listAgentRecords()[agentId];
  if (rec && rec.createdBy === 'external' && !allowExternal) {
    throw new Error(
      '该 agent 绑定的是用户既有会话（external），MCP 默认只读。请用 glm_new_chat 创建专用会话；' +
      '确需写入用户会话时显式传 allowExternal=true（自评审禁止）。'
    );
  }
}

// 0.8.6：清理/回收只在工具返回后异步触发，绝不阻塞返回。
function scheduleReclaim(reason) {
  try {
    const timer = setTimeout(() => { reclaimTabs({ reason }).catch(() => {}); }, 0);
    if (timer && typeof timer.unref === 'function') timer.unref();
  } catch { /* ignore */ }
}

function ageDaysOf(rec) {
  const base = Date.parse((rec && (rec.lastUsedAt || rec.createdAt)) || '') || 0;
  if (!base) return null;
  return Math.max(0, Math.floor((Date.now() - base) / 86400000));
}

function staleOf(rec) {
  if (!rec) return false;
  const days = ageDaysOf(rec);
  if (days === null) return false;
  const ttl = Math.max(1, Number(readConfig().sessionTtlDays) || 7);
  return days >= ttl;
}

async function targetAliveOf(targetId) {
  if (!targetId) return false;
  try {
    const list = await listTargets();
    return list.some((t) => t.id === targetId);
  } catch { return false; }
}

function titleDateStamp(opts = {}) {
  const d = opts.now instanceof Date ? opts.now : new Date();
  const p = (n) => String(n).padStart(2, '0');
  if (opts.withTime) return p(d.getMonth() + 1) + p(d.getDate()) + '-' + p(d.getHours()) + p(d.getMinutes());
  return p(d.getMonth() + 1) + p(d.getDate());
}

export function buildSessionTitle(code, summary, opts = {}) {
  const c = String(code || '0000');
  const prefix = (/^(?:T|A|M)-\d{4,5}$/.test(c) ? c : 'M-' + c);
  const clean = String(summary || '')
    .replace(/\s+/g, ' ')
    .replace(/^(?:【Done-|Done-)?(?:M|A|T)-\d{4,5}\s+/i, '')
    .trim();
  // 兼容旧调用（无版本/日期）：保持 code + 10 字摘要。
  if (!opts.version && !opts.date && !opts.suffix) return prefix + ' ' + [...clean].slice(0, 10).join('');
  const verRaw = String(opts.version || '');
  const ver = (verRaw.match(/\d+\.\d+\.\d+/) || [''])[0];
  const date = opts.date !== undefined ? String(opts.date || '') : titleDateStamp(opts);
  const suffix = String(opts.suffix || '');
  const verPart = ver ? ' ' + ver : '';
  const tail = suffix + (date ? ' ' + date : '');
  const fixedLen = [...(prefix + verPart + ' ' + tail)].length;
  let chars = [...clean].slice(0, 10);
  while (chars.length > 0 && fixedLen + chars.length > 30) chars.pop();
  let out = prefix + verPart + ' ' + chars.join('') + tail;
  if ([...out].length > 30) out = [...out].slice(0, 30).join('');
  return out.trimEnd();
}

function uniqueTitleForSidebar(baseTitle, side, rec, currentTitle) {
  const titles = new Set((side && side.sessions ? side.sessions : []).map((s) => String((s && s.title) || '').trim()).filter(Boolean));
  if (!titles.has(baseTitle) || currentTitle === baseTitle) return baseTitle;
  // 撞名：先加 -HHmm，仍撞加 -HHmmss；buildSessionTitle 会按 30 字重算摘要。
  const now = new Date();
  const p = (n) => String(n).padStart(2, '0');
  let cand = baseTitle + '-' + p(now.getHours()) + p(now.getMinutes());
  if ([...cand].length > 30) cand = [...cand].slice(0, 30).join('');
  if (titles.has(cand)) {
    const mm = p(now.getHours()) + p(now.getMinutes()) + p(now.getSeconds());
    const body = buildSessionTitle(rec.code, rec.preferredTitle || rec.originalTitle || rec.title || '', { version: rec.version || '', suffix: '-' + mm, date: titleDateStamp() });
    cand = body;
  }
  return cand;
}

async function titleIsSame(wsUrl, expectedCid, title) {
  try {
    const raw = await evaluate(wsUrl, `(() => { const s = document.querySelector('.sidebar-recent__row--selected'); return s ? String(s.getAttribute('aria-label') || s.innerText || '').trim() : ''; })()`, 5);
    return String(raw || '').trim() === title;
  } catch { return false; }
}

async function retryTitleIsSame(wsUrl, expectedCid, title, attempts = 3) {
  for (let i = 0; i < attempts; i++) {
    if (await titleIsSame(wsUrl, expectedCid, title)) return true;
    if (i < attempts - 1) await sleepMs(700);
  }
  return false;
}

async function readSelectedSidebarTitle(wsUrl) {
  try {
    const raw = await evaluate(wsUrl, '(() => { const s = document.querySelector(\'.sidebar-recent__row--selected\'); return s ? String(s.getAttribute(\'aria-label\') || s.innerText || \'\').trim() : \'\'; })()', 5);
    return String(raw || '').trim();
  } catch { return ''; }
}

async function readVisibleSidebarTitles(wsUrl) {
  try {
    const raw = await evaluate(wsUrl, `JSON.stringify((() => {
      return [...document.querySelectorAll('.sidebar-recent__row')]
        .map((el) => String(el.getAttribute('aria-label') || el.innerText || '').replace(/\\s+/g, ' ').trim())
        .filter(Boolean);
    })())`, 5);
    const arr = JSON.parse(raw);
    return Array.isArray(arr) ? arr.map((s) => ({ title: String(s || '') })).filter((s) => s.title) : [];
  } catch { return []; }
}

export async function autoRenameSession(agentId, wsUrl, summary, expectedCid = '', forceTitle = false, opts = {}) {
  const hooks = titleTestHooks || {};
  const getRec = () => (hooks.records ? hooks.records[agentId] : listAgentRecords()[agentId]);
  const audit = (e) => { try { (hooks.audit || auditLog)(e); } catch { /* ignore */ } };
  const sync = (id, patch, o) => { try { return (hooks.sync || syncAgentSession)(id, patch, o); } catch { return null; } };
  try {
    const rec = getRec();
    if (!rec || rec.createdBy !== 'mcp') return { ok: false };
    const preferred = String(rec.preferredTitle || '').trim();
    if (!preferred && rec.renamed) return { ok: false };
    if (!expectedCid) return { ok: false, skipped: 'no-cid' };
    const ver = normalizeVersionString(rec.version || readServerVersion(), readServerVersion()).version;
    let visTitles = [];
    if (hooks && Array.isArray(hooks.visibleTitles)) visTitles = hooks.visibleTitles.map((t) => (typeof t === 'string' ? { title: t } : t));
    else if (hooks && typeof hooks.visibleTitles === 'function') visTitles = await hooks.visibleTitles(wsUrl).catch(() => []);
    else visTitles = await readVisibleSidebarTitles(wsUrl);
    const side = { sessions: visTitles };
    const currentTitle = async () => {
      if (opts && opts.currentTitle !== undefined && opts.currentTitle !== null) return String(opts.currentTitle || '').trim();
      if (hooks && typeof hooks.readSelectedTitle === 'function') return String(await hooks.readSelectedTitle(wsUrl) || '').trim();
      return await readSelectedSidebarTitle(wsUrl);
    };
    const renameFn = (hooks && typeof hooks.renameImpl === 'function') ? hooks.renameImpl : renameSession;
    const isSame = async (ws, cid, title) => {
      if (hooks && typeof hooks.titleIsSameImpl === 'function') return !!(await hooks.titleIsSameImpl(ws, cid, title));
      return await titleIsSame(ws, cid, title);
    };
    const retrySame = async (ws, cid, title) => {
      for (let i = 0; i < 3; i++) {
        if (await isSame(ws, cid, title)) return true;
        if (i < 2) await sleepMs(700);
      }
      return false;
    };
    const currentSelected = await currentTitle();
    if (preferred) {
      let title = buildSessionTitle(rec.code, preferred, { version: ver });
      title = uniqueTitleForSidebar(title, side, rec, currentSelected || rec.title || '');
      if (String(rec.title || '') === title || currentSelected === title) return { ok: true, skipped: 'same-title', title };
      let r = await renameFn(wsUrl, title, expectedCid);
      if (!r || !r.ok) {
        const again = await retrySame(wsUrl, expectedCid, title);
        if (again) r = { ok: true, title, sameTitle: true };
      }
      if (r && r.ok) {
        sync(agentId, { title: r.title || title, renamed: true, originalTitle: rec.originalTitle || preferred }, { expectedCid });
        audit({ action: 'rename-ok', agentId, cid: expectedCid || '', title: r.title || title, same: !!r.sameTitle });
      } else {
        audit({ action: 'rename-failed', agentId, cid: expectedCid || '', error: String((r && r.error) || 'unknown'), keepTitle: rec.title || '' });
      }
      return r && r.ok ? { ...r, ok: true, title } : (r || { ok: false });
    }
    const current = String(currentSelected || rec.title || '');
    if (!rec.defaultTitle && current) {
      sync(agentId, { defaultTitle: current }, { expectedCid });
      rec.defaultTitle = current;
    }
    if (rec.defaultTitle && current && current !== rec.defaultTitle) {
      const pn = parseSessionTitle(current);
      if (!(pn.done && pn.code === rec.code)) return { ok: false, skipped: 'title-changed' };
    }
    const pnNow = parseSessionTitle(current);
    const cleanSummary = String(((pnNow.done && pnNow.code === rec.code) ? (rec.originalTitle || summary || agentId) : (summary || agentId))).replace(/\s+/g, ' ').trim();
    let title = buildSessionTitle(rec.code, cleanSummary, { version: ver });
    title = uniqueTitleForSidebar(title, side, rec, currentSelected || rec.title || '');
    if (String(rec.title || '') === title || currentSelected === title) return { ok: true, skipped: 'same-title', title };
    let r = await renameFn(wsUrl, title, expectedCid);
    if (!r || !r.ok) {
      const again = await retrySame(wsUrl, expectedCid, title);
      if (again) r = { ok: true, title, sameTitle: true };
    }
    if (r && r.ok) {
      sync(agentId, { title: r.title || title, renamed: true, originalTitle: rec.originalTitle || cleanSummary }, { expectedCid });
      audit({ action: 'rename-ok', agentId, cid: expectedCid || '', title: r.title || title, same: !!r.sameTitle });
    } else {
      audit({ action: 'rename-failed', agentId, cid: expectedCid || '', error: String((r && r.error) || 'unknown'), keepTitle: rec.title || '' });
    }
    return r && r.ok ? { ...r, ok: true, title } : (r || { ok: false });
  } catch (e) {
    audit({ action: 'rename-failed', agentId, cid: expectedCid || '', error: String((e && e.message) || e), keepTitle: (getRec() || {}).title || '' });
    return { ok: false };
  }
}

// 0.9.0：后台改名（交付优先）——PENDING_RENAMES、单飞等待、可测试注入。
const PENDING_RENAMES = new Map();
let RENAME_BG_DELAY_MS = 1200;
let renameImplOverride = null;
export function configureBackgroundRenameTest({ delayMs, renameImpl } = {}) {
  if (delayMs !== undefined) RENAME_BG_DELAY_MS = Math.max(0, Number(delayMs) || 0);
  if (renameImpl !== undefined) renameImplOverride = typeof renameImpl === 'function' ? renameImpl : null;
}
export function pendingRenameInfo(agentId) {
  const it = PENDING_RENAMES.get(String(agentId || ''));
  return it ? { pageId: it.pageId, cid: it.cid } : null;
}
export async function waitPendingRename(agentId, { maxWaitMs = 0 } = {}) {
  const item = PENDING_RENAMES.get(String(agentId || ''));
  if (!item) return { waited: false, timedOut: false };
  const p = item.promise.catch(() => {});
  if (Number(maxWaitMs) > 0) {
    let timer = null;
    const timeout = new Promise((resolve) => { timer = setTimeout(() => resolve('timeout'), Math.max(1, Number(maxWaitMs))); });
    const r = await Promise.race([p.then(() => 'done'), timeout]);
    if (timer) clearTimeout(timer);
    if (r === 'timeout') return { waited: true, timedOut: true, pageId: item.pageId, cid: item.cid };
    return { waited: true, timedOut: false, pageId: item.pageId, cid: item.cid };
  }
  await p;
  return { waited: true, timedOut: false, pageId: item.pageId, cid: item.cid };
}
export function scheduleBackgroundRename(agentId, opts = {}) {
  const { ws = '', pageId = '', summary = '', cid = '', currentTitle = '', taskId = '' } = opts || {};
  const page = String(pageId || '');
  const aid = String(agentId || '');
  const clip = (s) => { try { return clipText(String(s || ''), 40).text; } catch { return String(s || '').slice(0, 40); } };
  if (page) {
    try { markRenamePending(page); } catch { /* ignore */ }
    try { touchTab(page, { renamePendingUntil: new Date(Date.now() + 90000).toISOString(), renameStartedAt: new Date().toISOString() }); } catch { /* ignore */ }
    try { markInFlight(page); } catch (e) { auditLog({ action: 'rename-inflight-failed', agentId: aid, pageId: page, error: String((e && e.message) || e).slice(0, 160) }); }
  }
  try { auditLog({ action: 'rename-deferred', agentId: aid, taskId: String(taskId || ''), cid: String(cid || ''), summary: clip(summary), currentTitle: clip(currentTitle) }); } catch { /* ignore */ }
  const impl = renameImplOverride || autoRenameSession;
  let p = null;
  p = (async () => {
    try {
      if (RENAME_BG_DELAY_MS > 0) {
        await new Promise((resolve) => { const t = setTimeout(resolve, RENAME_BG_DELAY_MS); });
      }
      await impl(aid, ws, summary, cid, false, { currentTitle });
    } catch (e) {
      try { auditLog({ action: 'rename-deferred-failed', agentId: aid, taskId: String(taskId || ''), error: String((e && e.message) || e).slice(0, 200) }); } catch { /* ignore */ }
    } finally {
      if (page) {
        try { unmarkRenamePending(page); } catch { /* ignore */ }
        try { touchTab(page, { renamePendingUntil: '', renameStartedAt: '' }); } catch { /* ignore */ }
        try { unmarkInFlight(page); } catch { /* ignore */ }
      }
      try { if (!renameImplOverride) scheduleReclaim('rename-finished'); } catch { /* ignore */ }
      const cur = PENDING_RENAMES.get(aid);
      if (cur && cur.promise === p) PENDING_RENAMES.delete(aid);
    }
  })();
  p.catch(() => {});
  PENDING_RENAMES.set(aid, { promise: p, pageId: page, cid: String(cid || '') });
  return p;
}
export async function dedupDonePending(task, { hasPending, handleDone, attachedResult } = {}) {
  if (!task) return null;
  const pending = typeof hasPending === 'function' ? !!hasPending() : !!hasPending;
  if (!pending) return null;
  if (typeof handleDone === 'function') await handleDone(task);
  const att = typeof attachedResult === 'function' ? await attachedResult(task) : null;
  return att ? { ...att, reuseMode: 'attached' } : null;
}

export async function markAgentDone(agentId, wsUrl, targetId, cid) {
  const rec = listAgentRecords()[agentId];
  if (!rec || !cid) return false;
  const parsed = parseSessionTitle(rec.title || '');
  const body = parsed.body || rec.originalTitle || rec.title || agentId;
  const shared = Object.entries(listAgentRecords()).find(([id, r]) =>
    id !== agentId && r && r.conversationId === cid && !r.done);
  let renamed = false;
  let doneTitle = '';
  let onConversation = false;
  try {
    const url = String(await evaluate(wsUrl, 'location.href', 5) || '');
    onConversation = !!cid && url.includes('/chat/general/' + cid);
  } catch { onConversation = false; }
  if (!shared && onConversation) {
    doneTitle = buildDoneTitle(rec.code, body);
    for (let attempt = 0; attempt < 3 && !renamed; attempt++) {
      try {
        const r = await renameSession(wsUrl, doneTitle, cid);
        renamed = !!(r && r.ok);
        if (!renamed) await new Promise((resolve) => setTimeout(resolve, 1200));
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 1200));
      }
    }
    if (!renamed) {
      try { renamed = await retryTitleIsSame(wsUrl, cid, doneTitle); } catch { /* ignore */ }
    }
  }
  syncChecked(agentId, {
    done: true,
    doneAt: new Date().toISOString(),
    doneTargetId: targetId,
    titleChanged: renamed,
    title: renamed ? doneTitle : rec.title,
    originalTitle: rec.originalTitle || body,
  }, cid);
  auditLog({
    agentId,
    action: shared ? 'mark-done-skipped-shared' : 'mark-done',
    conversationId: cid,
    targetId,
    trigger: 'explicit',
    titleChanged: renamed,
  });
  // grace 到期再触发一次回收，避免 Done 页最长滞留 1 小时。
  try {
    const cfg = readConfig();
    const graceMinutes = Number.isFinite(Number(cfg.doneGraceMinutes)) ? Math.max(0, Number(cfg.doneGraceMinutes)) : 1;
    const graceMs = graceMinutes * 60000;
    const timer = setTimeout(() => { reclaimTabs({ reason: 'done-grace' }).catch(() => {}); }, graceMs + 1000);
    if (timer && typeof timer.unref === 'function') timer.unref();
  } catch { /* ignore */ }
  return true;
}

function readPageUrl(wsUrl) {
  return evaluate(wsUrl, 'location.href', 15).then((v) => String(v || ''));
}

function buildWarnings(agentId) {
  if (agentId === 'default' || agentId === 'stdio') {
    return ['默认 agentId "' + agentId + '" 会与所有未显式指定 agentId 的调用共享会话；建议 glm_new_chat 指定专用 agentId。'];
  }
  return [];
}

function auditLog(event) {
  try {
    const file = path.join(ROOT, 'output', 'agent-audit.log');
    appendJsonLog(file, event, { rootDir: path.join(ROOT, 'output') });
  } catch { /* ignore */ }
}

let titleTestHooks = null;
export function configureTitleTest(hooks) { titleTestHooks = hooks && typeof hooks === 'object' ? hooks : null; }

export async function assertPageWritable(agentId, page, wsUrl) {
  const recs = titleTestHooks && titleTestHooks.records ? titleTestHooks.records : listAgentRecords();
  const rec = recs[agentId] || {};
  const url = titleTestHooks && titleTestHooks.readUrl ? String(await titleTestHooks.readUrl(wsUrl)) : await readPageUrl(wsUrl);
  const parsed = parseChatUrl(url);
  if (parsed.kind === 'foreign' || parsed.kind === 'invalid') {
    throw new Error('当前页面不是 chatglm 网页，已拒绝写入：' + parsed.kind);
  }
  if (rec.conversationId && parsed.cid !== rec.conversationId) {
    throw new Error('页面会话已漂移：记录为 ' + rec.conversationId + '，当前页面为 ' + (parsed.cid || '空白/首页') + '。已拒绝写入。');
  }
  if (!rec.conversationId && !parsed.blank) {
    throw new Error('该 agent 尚未绑定会话，当前标签页不是空白新会话，已拒绝写入以防污染。请 glm_new_chat 新建。');
  }
  if (!rec.conversationId) {
    const pc = await probeUserCount(wsUrl);
    if (!pc.ok) throw new Error('页面未就绪，已拒绝写入，请稍后重试（' + pc.reason + '）。');
    if (pc.count !== 0) {
      throw new Error('该 agent 尚未绑定会话，当前标签页已有消息（users=' + pc.count + '），已拒绝写入。请 glm_new_chat 新建。');
    }
  }
  const ownerByCid = parsed.cid
    ? Object.entries(recs).find(([id, r]) => id !== agentId && r && r.conversationId === parsed.cid)
    : null;
  if (ownerByCid) throw new Error('该会话已绑定 ' + ownerByCid[0] + '，禁止共享 conversationId');
  const ownerByTarget = Object.entries(recs).find(([id, r]) => id !== agentId && r && r.targetId === page.id);
  if (ownerByTarget) throw new Error('该标签页已绑定 ' + ownerByTarget[0] + '，禁止共享 targetId');
  if (rec.title) {
    try {
      const st = titleTestHooks && titleTestHooks.pageStatus
        ? await titleTestHooks.pageStatus(wsUrl)
        : await pageStatus({ wsUrl });
      const pageTitle = String(st && st.sessionTitle || '');
      if (pageTitle) {
        const cidOk = !st.conversationId || String(st.conversationId) === String(parsed.cid || '');
        const a = parseSessionTitle(rec.title);
        const b = parseSessionTitle(pageTitle);
        if (a.code && b.code && (a.code !== b.code || a.body !== b.body)) {
          if (!cidOk || a.code !== b.code) {
            throw new Error('title-drift：台账标题「' + rec.title + '」与页面标题「' + pageTitle + '」不一致且标题来源不可靠，已拒绝写入（同一会话 cid=' + (parsed.cid || '') + '）');
          }
          // URL cid 已校验一致且编号一致；改名超时/用户改名导致台账标题滞后时，以页面当前标题为准自动校正台账，不阻塞任务。
          const pref = String(rec.preferredTitle || '').trim();
          const syncFn = titleTestHooks && titleTestHooks.sync ? titleTestHooks.sync : syncChecked;
          const auditFn = titleTestHooks && titleTestHooks.audit ? titleTestHooks.audit : auditLog;
          auditFn({ agentId, action: 'title-drift-healed', conversationId: rec.conversationId || parsed.cid || '', oldTitle: a.body, pageTitle, preferredTitle: pref });
          try {
            await syncFn(agentId, { title: pageTitle, renamed: true }, rec.conversationId || parsed.cid || '');
            rec.title = pageTitle;
          } catch {
            throw new Error('title-drift：台账标题「' + rec.title + '」与页面标题「' + pageTitle + '」不一致，且台账同步失败，已拒绝写入（同一会话 cid=' + (parsed.cid || '') + '）');
          }
        }
      }
    } catch (e) {
      if (String((e && e.message) || e).startsWith('title-drift')) throw e;
      // 标题读取失败按未校验处理，仍用 cid 守卫。
    }
  }
  return { rec, url, pageCid: parsed.cid, kind: parsed.kind };
}

function mustReserve(agentId, cid, targetId) {
  const r = reserveWrite(agentId, { cid, targetId });
  if (!r || !r.ok) {
    auditLog({ agentId, action: 'reserve-rejected', ...(r || {}) });
    throw new Error('写入认领失败：' + ((r && r.error) || 'unknown') +
      (r && r.owner ? '（占用者 ' + r.owner + '）' : ''));
  }
}

function assertStartedCid(agentId, expectedCid, url) {
  const cid = conversationIdFromUrl(url);
  if (expectedCid && cid !== expectedCid) {
    throw new Error('发送后页面会话发生变化：期望 ' + expectedCid + '，实际 ' + (cid || '空白/首页') + '。已停止等待。');
  }
  if (cid) {
    const owner = Object.entries(listAgentRecords()).find(([id, r]) => id !== agentId && r && r.conversationId === cid);
    if (owner) throw new Error('发送后会话已绑定 ' + owner[0] + '，禁止共享');
  }
  return cid;
}

function assertFinalCid(expectedCid, status) {
  const cid = String((status && status.conversationId) || '');
  if (expectedCid && cid !== expectedCid) {
    throw new Error('回复期间页面会话发生变化：期望 ' + expectedCid + '，实际 ' + (cid || '空白/首页') + '。记录未更新。');
  }
  return cid;
}

export function isNewChatConfirmed(x) {
  if (!x || !x.clicked) return false;
  const users = Number(x.afterUserCount);
  if (x.beforeCid && x.afterCid && x.beforeCid === x.afterCid) return false;
  if (x.beforeCid) return (!!x.afterWasBlank && users === 0) || (!!x.afterCid && x.afterCid !== x.beforeCid);
  return !!x.afterWasBlank && users === 0;
}

function profileFields() {
  const profile = resolveProfile();
  return {
    profileDir: profile.profileDir,
    profileSource: profile.source,
    profileResolvedFrom: profile.resolvedFrom,
  };
}

export const TOOLS = [
  {
    name: 'glm_status',
    description: '查看 chatglm.cn 页面状态：登录态、当前模型、模式、code、conversationId、侧栏；可按 agentId 隔离。' +
      '只读，不会新建标签页。',
    inputSchema: {
      type: 'object',
      properties: {
        agentId: AGENT_SCHEMA,
        withBody: { type: 'boolean', description: '是否附带页面可见文本摘要' },
        taskId: { type: 'string', description: '异步任务编号；传入时只查任务状态/结果，不读页面' },
      },
    },
  },
  {
    name: 'glm_wait',
    description: '等待任务完成并直接取结果（长轮询，插件侧交付通道）：异步提交后调用一次即可，无需高频轮询；终态时自动标记 delivered。',
    inputSchema: {
      type: 'object',
      properties: {
        agentId: AGENT_SCHEMA,
        taskId: { type: 'string', description: '任务编号；异步提交时返回' },
        timeoutSec: { type: 'number', description: '最长等待秒数，默认 120，最大 600' },
      },
    },
  },
  {
    name: 'glm_ask',
    description: '向网页版 GLM-5.4（深度思考）发送提示词，等待完整回复；同一 agentId 复用同一会话。' +
      '只能发送文字，且「文字 + 附件」合计不超过 80K 字符（本服务按 75K 安全线执行）：' +
      'prompt 中不要写本机路径/文件引用（对方看不到本机文件），需要审阅文件请用 glm_review 上传；超长内容请拆分。' +
      '若 agent 绑定的是用户既有会话（external），默认拒绝写入。',
    inputSchema: {
      type: 'object',
      properties: {
        agentId: AGENT_SCHEMA,
        version: VERSION_SCHEMA,
        batch: BATCH_SCHEMA,
        prompt: { type: 'string', description: '要发送的文字提示词；不得包含本机路径，单次合计 ≤ 75,000 字符' },
        title: { type: 'string', description: '可选会话标题（≤30 字符）；不传则发送后按内容摘要命名' },
        done: { type: 'boolean', description: '任务完成时传 true：本轮回复后标记 Done（标题 Done-M/A-xxxx）并触发回收；未完成不要传' },
        async: { type: 'boolean', description: '异步任务：立即返回 taskId，用 glm_status(taskId) 查询结果' },
        promptId: { type: 'string', description: '幂等键；重复提交同一 promptId 不重复发送' },
        force: { type: 'boolean', description: '强制重跑：跳过请求哈希去重/回放（推荐不带 promptId）' },
        timeoutSec: { type: 'number', description: '最长等待秒数，默认 600' },
        allowExternal: { type: 'boolean', description: '显式允许写入用户既有会话（默认 false；自评审禁用）' },
      },
    },
  },
  {
    name: 'glm_review',
    description: '上传本地文件并让 GLM-5.4 深度思考按 instruction 审核；文件与对话绑定到 agentId 的会话。' +
      '文件由本服务实际上传为附件；instruction 只写文字要求，不要写本机路径（对方看不到本机文件）；' +
      '「文字 + 附件」合计不超过 80K 字符（本服务按 75K 安全线执行）。若 agent 是用户既有会话，默认拒绝写入。',
    inputSchema: {
      type: 'object',
      properties: {
        agentId: AGENT_SCHEMA,
        version: VERSION_SCHEMA,
        batch: BATCH_SCHEMA,
        files: { type: 'array', items: { type: 'string' }, description: '本地文件绝对路径或相对项目根路径（由本服务读取并上传）' },
        instruction: { type: 'string', description: '审核要求/问题；只写文字，不得包含本机路径；与附件合计 ≤ 75,000 字符' },
        title: { type: 'string', description: '可选会话标题（≤30 字符）；不传则发送后按内容摘要命名' },
        done: { type: 'boolean', description: '任务完成时传 true：本轮回复后标记 Done（标题 Done-M/A-xxxx）并触发回收；未完成不要传' },
        async: { type: 'boolean', description: '异步任务：立即返回 taskId，用 glm_status(taskId) 查询结果' },
        promptId: { type: 'string', description: '幂等键；重复提交同一 promptId 不重复发送' },
        force: { type: 'boolean', description: '强制重跑：跳过请求哈希去重/回放（推荐不带 promptId）' },
        timeoutSec: { type: 'number', description: '最长等待秒数，默认 900' },
        allowExternal: { type: 'boolean', description: '显式允许写入用户既有会话（默认 false；自评审禁用）' },
      },
    },
  },
  {
    name: 'glm_mark_done',
    description: '显式收尾：把 agent 当前会话标记 Done（标题 Done-M/A-xxxx），记录完成时间并触发标签页回收。' +
      '只允许插件创建的会话（createdBy=mcp）；用户既有会话（external）拒绝改名。已 Done 时幂等返回。',
    inputSchema: {
      type: 'object',
      properties: {
        agentId: AGENT_SCHEMA,
        note: { type: 'string', description: '可选完成说明，写入台账 doneNote' },
      },
    },
  },
  {
    name: 'glm_new_chat',
    description: '为 agentId 新建会话（强制【对话】模式、GLM-5.4 深度），分配/保留 4 位 code，返回 URL 与会话标识。' +
      '无 reason 且当前会话未 Done 时复用当前会话；换话题必须传 reason+task。',
    inputSchema: {
      type: 'object',
      properties: {
        agentId: AGENT_SCHEMA,
        reason: { type: 'string', enum: ['done', 'new-topic', 'user-request'], description: '换会话原因：done=收尾旧会话；new-topic/user-request=归档旧会话不改名' },
        task: { type: 'string', description: '新任务说明（切话题必填，≤30 字符摘要用于命名）' },
        title: { type: 'string', description: '可选会话标题（≤30 字符）；不传则保留临时名，首条内容后命名' },
      },
    },
  },
  {
    name: 'glm_sessions',
    description: '只读列出最近会话与已绑定 agent（code/conversationId/createdBy），可查看侧栏开合状态。不改变页面。',
    inputSchema: {
      type: 'object',
      properties: {
        agentId: AGENT_SCHEMA,
        limit: { type: 'number', description: '最多返回最近会话数，默认 20' },
      },
    },
  },
  {
    name: 'glm_bind_session',
    description: '把 agentId 绑定到一个已有会话标题（会点击侧栏并切换当前选中会话，有副作用）。' +
      '已绑定其他 agent 的会话会被拒绝，不共享 conversationId。',
    inputSchema: {
      type: 'object',
      properties: {
        agentId: AGENT_SCHEMA,
        title: { type: 'string', description: '侧栏会话标题（精确优先，其次包含匹配）' },
        reason: { type: 'string', enum: ['new-topic', 'user-request', 'done', 'reopen'], description: '当前会话未 Done 时切换必须说明原因；reopen=显式撤销 Done 并恢复 M-xxxx' },
      },
    },
  },
  {
    name: 'glm_self_review',
    description: '插件自评审：按项目复用独立自评审会话（plugin-self-review-*），上传文件并裁决；绝不使用或写入业务/用户会话。',
    inputSchema: {
      type: 'object',
      properties: {
        version: VERSION_SCHEMA,
        batch: BATCH_SCHEMA,
        isolate: { type: 'boolean', description: '显式隔离上下文：本次新建临时评审会话，不复用项目+版本会话' },
        files: { type: 'array', items: { type: 'string' }, description: '本地文件绝对路径或相对项目根路径' },
        instruction: { type: 'string', description: '评审要求；只写文字，不得包含本机路径' },
        title: { type: 'string', description: '可选会话标题（≤30 字符）；不传则按内容摘要命名' },
        timeoutSec: { type: 'number', description: '最长等待秒数，默认 900' },
      },
    },
  },
];

const queues = new Map();
const SELF_REVIEW_ACTIVE = new Set();
const LOCAL_TASKS = new Set();
export function localTaskIds() { return [...LOCAL_TASKS]; }
export function configureLocalTaskForTest(taskId, on = true) {
  const id = String(taskId || '');
  if (!id) return;
  if (on) LOCAL_TASKS.add(id); else LOCAL_TASKS.delete(id);
}
export function pageUrlMatchesCid(url, cid) {
  const want = String(cid || '');
  return !!want && conversationIdFromUrl(url) === want;
}

// 0.8.8 全局任务并发闸门（纯逻辑，可离线测试）：最多 maxConcurrent 个同时执行，其余排队。
export function createTaskGate(maxConcurrent = 4) {
  const max = Math.max(1, Number(maxConcurrent) || 4);
  let active = 0;
  const waiters = [];
  return {
    acquire() {
      if (active < max) { active++; return Promise.resolve(); }
      return new Promise((resolve) => waiters.push(resolve));
    },
    tryAcquire() {
      if (active < max) { active++; return true; }
      return false;
    },
    release() {
      active = Math.max(0, active - 1);
      const next = waiters.shift();
      if (next) { active++; next(); }
    },
    stats() { return { active, waiting: waiters.length, max }; },
  };
}

export function taskGateTestAcquire() { return taskGate.tryAcquire(); }
export function taskGateTestRelease() { taskGate.release(); }
export async function acquireGateForRecover(timeoutMs = null) {
  const waitMs = Math.max(1, Number(timeoutMs) || pageQueueTimeoutMs());
  const acquired = taskGate.acquire().then(() => 'got');
  const outcome = await Promise.race([acquired, sleepMs(waitMs).then(() => 'timeout')]);
  if (outcome !== 'got') {
    acquired.then(() => { try { taskGate.release(); } catch { /* ignore */ } }).catch(() => {});
    return false;
  }
  return true;
}

const taskGate = createTaskGate(4);
export function taskGateStats() { return taskGate.stats(); }
const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));

function dedupTtlSec() {
  try {
    const cfg = readConfig();
    const idle = Math.max(1, Number(cfg.idleCloseMinutes ?? cfg.idleTabMinutes) || 3);
    const tick = Math.max(5, Number(cfg.watchdogIntervalSec) || 15);
    const cap = Math.max(0, idle * 60 - 2 * tick);
    const raw = Number(cfg.dedupTtlSec ?? 120);
    return Math.max(0, Math.min(Number.isFinite(raw) ? raw : 120, cap));
  } catch { return 120; }
}

function taskToResult(task, extra = {}) {
  return {
    text: String(task && task.result || ''),
    conversationId: String(task && task.conversationId || ''),
    windowId: Number(task && task.windowId || 0) || 0,
    taskId: String(task && task.taskId || ''),
    status: String(task && task.status || ''),
    phase: String(task && task.phase || ''),
    reused: true,
    ...extra,
  };
}

async function waitTaskTerminal(taskId, timeoutSec) {
  const deadline = Date.now() + Math.max(1, Number(timeoutSec) || 600) * 1000;
  for (;;) {
    const t = getTask(taskId);
    if (!t) return null;
    if (['done', 'failed', 'timeout', 'canceled', 'abandoned'].includes(normalizeTaskStatus(t.status))) return t;
    if (Date.now() >= deadline) return t;
    await sleepMs(500);
  }
}

function taskMeta(task) {
  return task && task.resultMeta && typeof task.resultMeta === 'object' ? task.resultMeta : {};
}

export function pickRegisteredPageForCid(tabs = {}, targets = [], cid = '') {
  const want = String(cid || '');
  if (!want) return null;
  for (const t of targets) {
    if (!t || t.type !== 'page') continue;
    const meta = tabs[t.id];
    if (!meta || meta.reclaimPolicy === 'never') continue;
    if (pageUrlMatchesCid(t.url, want)) return { target: t, meta };
  }
  return null;
}

export async function registeredPageForCid(cid) {
  const want = String(cid || '');
  if (!want) return null;
  const tabs = tabsHealth().tabs || {};
  let list = [];
  try { list = await listTargets(); } catch { return null; }
  return pickRegisteredPageForCid(tabs, list, want);
}

async function probeCount(wsUrl) {
  try {
    const r = await probeUserCount(wsUrl, { retries: 2, perTryTimeoutSec: 2, intervalMs: 200 });
    return r && r.ok ? { ok: true, count: Number(r.count) || 0 } : { ok: false, error: (r && r.reason) || 'probe-failed' };
  } catch (e) { return { ok: false, error: String((e && e.message) || e) }; }
}

async function contextSame(task, agentId) {
  const rec = listAgentRecords()[agentId];
  if (!rec || !rec.conversationId) return { ok: false, reason: 'cid-missing' };
  if (!task || !task.conversationId) return { ok: false, reason: 'task-cid-missing' };
  if (String(rec.conversationId) !== String(task.conversationId)) return { ok: false, reason: 'cid-changed' };
  if (task.contextUnverified || Number(task.conversationUserCount) <= 0) return { ok: false, reason: 'context-unverified' };
  const page = await registeredPageForCid(task.conversationId);
  if (!page) return { ok: false, reason: 'page-missing' };
  const probe = await probeCount(page.target.webSocketDebuggerUrl);
  if (!probe.ok) return { ok: false, reason: 'probe-failed' };
  if (probe.count !== Number(task.conversationUserCount)) return { ok: false, reason: 'context-advanced' };
  return { ok: true, page };
}

async function replayTask(task, ctx = null) {
  const check = ctx || await contextSame(task, task.agentId);
  if (!check.ok || !check.page) return null;
  const windowId = Number(check.page.meta.windowId || 0) || await getWindowForTarget(check.page.target.id) || 0;
  return {
    text: String(task.result || ''),
    conversationId: String(task.conversationId || ''),
    windowId,
    pageReclaimed: false,
    reused: true,
    reuseMode: 'cached',
    taskId: String(task.taskId),
    status: 'done',
    phase: 'replied',
    ...taskMeta(task),
  };
}

async function attachedResult(task) {
  const page = await registeredPageForCid(task.conversationId);
  const windowId = page ? (Number(page.meta.windowId || 0) || await getWindowForTarget(page.target.id) || 0) : 0;
  return {
    text: String(task.result || ''),
    conversationId: String(task.conversationId || ''),
    windowId: windowId || null,
    pageReclaimed: !page,
    reused: true,
    reuseMode: 'attached',
    taskId: String(task.taskId),
    status: 'done',
    phase: 'replied',
    ...taskMeta(task),
  };
}

async function claimAndApplyDone(task) {
  if (!task || !task.taskId) return;
  const nonce = process.pid + '-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8);
  if (!await claimDoneApply(task.taskId, nonce)) return; // 他人持有有效 claim：静默跳过
  const timer = setInterval(() => {
    renewDoneClaim(task.taskId, nonce).catch(() => {});
  }, 20000);
  if (timer.unref) timer.unref();
  try {
    await callTool('glm_mark_done', { agentId: task.agentId, note: 'dedup-done-requested' });
    await clearDoneClaim(task.taskId, nonce);
  } catch (e) {
    await clearDoneClaim(task.taskId, nonce);
    await markDoneWarning(task.taskId, String((e && e.message) || e)).catch(() => {});
  } finally {
    clearInterval(timer);
  }
}

export async function verifyRequestFiles(task) {
  const wanted = Array.isArray(task.requestFiles) ? task.requestFiles : [];
  if (!wanted.length) return true;
  const files = Array.isArray(task.files) ? task.files : [];
  const key = (x) => x.name + '|' + x.size + '|' + x.sha256;
  const repairs = Array.isArray(task.inputRepairs) ? task.inputRepairs.slice() : [];
  try {
    const current = files.map((f) => {
      const d = fileContentDigest(f);
      return { name: d.name, size: d.size, sha256: d.sha256 };
    });
    if (wanted.map(key).sort().join(';') === current.map(key).sort().join(';')) return true;
    // 0.8.10-fixed：文件内容变化不退回，按当前内容继续并留痕。
    repairs.push({ field: 'files', action: 'content-updated', detail: '文件在入队后发生变化，按当前内容发送' });
    await updateTask(task.taskId, { requestFiles: current, inputRepairs: repairs });
    return true;
  } catch { /* fall through：逐文件剔除 */ }
  const kept = [];
  for (const f of files) {
    try { fileContentDigest(f); kept.push(f); } catch { /* dropped */ }
  }
  if (kept.length !== files.length) {
    repairs.push({ field: 'files', action: 'unreadable-dropped', detail: '运行中不可读文件已剔除' });
    await updateTask(task.taskId, { files: kept, inputRepairs: repairs });
  }
  if (kept.length) return true;
  const text = String(task.prompt || task.instruction || '').trim();
  if (text) return true;
  await finalizeTask(task.taskId, 'failed', '', 'no-content');
  return false;
}

export async function resumeDoneApplies() {
  const out = [];
  const tasks = Object.values(readTasks().tasks || {}).filter((t) => t && normalizeTaskStatus(t.status) === 'done' && t.doneRequested);
  for (const t of tasks) {
    const claim = t.doneApplyClaim && typeof t.doneApplyClaim === 'object' ? t.doneApplyClaim : null;
    const at = claim ? Date.parse(claim.at || '') || 0 : 0;
    if (claim && claim.nonce && Date.now() - at < 60000) continue;
    await claimAndApplyDone(t);
    out.push(t.taskId);
  }
  return out;
}

// P2-3：最终给终态后，若任务请求 done:true 则落 Done（worker 不在时由补偿路径处理）。
export async function finalizeAndDone(taskId, payload, reason) {
  const out = await finalizeTask(taskId, 'done', payload, reason);
  if (out && out.ok && out.doneRequested) {
    try { await claimAndApplyDone(out); } catch (e) { try { await markDoneWarning(taskId, String((e && e.message) || e)); } catch { /* ignore */ } }
  }
  return out;
}

async function finishTask(task, result) {  const cid = String(result && result.conversationId || '');
  const uc = Number(result && result.userMsgCount);
  const hasUc = Number.isInteger(uc) && uc >= 0;
  const page = !hasUc && cid ? await registeredPageForCid(cid) : null;
  let count = hasUc ? uc : 0;
  let unverified = !hasUc;
  if (!hasUc && page) {
    const a = await probeCount(page.target.webSocketDebuggerUrl);
    await sleepMs(300);
    const b = await probeCount(page.target.webSocketDebuggerUrl);
    if (a.ok && b.ok && a.count === b.count) { count = a.count; unverified = false; }
  }
  const meta = {
    url: String((result && result.url) || ''),
    title: String((result && result.title) || ''),
    code: String((result && result.code) || ''),
    model: String((result && result.model) || ''),
    elapsedSec: Number(result && result.elapsedSec) || 0,
    warnings: Array.isArray(result && result.warnings) ? result.warnings : [],
  };
  const done = await completeTask(task.taskId, {
    result: String(result && result.text || ''),
    conversationId: cid,
    windowId: Number(result && result.windowId || 0) || 0,
    resultMeta: meta,
    conversationUserCount: count,
    contextUnverified: unverified,
    error: '',
  });
  if (done && done.needsDone) await claimAndApplyDone(done.task || { ...task, ...done.task });
  return done && done.task ? done.task : null;
}

// 0.8.9：排队在 queued 态完成，拿到页与 gate 后才 running。
function pageQueueTimeoutMs() {
  try {
    const n = Number(readConfig().pageQueueTimeoutSec) || 120;
    return Math.max(10000, n * 1000);
  } catch { return 120000; }
}

function preAllocationNeeded(agentId, merged) {
  const rec = listAgentRecords()[agentId];
  // 0.8.10-fixed：新 agent 直接由 resolveTaskSession 建唯一页，避免“预建页 + 分配再建页”双页。
  if (!rec) return true;
  if (rec.createdBy === 'external' && !merged.allowExternal) return true;
  if (rec.done) return true;
  if (rec.version && merged.version && String(rec.version) !== String(merged.version)) return true;
  return false;
}

let lastSpareRelease = 0;
async function preparePageForTask(task, agentId, timeoutMs = null) {
  await ensureChromeReady();
  const deadline = Date.now() + (timeoutMs == null ? pageQueueTimeoutMs() : timeoutMs);
  for (;;) {
    const cur = getTask(task.taskId);
    if (!cur || normalizeTaskStatus(cur.status) !== 'queued') return { ok: false, reason: 'canceled' };
    try {
      await ensureAgentPage(agentId, { create: true });
      try { await dedupeAgentTabs(agentId); } catch { /* ignore */ }
      return { ok: true };
    } catch (e) {
      const msg = String((e && e.message) || e);
      if (/page-budget-full|window-full/.test(msg)) {
        if (Date.now() - lastSpareRelease > 10000) {
          lastSpareRelease = Date.now();
          try { await releaseIdleSpare(); } catch { /* ignore */ }
        }
        if (Date.now() >= deadline) {
          return { ok: false, reason: /window-full/.test(msg) ? 'window-full' : 'page-budget-timeout' };
        }
        await sleepMs(1000);
        continue;
      }
      throw e;
    }
  }
}

// 0.8.10-fixed：新 agent 也先等页容量（最多 pageQueueTimeoutSec），避免页满时立即失败。
async function waitForPageCapacity(task, timeoutMs = null) {
  const deadline = Date.now() + (timeoutMs == null ? pageQueueTimeoutMs() : timeoutMs);
  const cfg = readConfig();
  const cap = Math.max(1, Math.min(Number(cfg.maxChatTabsPerWindow) || 6, Number(cfg.pageBudgetMax) || 6));
  for (;;) {
    const cur = getTask(task.taskId);
    if (!cur || normalizeTaskStatus(cur.status) !== 'queued') return { ok: false, reason: 'canceled' };
    let managed = 0;
    try {
      const tabs = tabsHealth().tabs || {};
      managed = Object.values(tabs).filter((t) => t && t.purpose !== 'anchor' && t.reclaimPolicy !== 'never').length;
    } catch { /* ignore */ }
    if (managed < cap) return { ok: true };
    if (Date.now() - lastSpareRelease > 10000) {
      lastSpareRelease = Date.now();
      try { await releaseIdleSpare(); } catch { /* ignore */ }
    }
    if (Date.now() >= deadline) return { ok: false, reason: 'page-budget-timeout' };
    await sleepMs(1000);
  }
}

async function acquireGateWithDeadline(task, timeoutMs = null) {
  const deadline = Date.now() + (timeoutMs == null ? pageQueueTimeoutMs() : timeoutMs);
  const cur = getTask(task.taskId);
  if (!cur || normalizeTaskStatus(cur.status) !== 'queued') return { ok: false, reason: 'canceled' };
  const waitMs = Math.max(0, deadline - Date.now());
  const acquired = taskGate.acquire().then(() => 'got');
  const timer = new Promise((resolve) => setTimeout(() => resolve('timeout'), waitMs));
  const outcome = await Promise.race([acquired, timer]);
  if (outcome === 'got') {
    const now = getTask(task.taskId);
    if (!now || normalizeTaskStatus(now.status) !== 'queued') { taskGate.release(); return { ok: false, reason: 'canceled' }; }
    return { ok: true };
  }
  acquired.then(() => { taskGate.release(); }).catch(() => {});
  return { ok: false, reason: 'concurrency-timeout' };
}

function terminalTaskPatch(reason) {
  if (reason === 'window-full') return { status: 'failed', phase: 'failed', reason: 'window-full', error: 'window-full：页预算/窗口无空位' };
  if (reason === 'page-budget-timeout') return { status: 'timeout', phase: 'timeout', deliveryState: 'expired', reason: 'page-budget-timeout', error: '页预算排队超时' };
  if (reason === 'concurrency-timeout') return { status: 'timeout', phase: 'timeout', deliveryState: 'expired', reason: 'concurrency-timeout', error: '并发闸门排队超时' };
  return null;
}

function startTaskHeartbeat(taskId, everyMs = 15000) {
  let timer = null;
  const stop = () => { try { clearInterval(timer); } catch { /* ignore */ } };
  timer = setInterval(async () => {
    try {
      const t = getTask(taskId);
      if (!t || normalizeTaskStatus(t.status) !== 'running') { stop(); return; }
      const hbAge = heartbeatAgeSec(t);
      const runAge = t.startedAt ? Math.round((Date.now() - Date.parse(t.startedAt)) / 1000) : taskAgeSec(t);
      const maxRun = Math.max(60, Number(readConfig().maxRunSec) || Math.max(60, (Number(readConfig().taskMaxTtlSec) || 3600) - 85));
      if (hbAge >= 360) {
        stop();
        await updateTask(taskId, { status: 'timeout', phase: 'timeout', deliveryState: 'expired', reason: 'hung-timeout', error: 'hung-timeout：心跳超过 360 秒' });
        return;
      }
      if (runAge >= maxRun) {
        stop();
        await updateTask(taskId, { status: 'timeout', phase: 'timeout', deliveryState: 'expired', reason: 'run-limit', error: 'run-limit：超过 ' + maxRun + ' 秒' });
        return;
      }
      await touchTask(taskId);
    } catch { /* ignore */ }
  }, Math.max(5000, Number(everyMs) || 15000));
  if (timer && typeof timer.unref === 'function') timer.unref();
  return stop;
}

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

function isTransientError(e) {
  const s = String(e && e.message ? e.message : e);
  return /Wait|ECONNREFUSED|ECONNRESET|WebSocket|timeout|超时|connect/i.test(s);
}

async function withRetry(fn, attempts = 5) {
  let last;
  for (let i = 0; i < attempts; i++) {
    try { return await fn(); } catch (e) {
      last = e;
      if (!isTransientError(e)) throw e;
      await sleep(1000);
    }
  }
  throw last;
}

function enqueue(agentId, fn) {
  const prev = queues.get(agentId) || Promise.resolve();
  const next = prev.then(fn, fn);
  queues.set(agentId, next.catch(() => {}));
  return next;
}

// 0.8.8：会话名称规则（脚本硬校验）：M/A/T-4位编号 + 空格 + 名称，总长 ≤30。
const SESSION_TITLE_RE = /^(M|A|T)-\d{4,5} \S(?:.*\S)?$/;
function assertSessionTitle(title, code = '') {
  const t = sanitizeTitle(title, code);
  if (!t.title) return '';
  const want = String(code || '').match(/^(M|A|T)-\d{4,5}$/);
  if (/^(M|A|T)-\d{4,5}\s+/.test(t.title)) {
    if (want && t.title.startsWith(code + ' ')) return t.title;
    return '';
  }
  const prefix = want ? code + ' ' : '';
  if (prefix && (prefix + t.title).length > 30) return '';
  return t.title.length > 30 ? '' : t.title;
}

export function normalizeAgentId(raw) {
  return sanitizeAgentId(raw).agentId;
}

function checkAgentLimit(agentId) {
  const cfg = readConfig();
  const max = Number(cfg.maxAgents ?? 0);
  if (!(max > 0)) return;
  const agents = listAgents();
  const business = Object.keys(agents).filter((id) => !/^plugin-self-review-/.test(id) && !/^plugin-review-/.test(id));
  if (!agents[agentId] && business.length >= max) {
    auditLog({ agentId, action: 'agent-limit-warning', count: business.length, max, note: '不拒绝，任务仍进队列' });
  }
}

function recFields(agentId) {
  const rec = listAgentRecords()[agentId] || {};
  return {
    code: rec.code || '',
    conversationId: rec.conversationId || '',
    sessionTitle: rec.title || '',
    createdBy: rec.createdBy || 'external',
    renamed: !!rec.renamed,
  };
}

// 0.8.8 收尾治理：列出所有未 Done 的正式 M/A 会话，供 status/sessions 提醒。
// 只统计插件创建的会话（createdBy=mcp）；external 用户会话不允许插件改名，不进入统计。
export function pendingDoneRecords() {
  const out = [];
  for (const [agentId, rec] of Object.entries(listAgentRecords())) {
    if (!rec || rec.done) continue;
    const kind = String(rec.kind || '');
    if (kind !== 'mission' && kind !== 'attack') continue;
    const title = String(rec.title || '');
    const parsed = parseSessionTitle(title);
    const code = String(parsed.code || rec.code || '');
    const binding = (rec.bindings || []).find((b) => b && b.cid === rec.conversationId);
    const createdBy = (binding && binding.createdBy) || rec.createdBy || 'external';
    if (createdBy !== 'mcp') continue;
    const last = Date.parse(rec.lastUsedAt || rec.updatedAt || '') || 0;
    const ageMinutes = last ? Math.max(0, Math.floor((Date.now() - last) / 60000)) : null;
    out.push({
      agentId,
      code,
      title,
      task: rec.task || '',
      conversationId: rec.conversationId || '',
      lastUsedAt: rec.lastUsedAt || '',
      createdBy,
      ageMinutes,
      historical: ageMinutes !== null && ageMinutes >= 24 * 60,
    });
  }
  return out;
}

function closeoutFields(agentId) {
  const rec = listAgentRecords()[agentId] || {};
  const pending = pendingDoneRecords();
  return {
    done: !!rec.done,
    doneState: rec.done ? 'done' : 'active',
    doneHint: rec.done ? '' : '任务完成后必须传 done:true，或调用 glm_mark_done 收尾；未 Done 会持续占用标签页。',
    pendingDoneCount: pending.length,
    pendingDoneHistoricalCount: pending.filter((x) => x.historical).length,
  };
}

function pendingDoneFields() {
  const list = pendingDoneRecords();
  return {
    pendingDone: list,
    pendingDoneCount: list.length,
    pendingDoneHistoricalCount: list.filter((x) => x.historical).length,
  };
}

function syncChecked(agentId, patch, expectedCid) {
  const expected = expectedCid && typeof expectedCid === 'object' ? expectedCid.expectedCid : expectedCid;
  const r = syncAgentSession(agentId, patch, { expectedCid: expected });
  if (r && r.conflict) throw new Error('会话记录冲突：' + (r.current || ''));
  return r;
}

export async function callTool(name, args) {
  const agentId = normalizeAgentId(args.agentId);
  const preRec = listAgentRecords()[agentId] || {};
  if ((name === 'glm_ask' || name === 'glm_review') && args.title) {
    args.title = assertSessionTitle(args.title, preRec.code);
  }
  // 0.8.10：Done/external 由 resolveTaskSession 自动归档/新建；这里不再提前拒绝。
  if ((name === 'glm_ask' || name === 'glm_review') && preRec.createdBy === 'external' && args.title) {
    // 用户会话不改名：忽略 title 参数，保留原标题。
    args.title = '';
  }
  if (name !== 'glm_status' && name !== 'glm_self_review') checkAgentLimit(agentId);

  if (name === 'glm_ask') {
    args.prompt = assertDeliveryBudget(assertTextOnly(args.prompt, 'prompt'), 'prompt');
  }
  if (name === 'glm_review' || name === 'glm_self_review') {
    args.instruction = assertDeliveryBudget(assertTextOnly(args.instruction, 'instruction'), 'instruction');
  }

  if (name === 'glm_sessions') {
    // 本地字段先算：Chrome 离线时也要能回答“有什么 agent/登记了什么”。
    const tabHealth = tabsHealth();
    const agents = Object.entries(listAgentRecords()).map(([id, rec]) => ({
      agentId: id,
      code: rec.code,
      conversationId: rec.conversationId,
      targetId: rec.targetId || '',
      windowId: Number(rec.windowId || (tabHealth.tabs[rec.targetId] || {}).windowId || 0) || 0,
      title: rec.title,
      kind: rec.kind || '',
      createdBy: rec.createdBy,
      done: !!rec.done,
      lastUsedAt: rec.lastUsedAt || '',
      ageDays: ageDaysOf(rec),
      stale: staleOf(rec),
      targetAlive: !!(rec.targetId && tabHealth.tabs[rec.targetId]),
    }));
    let page = null;
    let sessions = [];
    let sidebarOpen = false;
    let chromeReady = false;
    let chromeError = '';
    let rwS = { waited: false, timedOut: false };
    try {
      if (SESSIONS_LOCAL_ONLY) throw new Error('chrome unavailable (test)');
      rwS = await waitPendingRename(agentId, { maxWaitMs: 5000 });
      if (rwS.timedOut) throw new Error('rename-pending-timeout');
      await ensureChromeReady();
      page = await ensureAgentPage(agentId, { create: false, readOnly: true });
      if (!page) {
        const list = await listTargets();
        page = list.find((t) => t.type === 'page' && /chatglm\.cn/i.test(t.url || '')) || null;
      }
      chromeReady = true;
      if (page) {
        const side = await listSidebarSessions(page.webSocketDebuggerUrl);
        sessions = side.sessions
          .slice(0, Math.max(1, Number(args.limit) || 20))
          .map((s) => ({ ...s, ...parseSessionTitle(s.title) }));
        sidebarOpen = side.sidebarOpen;
      }
    } catch (e) {
      chromeReady = false;
      chromeError = String((e && e.message) || e);
    }
    return {
      agentId,
      targetId: page ? page.id : null,
      ...(rwS.timedOut ? { renamePending: true, timedOut: true, waitedMs: 5000 } : {}),
      sessions,
      sidebarOpen,
      chromeReady,
      chromeError,
      serverVersion: readServerVersion(),
      toolsetVersion: readServerVersion(),
      toolCount: TOOLS.length,
      tabs: { managed: Object.keys(tabHealth.tabs || {}).length, corrupt: !!tabHealth.corrupt },
      managedTabs: Object.keys(tabHealth.tabs || {}).length,
      windowCount: new Set(Object.values(tabHealth.tabs || {}).map((t) => Number(t && t.windowId) || 0).filter(Boolean)).size,
      activeAgents: agents.filter((a) => a && !a.done).map((a) => ({ agentId: a.agentId, conversationId: a.conversationId, title: a.title, windowId: a.windowId })),
      agents,
      ...pendingDoneFields(),
    };
  }

  if (name === 'glm_bind_session') {
    const title = String(args.title || '').trim();
    if (!title) throw new Error('缺少 title');
    const curRec = listAgentRecords()[agentId] || {};
    if (curRec.conversationId && !curRec.done && !String(args.reason || '').trim()) {
      throw new Error('active-exists：当前会话仍在进行；切换请传 reason=new-topic/user-request/done');
    }
    await waitPendingRename(agentId);
    await ensureChromeReady();
    const recs = listAgentRecords();
    const targetNorm = parseSessionTitle(title);
    const preConflict = Object.entries(recs).find(([id, rec]) => {
      if (id === agentId || !rec || !rec.title) return false;
      const n = parseSessionTitle(rec.title);
      if (targetNorm.code && n.code) return n.code === targetNorm.code && n.body === targetNorm.body;
      return rec.title === title;
    });
    if (preConflict) throw new Error(`会话「${title}」已绑定 ${preConflict[0]}，禁止共享`);
    const page = await ensureAgentPage(agentId, { create: true });
    const ws = page.webSocketDebuggerUrl;
    let r = null;
    for (let i = 0; i < 3; i++) {
      r = await bindSidebarSession(ws, title);
      if (r && r.ok) break;
      if (!r || r.error !== 'not-found') break;
      await sleep(700);
    }
    if (!r || !r.ok) {
      const extra = r && r.candidates ? '：' + r.candidates.join(' / ') : '';
      throw new Error(r && r.error === 'ambiguous' ? '会话标题不唯一' + extra : '未找到会话：' + title);
    }
    const cid = conversationIdFromUrl(r.url);
    if (!cid) throw new Error('绑定未进入会话：页面未生成 conversationId，已拒绝记录');
    const conflict = Object.entries(recs).find(([id, rec]) => id !== agentId && cid && rec.conversationId === cid);
    if (conflict) throw new Error(`该会话已绑定 ${conflict[0]}，禁止共享 conversationId`);
    const boundTitle = r.title || title;
    const boundNorm = parseSessionTitle(boundTitle);
    const prevBinding = (curRec.bindings || []).find((b) => b && b.cid === cid);
    const createdBy = prevBinding && prevBinding.createdBy === 'mcp' ? 'mcp' : 'external';
    if (boundNorm.done && createdBy === 'external') {
      throw new Error('external-done-title：用户会话标题仍是 Done-，请告知用户本人在侧栏改名后再绑定，或使用专用会话');
    }
    const reopen = String(args.reason || '') === 'reopen';
    const keepDone = !!boundNorm.done && createdBy === 'mcp' && !reopen;
    syncChecked(agentId, {
      url: r.url,
      title: boundTitle,
      createdBy,
      renamed: true,
      done: keepDone,
      doneAt: keepDone ? String((prevBinding && prevBinding.doneAt) || new Date().toISOString()) : '',
      doneNote: keepDone ? String((prevBinding && prevBinding.doneNote) || '') : '',
      doneTargetId: keepDone ? page.id : '',
      lastUsedAt: new Date().toISOString(),
    });
    let activeTitle = boundTitle;
    if (keepDone) {
      try { syncChecked(agentId, { originalTitle: boundNorm.body || title }, cid); } catch { /* ignore */ }
    } else if (boundNorm.done && createdBy === 'mcp') {
      const rec = listAgentRecords()[agentId];
      const restoreBody = boundNorm.body || rec.originalTitle || title;
      activeTitle = buildSessionTitle(rec.code, restoreBody);
      try {
        const rr = await renameSession(ws, activeTitle, cid);
        if (rr && rr.ok) {
          syncChecked(agentId, { title: activeTitle, originalTitle: restoreBody }, cid);
        }
      } catch { /* 恢复标题失败不阻断绑定 */ }
    }
    auditLog({ agentId, action: 'bind', conversationId: cid, title: activeTitle, keptDone: keepDone, reopened: reopen });
    return {
      agentId,
      targetId: page.id,
      conversationId: cid,
      title: activeTitle,
      createdBy,
      wasDone: !!boundNorm.done,
      keptDone: keepDone,
      reopened: !!(boundNorm.done && createdBy === 'mcp' && reopen),
      resumed: !!(boundNorm.done && createdBy === 'mcp' && reopen),
      ...closeoutFields(agentId),
    };
  }

  if (name === 'glm_wait') {
    const taskId = String(args.taskId || '').trim();
    if (!taskId) return { ok: false, errorCode: 'task-required', agentId, hint: 'glm_wait 需要 taskId；先用 glm_ask/glm_review 异步提交获取' };
    const maxWait = Math.min(600, Math.max(0, Number(args.timeoutSec) || 120));
    const deadline = Date.now() + maxWait * 1000;
    const startedAt = Date.now();
    let task = getTask(taskId);
    if (!task) {
      const cached = getCachedTaskResult(taskId, { ttlSec: Math.max(60, Number(readConfig().taskResultCacheSec) || 900) });
      if (cached) {
        const hit = markCachedDelivered(taskId) || cached;
        return {
          ok: true, taskId, agentId: cached.agentId || agentId, status: cached.status || 'done',
          phase: cached.phase || 'replied', errorCode: '', deliveryState: hit.deliveryState || 'delivered',
          deliveredAt: hit.deliveredAt || '', result: String(cached.result || ''), terminal: true, timedOut: false, waitedSec: 0, fromCache: true,
        };
      }
      return { ok: false, errorCode: 'task-not-found', taskId };
    }
    while (task && !['done', 'failed', 'timeout', 'canceled', 'abandoned'].includes(normalizeTaskStatus(task.status)) && Date.now() < deadline) {
      await sleepMs(1000);
      task = getTask(taskId);
    }
    if (!task) return { ok: false, errorCode: 'task-not-found', taskId };
    const terminal = ['done', 'failed', 'timeout', 'canceled', 'abandoned'].includes(normalizeTaskStatus(task.status));
    if (terminal && String(task.result || '').trim()) {
      try { await markTaskDelivered(taskId, 'wait'); task = getTask(taskId) || task; } catch { /* ignore */ }
    }
    return {
      ok: true,
      taskId,
      agentId: task.agentId,
      status: task.status,
      phase: task.phase,
      errorCode: task.errorCode || '',
      deliveryState: task.deliveryState,
      result: String(task.result || ''),
      terminal,
      timedOut: !terminal,
      waitedSec: Math.round((Date.now() - startedAt) / 1000),
    };
  }

  if (name === 'glm_status') {
    if (args.taskId) {
      let task = getTask(args.taskId);
      if (!task) {
        const cached = getCachedTaskResult(String(args.taskId), { ttlSec: Math.max(60, Number(readConfig().taskResultCacheSec) || 900) });
        if (cached) {
          return {
            agentId, task: { ...cached, deliveryState: cached.deliveryState || 'available', terminal: true }, taskId: String(args.taskId),
            state: 'done', ageSec: 0, heartbeatAgeSec: 0, fromCache: true,
          };
        }
      }
      return task
        ? { agentId, task, taskId: task.taskId, state: displayTaskState(task), ageSec: taskAgeSec(task), heartbeatAgeSec: heartbeatAgeSec(task) }
        : { agentId, task: null, error: 'task-not-found', taskId: String(args.taskId) };
    }
    let page = null;
    let chromeReady = false;
    let chromeError = '';
    const rwStatus = await waitPendingRename(agentId, { maxWaitMs: 5000 });
    const rwStatusFields = rwStatus.timedOut ? { renamePending: true, timedOut: true, waitedMs: 5000 } : {};
    try {
      await listTargets();
      chromeReady = true;
    } catch (e) {
      chromeReady = false;
      chromeError = String((e && e.message) || e);
    }
    if (chromeReady) {
      // Chrome 可用但页面崩溃/登记失败：保留错误语义，向上抛（R-09）。
      page = await ensureAgentPage(agentId, { create: false, readOnly: true });
      if (!page) {
        try {
          const list = await listTargets();
          page = list.find((t) => t.type === 'page' && /^https?:\/\/(www\.)?chatglm\.cn\//i.test(String(t.url || ''))) || null;
          if (page) page.borrowed = true;
        } catch { page = null; }
      }
    }
    const recRaw = listAgentRecords()[agentId] || {};
    const latestTaskRaw = latestTaskForAgent(agentId);
    const latestTask = latestTaskRaw ? {
      taskId: latestTaskRaw.taskId,
      status: latestTaskRaw.status,
      phase: latestTaskRaw.phase,
      result: latestTaskRaw.result || '',
      updatedAt: latestTaskRaw.updatedAt || '',
    } : null;
    const cacheTtlSec = Math.max(60, Number(readConfig().taskResultCacheSec) || 900);
    const cached = listCachedResults({ agentId, ttlSec: cacheTtlSec, limit: 20 });
    const recentSource = cached.length ? cached : recentTaskResults({ agentId, maxAgeSec: cacheTtlSec, limit: 20 });
    const recentResults = recentSource.map((t) => ({
      taskId: t.taskId,
      status: t.status,
      phase: t.phase,
      updatedAt: t.updatedAt || '',
      ageSec: t.updatedAt ? Math.max(0, Math.round((Date.now() - Date.parse(t.updatedAt)) / 1000)) : 0,
      result: t.result || '',
    }));
    const resultCache = { ...cacheInfo(), ttlSec: cacheTtlSec, source: cached.length ? 'cache' : 'ledger' };
    const tabHealth = tabsHealth();
    const managedTabs = Object.keys(tabHealth.tabs || {}).length;
    const tabsInconsistent = !!recRaw.targetId && !tabHealth.tabs[recRaw.targetId];
    let unmanagedTabs = 0;
    try {
      const list = await listTargets();
      unmanagedTabs = list.filter((t) => t.type === 'page' && /chatglm\.cn/i.test(t.url || '') && !(tabHealth.tabs || {})[t.id]).length;
    } catch { unmanagedTabs = 0; }
    if (!page) {
      const noPage = noPageStatusFields(chromeReady, chromeError, readAgentReclaimAt(agentId));
      return {
        agentId,
        targetId: null,
        ...noPage,
        ...rwStatusFields,
        serverVersion: readServerVersion(),
        toolsetVersion: readServerVersion(),
        toolCount: TOOLS.length,
        windowId: Number(recRaw.windowId || 0) || 0,
        ...recFields(agentId),
        done: !!recRaw.done,
        lastUsedAt: recRaw.lastUsedAt || '',
        ageDays: ageDaysOf(recRaw),
        stale: staleOf(recRaw),
        targetAlive: await targetAliveOf(recRaw.targetId),
        managedTabs,
        unmanagedTabs,
        tabsInconsistent,
        windowCount: new Set(Object.values(tabHealth.tabs || {}).map((t) => Number(t && t.windowId) || 0).filter(Boolean)).size,
        task: recRaw.task || '',
        latestTask,
        recentResults,
        cacheTtlSec,
        resultCache,
        activeBinding: (recRaw.bindings || []).find((b) => b && (b.status === 'active' || b.status === 'done')) || null,
        bindingsTotal: (recRaw.bindings || []).length,
        evictDeferred: !!recRaw.evictDeferred,
        warnings: buildWarnings(agentId),
        ...pendingDoneFields(),
        canonicalReviewAgents: reviewReuseMode() === 'agent' ? [] : Object.keys(listAgentRecords()).filter((id) => /^plugin-review-/.test(id)).slice(0, 8),
      };
    }
    const status = await withRetry(() => pageStatus({ wsUrl: page.webSocketDebuggerUrl, withBody: !!args.withBody }), 5);
    const rec = recFields(agentId);
    const pageCid = String(status.conversationId || '');
    const drift = !!rec.conversationId && pageCid !== rec.conversationId;
    return {
      agentId,
      targetId: page.id,
      windowId: Number((tabHealth.tabs[page.id] || {}).windowId || recRaw.windowId || 0) || 0,
      ...rwStatusFields,
      ...status,
      ...rec,
      serverVersion: readServerVersion(),
      toolsetVersion: readServerVersion(),
      toolCount: TOOLS.length,
      done: !!recRaw.done,
      lastUsedAt: recRaw.lastUsedAt || '',
      ageDays: ageDaysOf(recRaw),
      stale: staleOf(recRaw),
      targetAlive: true,
      managedTabs,
      unmanagedTabs,
      tabsInconsistent,
      chromeReady: true,
      chromeError: '',
      windowCount: new Set(Object.values(tabHealth.tabs || {}).map((t) => Number(t && t.windowId) || 0).filter(Boolean)).size,
      sessionTitle: status.sessionTitle || rec.sessionTitle,
      pageConversationId: pageCid,
      recordConversationId: rec.conversationId,
      drift,
      task: recRaw.task || '',
      latestTask,
      recentResults,
      cacheTtlSec,
      resultCache,
      activeBinding: (recRaw.bindings || []).find((b) => b && (b.status === 'active' || b.status === 'done')) || null,
      bindingsTotal: (recRaw.bindings || []).length,
      evictDeferred: !!recRaw.evictDeferred,
      ...pendingDoneFields(),
      warnings: [
        ...buildWarnings(agentId),
        ...(drift ? ['页面与记录会话不一致；写入会被拒绝，请 glm_new_chat 或恢复标签页'] : []),
        ...(tabsInconsistent ? ['记录指向的标签页不在 tabs.json 登记表；可能已被回收或登记表损坏'] : []),
      ],
      ...profileFields(),
    };
  }

  if (name === 'glm_self_review') {
    const hasFiles = Array.isArray(args.files) && args.files.length > 0;
    if (!args.instruction) throw new Error('缺少 instruction');
    const ctx = normalizeContext(args);
    const mode = String(readConfig().selfReviewReuse || 'project').toLowerCase();
    const isolate = !!args.isolate || mode === 'new';
    const reuse = !isolate;
    const selfAgent = selfReviewAgentId(args.files || [], ctx.version, isolate);
    if (SELF_REVIEW_ACTIVE.has(selfAgent)) {
      throw new Error('agent-busy：同一自评审会话已有任务执行中，请等待完成或传 isolate:true');
    }
    SELF_REVIEW_ACTIVE.add(selfAgent);
    const resumeId = String(args.resumeTaskId || '').trim();
    let selfTask = null;
    if (resumeId) {
      selfTask = await updateTask(resumeId, { status: 'queued', phase: 'queued', reason: 'resume', error: '' });
      if (!selfTask) throw new Error('resume-task-not-found');
      selfTask = await updateTask(resumeId, { status: 'running', phase: 'running', attempt: Number(args.attempt || selfTask.attempt || 1) });
    } else {
      selfTask = await createTask({
        agentId: selfAgent,
        kind: 'self-review',
        version: ctx.version,
        batch: ctx.batch,
        title: String(args.title || ''),
        instruction: String(args.instruction || ''),
        files: args.files || [],
        status: 'running',
        phase: 'running',
      });
    }
    const stopHeartbeat = startTaskHeartbeat(selfTask.taskId);
    LOCAL_TASKS.add(selfTask.taskId);
    auditLog({ agentId: selfAgent, action: 'self-review-context', version: ctx.version, batch: ctx.batch, isolate, at: new Date().toISOString() });
    let page = null;
    let reserved = false;
    let cleanupCid = '';
    let selfGateHeld = false;
    try {
      await ensureChromeReady();
      page = await ensureAgentPage(selfAgent, { create: true, forceNew: !reuse });
      let ws = page.webSocketDebuggerUrl;
      await activatePageBestEffort(page);
      const setSelfPage = (next) => {
        if (!next) return;
        const oldId = page && page.id;
        if (oldId && oldId !== next.id) { try { unmarkInFlight(oldId); } catch { /* ignore */ } }
        page = next;
        ws = next.webSocketDebuggerUrl;
        try { markInFlight(next.id); } catch { /* ignore */ }
        activatePageBestEffort(next).catch(() => {});
      };
      const selfGateGot = await acquireGateForRecover();
      if (!selfGateGot) throw new Error('concurrency-timeout：并发闸门排队超时');
      selfGateHeld = true;
      await withRetry(() => ensureLoggedIn(ws), 5);
      await withRetry(() => ensureChatMode(ws), 3);
      await withRetry(() => ensureDeepModel(ws), 3);
      const guard = await assertPageWritable(selfAgent, page, ws);
      const selfPc = await probeUserCount(ws);
      if (!selfPc.ok) throw new Error('自评审页未就绪，已拒绝写入，请稍后重试（' + selfPc.reason + '）。');
      const recBefore = listAgentRecords()[selfAgent] || {};
      if (recBefore.version && recBefore.version !== ctx.version) {
        throw new Error(`version-mismatch：自评审 agent ${selfAgent} 已绑定 ${recBefore.version}，不能写入 ${ctx.version}；请换版本或 isolate:true`);
      }
      const expectedCid = String(recBefore.conversationId || '');
      const existingSession = reuse && !!expectedCid && !!guard.pageCid && guard.pageCid === expectedCid;
      if ((guard.pageCid || selfPc.count !== 0) && !existingSession) {
        throw new Error('自评审页不是可复用会话（cid=' + guard.pageCid + ' users=' + selfPc.count + '），已拒绝写入');
      }
      mustReserve(selfAgent, guard.pageCid, page.id);
      reserved = true;
      let result;
      if (hasFiles) {
        await markTaskSending(selfTask.taskId, await ensureNotGenerating(ws, selfAgent));
        const selfFileWait = Math.max(60, Number(args.timeoutSec) || 900);
        let selfFileDeadline = 0;
        result = await uploadAndAsk(
          ws,
          args.files.map((f) => path.resolve(ROOT, f)),
          args.instruction,
          selfFileWait,
          async () => {
            const again = await assertPageWritable(selfAgent, page, ws);
            if (guard.pageCid && again.pageCid !== guard.pageCid) {
              throw new Error('上传期间页面会话发生变化，已拒绝发送');
            }
          },
          guard.pageCid,
          {
            onStarted: async (started) => {
              const cid = assertStartedCid(selfAgent, guard.pageCid, started.url);
              if (cid) syncChecked(selfAgent, { conversationId: cid }, guard.pageCid);
              try { await updateTask(selfTask.taskId, { phase: 'sent', conversationId: cid || guard.pageCid || '', targetId: page.id }); } catch { /* ignore */ }
              selfFileDeadline = Date.now() + selfFileWait * 1000;
            },
            waitReply: async (wsUrl, started, timeoutSec, expectedCid) => waitForReplyWithRecovery({
              agentId: selfAgent, page, started, expectedCid: expectedCid || guard.pageCid || conversationIdFromUrl(started.url || '') || '',
              timeoutSec, deadline: selfFileDeadline || (Date.now() + Number(timeoutSec) * 1000), setPage: setSelfPage,
            }),
          }
        );
      } else {
        await markTaskSending(selfTask.taskId, await ensureNotGenerating(ws, selfAgent));
        const started = await startPrompt(ws, args.instruction, guard.pageCid);
        if (!started.ok) {
          if (started.error === 'login-required') throw new Error('登录已失效：请告知用户本人在 Chrome 中重新登录 chatglm.cn 后再调用。');
          if (started.error === 'send-lost') throw new Error('send-lost：5 秒内没有出现用户消息，已自动重发一次仍失败；请检查页面后重发');
          throw new Error('发送失败：' + (started.error || '未知原因'));
        }
        const selfTextTimeout = Math.max(60, Number(args.timeoutSec) || 900);
        const startedSelfCid = assertStartedCid(selfAgent, guard.pageCid, started.url);
        if (startedSelfCid) syncChecked(selfAgent, { conversationId: startedSelfCid }, guard.pageCid);
        try { await updateTask(selfTask.taskId, { phase: 'sent', conversationId: startedSelfCid || guard.pageCid || '', targetId: page.id }); } catch { /* ignore */ }
        const reply = await waitForReplyWithRecovery({
          agentId: selfAgent, page, started, expectedCid: guard.pageCid || startedSelfCid || conversationIdFromUrl(started.url || '') || '',
          timeoutSec: selfTextTimeout, deadline: Date.now() + selfTextTimeout * 1000, setPage: setSelfPage,
        });
        result = {
          text: reply.text,
          cards: [],
          elapsedSec: reply.elapsedSec,
          startedUrl: started.url,
          adoptedCid: reply.adoptedCid,
        };
      }
      const startedCid = assertStartedCid(selfAgent, guard.pageCid, result.startedUrl || '');
      if (startedCid) syncChecked(selfAgent, { conversationId: startedCid }, guard.pageCid);
      const status = await withRetry(() => pageStatus({ wsUrl: ws }), 3);
      const finalCid = assertFinalCid(guard.pageCid || result.adoptedCid || '', status);
      cleanupCid = finalCid;
      if (finalCid) {
        syncChecked(selfAgent, { url: status.url, title: status.sessionTitle, version: ctx.version, batch: ctx.batch, contextAt: new Date().toISOString() }, guard.pageCid || finalCid);
      }
      if (args.title) syncChecked(selfAgent, { preferredTitle: args.title }, guard.pageCid || finalCid);
      if (!existingSession) await autoRenameSession(selfAgent, ws, args.title || args.instruction, finalCid);
      await completeTask(selfTask.taskId, {
        phase: 'replied',
        result: String(result.text || ''),
        conversationId: finalCid,
        windowId: Number((tabsHealth().tabs[page.id] || {}).windowId || 0) || 0,
      });
      return {
        agentId: selfAgent,
        taskId: selfTask.taskId,
        targetId: page.id,
        conversationId: finalCid,
        text: result.text,
        cards: result.cards,
        elapsedSec: result.elapsedSec,
        createdBy: 'mcp',
        reusedSession: existingSession,
      };
    } catch (e) {
      const msg = String(e && e.message || e);
      const friendly = /page-budget-full/.test(msg) ? 'self-review 页预算已满（不排队，请稍后重试）' : msg;
      auditLog({ agentId: selfAgent, action: 'self-review-failed', reason: friendly });
      try { await updateTask(selfTask.taskId, { error: friendly }); } catch { /* ignore */ }
      try { await finalizeTask(selfTask.taskId, 'failed', '', 'self-review-failed'); } catch { /* ignore */ }
      throw new Error(friendly);
    } finally {
      LOCAL_TASKS.delete(selfTask.taskId);
      SELF_REVIEW_ACTIVE.delete(selfAgent);
      stopHeartbeat();
      if (selfGateHeld) { try { taskGate.release(); } catch { /* ignore */ } }
      if (reserved) { try { releaseWrite(selfAgent); } catch { /* ignore */ } }
      if (cleanupCid) auditLog({ agentId: selfAgent, action: reuse ? 'self-review-reused' : 'self-review-kept', conversationId: cleanupCid });
      if (!reuse) { try { await removeAgent(selfAgent); } catch { /* ignore */ } }
    }
  }

  if (name === 'glm_mark_done') {
    const rec = listAgentRecords()[agentId];
    if (!rec || !rec.conversationId) throw new Error('no-current：agent 尚未绑定会话，无需标记 Done');
    if (rec.done) {
      return {
        agentId,
        alreadyDone: true,
        conversationId: rec.conversationId,
        title: rec.title || '',
        titleChanged: false,
        ...closeoutFields(agentId),
      };
    }
    const binding = (rec.bindings || []).find((b) => b && b.cid === rec.conversationId);
    const createdBy = (binding && binding.createdBy) || rec.createdBy || 'external';
    if (createdBy !== 'mcp') {
      throw new Error('external-done-forbidden：用户既有会话不允许插件改名；请用户本人在侧栏改为 Done- 后使用专用会话处理');
    }
    await waitPendingRename(agentId);
    let page = null;
    try { page = await ensureAgentPage(agentId, { create: false, readOnly: true }); } catch { page = null; }
    if (page && page.webSocketDebuggerUrl) {
      await markAgentDone(agentId, page.webSocketDebuggerUrl, page.id, rec.conversationId);
    } else {
      syncChecked(agentId, {
        done: true,
        doneAt: new Date().toISOString(),
        doneTargetId: rec.targetId || '',
        titleChanged: false,
      }, { expectedCid: rec.conversationId });
      auditLog({ agentId, action: 'mark-done', conversationId: rec.conversationId, targetId: '', trigger: 'tool-no-page', titleChanged: false });
      scheduleReclaim('mark-done');
    }
    if (args.note) {
      try { syncChecked(agentId, { doneNote: String(args.note).slice(0, 200) }, { expectedCid: rec.conversationId }); } catch { /* ignore */ }
    }
    const after = listAgentRecords()[agentId] || {};
    try { await reclaimTabs({ reason: 'mark-done' }); } catch { /* ignore */ }
    return {
      agentId,
      alreadyDone: false,
      conversationId: after.conversationId || rec.conversationId,
      title: after.title || '',
      titleChanged: !!after.titleChanged,
      doneAt: after.doneAt || '',
      note: after.doneNote || '',
      ...closeoutFields(agentId),
    };
  }

  if (name === 'glm_new_chat') {
    const pre = listAgentRecords()[agentId] || {};
    const reason = String(args.reason || '').trim();
    let task = String(args.task || '').trim();
    if (!['', 'done', 'new-topic', 'user-request'].includes(reason)) {
      throw new Error('bad-reason：reason 只接受 done/new-topic/user-request');
    }
    if (!reason && pre.conversationId && !pre.done) {
      if ((pre.createdBy || 'external') !== 'mcp') {
        throw new Error('active-external：当前绑定的是用户既有会话，不自动复用；请传 reason=new-topic/user-request 与 task 新建插件会话');
      }
      return {
        reused: true, agentId, conversationId: pre.conversationId,
        title: pre.title || '', task: pre.task || '', reason: 'active',
        warning: 'reused-undone',
        doneHint: '当前会话未 Done，已复用；若任务已完成请传 done:true 或调用 glm_mark_done，再换话题。',
        ...closeoutFields(agentId),
      };
    }
    if (!reason && pre.conversationId && pre.done) throw new Error('reason-required：当前会话已完成，请传 reason=done 与 task');
    if (reason && !pre.conversationId) throw new Error('no-current：没有可切换的当前会话，首次请不带 reason 直接新开');
    if (!task) {
      if (!pre.conversationId) task = agentId;
      else throw new Error('task-required：新会话必须提供 task 任务说明');
    }
    if (task) syncChecked(agentId, { task });
    // 0.8.10-fixed：new_chat 也记录版本，避免随后 glm_ask 默认版本触发 version-changed 归档换新。
    try {
      const nctx = normalizeContext(args);
      syncChecked(agentId, { version: nctx.version, batch: nctx.batch });
    } catch { /* ignore */ }
    await waitPendingRename(agentId);
    await ensureChromeReady();
    const page = await ensureAgentPage(agentId);
    const ws = page.webSocketDebuggerUrl;
    markInFlight(page.id);
    try {
    await withRetry(() => ensureLoggedIn(ws), 5);
    await withRetry(() => ensureChatMode(ws), 3);
    const before = listAgentRecords()[agentId] || {};
    // 0.8.7：仅 reason=done 时把旧会话改名 Done；new-topic/user-request 归档不改名。
    const markDone = reason === 'done' || (!reason && readConfig().markDoneOnNewChat !== false);
    let rollbackTitle = '';
    if (markDone && before.conversationId && before.targetId === page.id) {
      const shared = Object.entries(listAgentRecords()).find(([id, rec]) =>
        id !== agentId && rec && rec.conversationId === before.conversationId && !rec.done);
      if (!shared) {
        try {
          const side = await listSidebarSessions(ws);
          const currentTitle = String((side.sessions.find((s) => s.selected) || {}).title || '');
          rollbackTitle = currentTitle || buildSessionTitle(before.code, before.originalTitle || before.title || args.title || agentId);
          const doneTitle = buildDoneTitle(before.code, before.originalTitle || before.title || args.title || agentId);
          const rr = await renameSession(ws, doneTitle, before.conversationId);
          if (rr && rr.ok) {
            auditLog({ agentId, action: 'mark-done', conversationId: before.conversationId, title: doneTitle, trigger: 'new_chat' });
          } else {
            rollbackTitle = '';
          }
        } catch { rollbackTitle = ''; }
      }
    }
    let r = null;
    let status = null;
    let confirmed = false;
    let pageUsers = 'unknown';
    for (let attempt = 0; attempt < 2; attempt++) {
      r = await newChat(ws);
      status = await withRetry(() => pageStatus({ wsUrl: ws }), 3);
      { const pc = await probeUserCount(ws); pageUsers = pc.ok ? pc.count : 'unknown'; }
      confirmed = isNewChatConfirmed({
        ...r,
        afterUrl: status.url,
        afterCid: status.conversationId || '',
        afterWasBlank: isBlankUrl(status.url),
        afterUserCount: pageUsers,
      });
      for (let i = 0; i < 3 && !(confirmed && pageUsers === 0); i++) {
        await sleep(500);
        status = await pageStatus({ wsUrl: ws });
        { const pc = await probeUserCount(ws); pageUsers = pc.ok ? pc.count : 'unknown'; }
        confirmed = isNewChatConfirmed({
          ...r,
          afterUrl: status.url,
          afterCid: status.conversationId || '',
          afterWasBlank: isBlankUrl(status.url),
          afterUserCount: pageUsers,
        });
      }
      if (confirmed && pageUsers === 0) break;
      if (attempt === 0) await sleep(800);
    }
    if (!confirmed) {
      if (rollbackTitle) { try { await renameSession(ws, rollbackTitle, before.conversationId); } catch { /* ignore */ } }
      auditLog({ agentId, action: 'new-chat-failed', beforeUrl: r && r.beforeUrl, afterUrl: status && status.url, clicked: r && r.clicked });
      throw new Error('新对话未生效：页面未切换，已保留原会话记录。');
    }
    if (pageUsers !== 0) {
      if (rollbackTitle) { try { await renameSession(ws, rollbackTitle, before.conversationId); } catch { /* ignore */ } }
      auditLog({ agentId, action: 'new-chat-not-empty', users: pageUsers, url: status.url });
      throw new Error('新对话页面仍有 ' + pageUsers + ' 条消息，已停止（避免改名/发送到旧会话）。');
    }
    const oldCid = before.conversationId || r.beforeCid || '';
    const statusCid = status.conversationId || conversationIdFromUrl(status.url) || '';
    const switched = switchAgentToNewChat(agentId, {
      expectedPreviousCid: oldCid,
      url: status.url,
      title: '',
      targetId: page.id,
      preferredTitle: args.title || agentId,
      previousStatus: reason === 'done' ? 'done' : 'archived',
    });
    if (!switched || switched.conflict) {
      if (rollbackTitle) { try { await renameSession(ws, rollbackTitle, before.conversationId); } catch { /* ignore */ } }
      throw new Error('新对话记录冲突：' + JSON.stringify(switched));
    }
    await withRetry(() => ensureDeepModel(ws), 3);
    const rename = await autoRenameSession(agentId, ws, args.title || agentId, statusCid, true);
    let finalCid = statusCid;
    let renameSkipped = '';
    if (rename && rename.ok) {
      finalCid = rename.cid || statusCid;
      if (finalCid) syncChecked(agentId, { conversationId: finalCid }, oldCid);
    } else {
      renameSkipped = (rename && (rename.error || rename.skipped)) || 'deferred';
      // 新会话首条消息前侧栏没有行，改名延后到首条真实内容发送后（不预热门）。
    }
    return {
      agentId,
      targetId: page.id,
      created: r.clicked,
      url: status.url,
      conversationId: finalCid,
      previousConversationId: oldCid,
      ...recFields(agentId),
      ...closeoutFields(agentId),
      mode: '对话',
      model: status.modelButton,
      renameSkipped,
    };
    } finally {
      unmarkInFlight(page.id);
    }
  }

  if (name !== 'glm_ask' && name !== 'glm_review') throw new Error('未知工具：' + name);

  await waitPendingRename(agentId);
  const ctx = normalizeContext(args);
  await ensureChromeReady();
  const sessionInfo = await resolveTaskSession(agentId, ctx, args);
  if (!ctx.versionGiven) auditLog({ agentId, action: 'version-defaulted', version: ctx.version });
  if (preRec.batch && preRec.batch !== ctx.batch) {
    auditLog({ agentId, action: 'batch-changed', from: preRec.batch, to: ctx.batch });
  }

  await ensureChromeReady();
  assertWritable(agentId, !!args.allowExternal);
  let page = await ensureAgentPage(agentId);
  let ws = page.webSocketDebuggerUrl;
  const warnings = buildWarnings(agentId);
  markInFlight(page.id);
  await activatePageBestEffort(page);
  const setPage = (next) => {
    if (!next) return;
    const oldId = page && page.id;
    if (oldId && oldId !== next.id) { try { unmarkInFlight(oldId); } catch { /* ignore */ } }
    page = next;
    ws = next.webSocketDebuggerUrl;
    try { markInFlight(next.id); } catch { /* ignore */ }
    activatePageBestEffort(next).catch(() => {});
  };
  let reserved = false;
  try {
    await withRetry(() => ensureLoggedIn(ws), 5);
    await withRetry(() => ensureChatMode(ws), 3);
    await withRetry(() => ensureDeepModel(ws), 3);
    const guard = await assertPageWritable(agentId, page, ws);
    syncChecked(agentId, { version: ctx.version, batch: ctx.batch, contextAt: new Date().toISOString() }, guard.rec.conversationId || guard.pageCid);
    mustReserve(agentId, guard.pageCid, page.id);
    reserved = true;

    if (name === 'glm_ask') {
      if (!args.prompt || typeof args.prompt !== 'string') throw new Error('缺少 prompt');
      await markTaskSending(args.taskId, await ensureNotGenerating(ws, agentId));
      const started = await startPrompt(ws, args.prompt, guard.rec.conversationId);
      if (!started.ok) {
        if (started.error === 'login-required') throw new Error('登录已失效：请告知用户本人在 Chrome 中重新登录 chatglm.cn 后再调用。');
        if (started.error === 'conversation-drift' || started.error === 'not-blank') {
          auditLog({ agentId, action: 'ask-rejected', reason: started.error, url: started.url });
          throw new Error('页面会话校验失败（' + started.error + '），已拒绝发送');
        }
        if (started.error === 'send-lost') {
          throw new Error('send-lost：5 秒内没有出现用户消息，已自动重发一次仍失败；请检查页面后重发');
        }
        throw new Error('发送失败：' + (started.error || '未知原因'));
      }
      const startedCid = assertStartedCid(agentId, guard.rec.conversationId, started.url);
      if (startedCid) syncChecked(agentId, { conversationId: startedCid }, guard.rec.conversationId);
      try { await updateTask(args.taskId, { phase: 'sent', conversationId: startedCid || guard.rec.conversationId || '', targetId: page.id }); } catch { /* ignore */ }
      const waitTimeout = Math.max(30, Number(args.timeoutSec) || 600);
      const reply = await waitForReplyWithRecovery({
        agentId, page, started, expectedCid: guard.rec.conversationId || startedCid || '',
        timeoutSec: waitTimeout, deadline: Date.now() + waitTimeout * 1000, setPage,
      });
      if (!guard.rec.conversationId && reply.adoptedCid) {
        syncChecked(agentId, { conversationId: reply.adoptedCid }, guard.rec.conversationId);
      }
      const status = await withRetry(() => pageStatus({ wsUrl: ws }), 3);
      const finalCid = assertFinalCid(guard.rec.conversationId || reply.adoptedCid || '', status);
      if (finalCid) {
        syncChecked(agentId, { url: status.url, title: status.sessionTitle }, guard.rec.conversationId || finalCid);
      }
      if (args.title) syncChecked(agentId, { preferredTitle: args.title }, guard.rec.conversationId || finalCid);
      if (args.done !== true) scheduleBackgroundRename(agentId, { ws, pageId: page.id, summary: args.title || args.prompt, cid: finalCid, currentTitle: status.sessionTitle, taskId: args.taskId });
      syncChecked(agentId, { lastUsedAt: new Date().toISOString() }, guard.rec.conversationId || finalCid);
      if (args.done === true) await markAgentDone(agentId, ws, page.id, finalCid);
      return {
        agentId,
        targetId: page.id,
        text: reply.text,
        url: status.url,
        conversationId: finalCid,
        windowId: Number((tabsHealth().tabs[page.id] || {}).windowId || 0) || 0,
        ...recFields(agentId),
        model: status.modelButton,
        userMsgCount: Number.isInteger(Number(status.userMsgCount)) ? Number(status.userMsgCount) : undefined,
        elapsedSec: reply.elapsedSec,
        warnings,
        ...closeoutFields(agentId),
        ...sessionInfo,
        recovered: !!page.recovered,
        driftedTargetId: page.driftedTargetId || '',
      };
    }

    if (!Array.isArray(args.files) || args.files.length === 0) {
      if (!args.instruction || typeof args.instruction !== 'string') throw new Error('缺少 instruction');
      await markTaskSending(args.taskId, await ensureNotGenerating(ws, agentId));
      const started = await startPrompt(ws, args.instruction, guard.rec.conversationId);
      if (!started.ok) {
        if (started.error === 'login-required') throw new Error('登录已失效：请告知用户本人在 Chrome 中重新登录 chatglm.cn 后再调用。');
        if (started.error === 'send-lost') throw new Error('send-lost：5 秒内没有出现用户消息，已自动重发一次仍失败；请检查页面后重发');
        throw new Error('发送失败：' + (started.error || '未知原因'));
      }
      const startedCid = assertStartedCid(agentId, guard.rec.conversationId, started.url);
      if (startedCid) syncChecked(agentId, { conversationId: startedCid }, guard.rec.conversationId);
      try { await updateTask(args.taskId, { phase: 'sent', conversationId: startedCid || guard.rec.conversationId || '', targetId: page.id }); } catch { /* ignore */ }
      const waitTimeout = Math.max(30, Number(args.timeoutSec) || 600);
      const reply = await waitForReplyWithRecovery({
        agentId, page, started, expectedCid: guard.rec.conversationId || startedCid || '',
        timeoutSec: waitTimeout, deadline: Date.now() + waitTimeout * 1000, setPage,
      });
      if (!guard.rec.conversationId && reply.adoptedCid) {
        syncChecked(agentId, { conversationId: reply.adoptedCid }, guard.rec.conversationId);
      }
      const status = await withRetry(() => pageStatus({ wsUrl: ws }), 3);
      const finalCid = assertFinalCid(guard.rec.conversationId || reply.adoptedCid || '', status);
      if (finalCid) syncChecked(agentId, { url: status.url, title: status.sessionTitle }, guard.rec.conversationId || finalCid);
      if (args.title) syncChecked(agentId, { preferredTitle: args.title }, guard.rec.conversationId || finalCid);
      if (args.done !== true) scheduleBackgroundRename(agentId, { ws, pageId: page.id, summary: args.title || args.instruction, cid: finalCid, currentTitle: status.sessionTitle, taskId: args.taskId });
      syncChecked(agentId, { lastUsedAt: new Date().toISOString() }, guard.rec.conversationId || finalCid);
      if (args.done === true) await markAgentDone(agentId, ws, page.id, finalCid);
      return {
        agentId,
        targetId: page.id,
        text: reply.text,
        files: [],
        reviewMode: 'text',
        url: status.url,
        conversationId: finalCid,
        windowId: Number((tabsHealth().tabs[page.id] || {}).windowId || 0) || 0,
        ...recFields(agentId),
        model: status.modelButton,
        userMsgCount: Number.isInteger(Number(status.userMsgCount)) ? Number(status.userMsgCount) : undefined,
        elapsedSec: reply.elapsedSec,
        warnings,
        ...closeoutFields(agentId),
        ...sessionInfo,
        recovered: !!page.recovered,
        driftedTargetId: page.driftedTargetId || '',
      };
    }
    if (!args.instruction || typeof args.instruction !== 'string') throw new Error('缺少 instruction');
    await markTaskSending(args.taskId, await ensureNotGenerating(ws, agentId));
    const fileWaitTimeout = Math.max(60, Number(args.timeoutSec) || 900);
    let fileRecoveryDeadline = 0;
    const result = await uploadAndAsk(
      ws,
      args.files.map((f) => path.resolve(ROOT, f)),
      args.instruction,
      fileWaitTimeout,
      async () => {
        const again = await assertPageWritable(agentId, page, ws);
        if (guard.pageCid && again.pageCid !== guard.pageCid) {
          throw new Error('上传期间页面会话发生变化，已拒绝发送');
        }
      },
      guard.rec.conversationId,
      {
        onStarted: async (started) => {
          const cid = assertStartedCid(agentId, guard.rec.conversationId, started.url);
          if (cid) syncChecked(agentId, { conversationId: cid }, guard.rec.conversationId);
          try { await updateTask(args.taskId, { phase: 'sent', conversationId: cid || guard.rec.conversationId || '', targetId: page.id }); } catch { /* ignore */ }
          fileRecoveryDeadline = Date.now() + fileWaitTimeout * 1000;
        },
        waitReply: async (wsUrl, started, timeoutSec, expectedCid) => waitForReplyWithRecovery({
          agentId, page, started, expectedCid: expectedCid || guard.rec.conversationId || conversationIdFromUrl(started.url || '') || '',
          timeoutSec, deadline: fileRecoveryDeadline || (Date.now() + Number(timeoutSec) * 1000), setPage,
        }),
      }
    );
    const startedCid = assertStartedCid(agentId, guard.rec.conversationId, result.startedUrl || '');
    if (startedCid) syncChecked(agentId, { conversationId: startedCid }, guard.rec.conversationId);
    if (!guard.rec.conversationId && result.adoptedCid) {
      syncChecked(agentId, { conversationId: result.adoptedCid }, guard.rec.conversationId);
    }
    const status = await withRetry(() => pageStatus({ wsUrl: ws }), 3);
    const finalCid = assertFinalCid(guard.rec.conversationId || result.adoptedCid || '', status);
    if (finalCid) {
      syncChecked(agentId, { url: status.url, title: status.sessionTitle }, guard.rec.conversationId || finalCid);
    }
    if (args.title) syncChecked(agentId, { preferredTitle: args.title }, guard.rec.conversationId || finalCid);
    if (args.done !== true) scheduleBackgroundRename(agentId, { ws, pageId: page.id, summary: args.title || args.instruction, cid: finalCid, currentTitle: status.sessionTitle, taskId: args.taskId });
    syncChecked(agentId, { lastUsedAt: new Date().toISOString() }, guard.rec.conversationId || finalCid);
    if (args.done === true) await markAgentDone(agentId, ws, page.id, finalCid);
    return {
      agentId,
      targetId: page.id,
      text: result.text,
      files: args.files,
      cards: result.cards,
      url: status.url,
      conversationId: finalCid,
      windowId: Number((tabsHealth().tabs[page.id] || {}).windowId || 0) || 0,
      ...recFields(agentId),
      model: status.modelButton,
      userMsgCount: Number.isInteger(Number(status.userMsgCount)) ? Number(status.userMsgCount) : undefined,
      elapsedSec: result.elapsedSec,
      warnings,
      ...closeoutFields(agentId),
      recovered: !!page.recovered,
      driftedTargetId: page.driftedTargetId || '',
    };
  } catch (e) {
    if (!/^页面会话校验失败|^发送失败|^登录已失效|^上传期间/.test(String(e && e.message || e))) {
      auditLog({ agentId, action: name + '-failed', reason: String(e && e.message || e) });
    }
    throw e;
  } finally {
    const pendRename = PENDING_RENAMES.get(agentId);
    if (!pendRename || pendRename.pageId !== page.id) unmarkInFlight(page.id);
    if (reserved) { try { releaseWrite(agentId); } catch { /* ignore */ } }
  }
}

function chatGeneralBase() {
  const base = String(readConfig().chatUrl || 'https://chatglm.cn/').replace(/\/+$/, '/');
  return base + 'chat/general/';
}

async function pageTargetAlive(id) {
  if (!id) return false;
  try { return (await listTargets()).some((t) => t.id === id && t.type === 'page'); } catch { return false; }
}

async function resolveTaskSession(agentId, ctx, args) {
  const rec = listAgentRecords()[agentId];
  const prevTargetIdBefore = String((rec && rec.targetId) || '');
  const policy = String(readConfig().versionPolicy || readConfig().sessionPolicy || 'auto').trim().toLowerCase();
  if ((policy === 'strict' || policy === 'reject') && rec && rec.version && rec.version !== ctx.version) {
    throw new Error('version-mismatch：agent ' + agentId + ' 已绑定 ' + rec.version + ' 会话，不能写入 ' + ctx.version);
  }
  let reason = '';
  let restoreCid = '';
  let restoreCode = '';
  if (!rec) reason = 'first-task';
  else if (rec.createdBy === 'external' && (!args.allowExternal || (rec.version && rec.version !== ctx.version))) reason = 'external-session';
  else if (rec.version !== ctx.version) {
    if (!String(rec.version || '').trim()) {
      // 0.8.10-fixed：首次记录版本（如 glm_new_chat 建会话后），补写版本并复用，不触发归档换新。
      try { syncChecked(agentId, { version: ctx.version }); } catch { /* ignore */ }
      return { allocated: false, sessionAllocated: false, reason: '', allocationReason: '', previousConversationId: '', previousCode: '', contextReset: false, versionBackfilled: true };
    }
    const b = (rec.bindings || []).find((x) => x && x.version === ctx.version && x.status === 'archived' && !x.restoreFailed && x.cid && !x.done);
    if (b) { reason = 'version-restored'; restoreCid = b.cid; restoreCode = b.code || ''; }
    else reason = 'version-changed';
  } else if (rec.done) {
    if (/^plugin-review-/.test(agentId)) {
      try { syncChecked(agentId, { done: false, renamed: false, title: '' }, rec.conversationId); } catch { /* ignore */ }
      auditLog({ action: 'review-reopen', agentId, cid: rec.conversationId || '', oldTitle: rec.title || '' });
      if (rec.conversationId && !(await pageTargetAlive(rec.targetId))) {
        reason = 'recover';
        restoreCid = rec.conversationId;
        restoreCode = rec.code || '';
      } else {
        return { allocated: false, sessionAllocated: false, reason: '', allocationReason: '', previousConversationId: '', previousCode: '', contextReset: false, reopened: true };
      }
    } else {
      reason = 'done-session';
    }
  } else if (rec.batch && rec.batch !== ctx.batch && String(readConfig().batchPolicy || 'reuse') === 'strict' && !/^plugin-review-/.test(agentId)) reason = 'batch-changed';
  else if (rec.conversationId && !(await pageTargetAlive(rec.targetId))) {
    reason = 'recover'; restoreCid = rec.conversationId; restoreCode = rec.code || '';
  }
  if (!reason) return { allocated: false, sessionAllocated: false, reason: '', allocationReason: '', previousConversationId: '', previousCode: '', contextReset: false };

  const txn = beginAgentSessionAllocation(agentId, {
    reason, version: ctx.version, batch: ctx.batch, restoreCid, restoreCode,
  });
  if (txn.wait) throw new Error('session-wait-timeout：会话分配等待中（' + (txn.kind || 'pending') + '）');
  let page = null;
  try {
    if (restoreCid) {
      const existing = await registeredPageForCid(restoreCid);
      if (existing) {
        page = {
          id: existing.target.id,
          ws: existing.target.webSocketDebuggerUrl,
          url: existing.target.url,
          windowId: Number(existing.meta.windowId || 0) || 0,
        };
      }
    }
    if (!page) {
      // 版本回切/恢复需要新页：先释放当前旧版本页，避免页预算把恢复挡死
      if (restoreCid && rec && rec.targetId) {
        await closeManagedTabSafely(rec.targetId, 'version-changed');
      }
      const url = restoreCid ? chatGeneralBase() + restoreCid : undefined;
      // 0.8.10-fixed：等待通过后建页前预算可能被抢（TOCTOU），重试至 pageQueueTimeout 再判超时。
      const pageDeadline = Date.now() + pageQueueTimeoutMs();
      for (;;) {
        try {
          page = await createManagedChatPage({ url, agentId, purpose: restoreCid ? 'recover' : 'new', allowOverBudget: true });
          break;
        } catch (e) {
          const m = String((e && e.message) || e);
          if (/page-budget-full|window-full/.test(m) && Date.now() < pageDeadline) {
            await sleepMs(1000);
            continue;
          }
          throw e;
        }
      }
    }
    const probe = await waitPageProbe(page.webSocketDebuggerUrl, { timeoutSec: 15 });
    if (probe.loginRequired) throw new Error('login-required');
    if (!probe.ok) throw new Error('session-not-ready：' + (probe.reason || 'unknown'));
    const committed = commitAgentSessionAllocation(agentId, txn.txnId, page);
    if (prevTargetIdBefore && prevTargetIdBefore !== page.id) {
      await closeManagedTabSafely(prevTargetIdBefore, 'version-switch');
    }
    auditLog({
      agentId, action: 'session-auto-allocated', reason,
      fromVersion: txn.oldVersion, toVersion: ctx.version,
      oldCid: txn.oldCid, newCid: committed.conversationId,
      oldCode: txn.oldCode, newCode: committed.code, txnId: txn.txnId,
    });
    return {
      allocated: true, sessionAllocated: true, reason, allocationReason: reason,
      previousConversationId: txn.oldCid, previousCode: txn.oldCode,
      contextReset: !['recover', 'version-restored'].includes(reason),
    };
  } catch (e) {
    abortAgentSessionAllocation(agentId, txn.txnId);
    if (page) { await closeManagedTabSafely(page.id, 'allocation-rollback'); }
    auditLog({ agentId, action: 'allocation-rollback', reason, txnId: txn.txnId, error: String((e && e.message) || e) });
    if (restoreCid && !/login-required|page-budget|window-full|session-wait/i.test(String((e && e.message) || e))) {
      markBindingRestoreFailed(agentId, restoreCid);
      return resolveTaskSession(agentId, ctx, args);
    }
    throw e;
  }
}

function taskCid(t) { return String((t && (t.cid || t.conversationId)) || ''); }

export function clearRecoverPendingAllocation(task) {
  const aid = String((task && task.agentId) || '');
  const cid = taskCid(task);
  if (!aid || !cid) return false;
  const rec = listAgentRecords()[aid] || {};
  const pa = rec.pendingAllocation;
  if (!pa || !pa.txnId) return false;
  const related = !rec.conversationId
    || String(rec.conversationId) === cid
    || String(pa.oldCid || '') === cid
    || String(pa.restoreCid || '') === cid
    || pa.reason === 'first-task' || pa.reason === 'no-session';
  if (!related) return false;
  try { return !!abortAgentSessionAllocation(aid, pa.txnId); } catch { return false; }
}

export async function writeBackAnchors(task, page) {
  if (!task || !page) return false;
  const cur = getTask(task.taskId);
  if (!cur || ['done', 'failed', 'timeout', 'canceled', 'abandoned'].includes(normalizeTaskStatus(cur.status))) return false;
  const rec = listAgentRecords()[task.agentId] || {};
  if (rec.pendingAllocation) {
    // 分配事务进行中且无法安全归并时，监控锚点回写必须让位（不覆盖正在进行的分配）。
    const cleared = clearRecoverPendingAllocation(task);
    if (!cleared) return false;
  }
  await updateTask(task.taskId, { targetId: page.id, ws: String(page.webSocketDebuggerUrl || page.ws || '') });
  try { touchTab(page.id, { cid: taskCid(task), url: String(page.url || '') }); } catch { /* ignore */ }
  if (String(rec.conversationId || '') === taskCid(task)) {
    try {
      try { releaseWrite(task.agentId); } catch { /* ignore */ }
      const synced = syncAgentSession(task.agentId, { targetId: page.id, ws: String(page.webSocketDebuggerUrl || page.ws || '') }, { expectedCid: taskCid(task) });
      if (synced && synced.conflict) return false;
      if (!synced) return false;
    } catch { return false; }
  }
  return true;
}

export function hasActiveTasks() {
  const tasks = readTasks().tasks || {};
  return Object.values(tasks).some((t) => {
    if (!t) return false;
    const st = normalizeTaskStatus(t.status);
    if (['done', 'failed', 'timeout', 'canceled', 'abandoned'].includes(st)) return false;
    if (st === 'queued' || st === 'running') return true;
    return /sending|sent|generating|monitor|wait-reply|retrying/i.test(String(t.phase || ''));
  });
}

let pageStateOverride = null;
export function configurePageStateTest(fn) { pageStateOverride = typeof fn === 'function' ? fn : null; }
const PLACEHOLDER_ANSWER_RE = /^(正在思考|思考中|思考结束|正在生成|正在加载|请稍候)/;
export function isPlaceholderAnswer(text) { return PLACEHOLDER_ANSWER_RE.test(String(text || '').trim()); }

let recoverTestHooks = null;
export function configureRecoverTest(hooks) { recoverTestHooks = hooks && typeof hooks === 'object' ? hooks : null; }
const RECOVERING_CIDS = new Map();
const RECOVER_LAST_MS = new Map();

export async function pageAnswerState(ws) {
  if (pageStateOverride) return pageStateOverride(ws);
  try {
    const raw = await evaluate(ws, `JSON.stringify((() => {
      ${ANSWER_EXTRACT_SOURCE}
      const ans = [...document.querySelectorAll('.assistant-message-item')];
      const last = ans[ans.length - 1];
      const extracted = extractAnswerText(last);
      const btn = document.querySelector('button.send-button');
      return {
        userMsgCount: document.querySelectorAll('.user-message-item').length,
        assistantCount: ans.length,
        lastAnswer: extracted.text,
        thinkingText: extracted.thinking,
        buttonPresent: !!btn,
        stopped: !!(last && [...last.querySelectorAll('button')].some(b => /重新回答/.test(String(b.innerText || '')))),
        generating: ${DETECT_GENERATING_JS}
      };
    })())`, 3);
    const d = JSON.parse(raw);
    return {
      ok: true,
      userMsgCount: Number(d.userMsgCount) || 0,
      assistantCount: Number(d.assistantCount) || 0,
      lastAnswer: String(d.lastAnswer || ''),
      thinkingText: String(d.thinkingText || ''),
      buttonPresent: !!d.buttonPresent,
      stopped: !!d.stopped,
      generating: !!d.generating,
    };
  } catch (e) { return { ok: false, error: String((e && e.message) || e) }; }
}

export function canRecoverTask(task) {
  if (!task) return false;
  if (normalizeTaskStatus(task.status) !== 'running') return false;
  if (!taskCid(task)) return false;
  return /^(sent|generating|monitor|wait-reply|retrying|recover-wait)$/i.test(String(task.phase || ''));
}

async function resetTaskRecoveredMonitor(task, pageId = '') {
  if (!task || !task.taskId) return;
  try {
    const latest = getTask(task.taskId) || task;
    const m = latest.monitor || {};
    const pid = String(pageId || '');
    const already = !!m.recoveredAt && String(m.recoveredPageId || '') === pid;
    const next = {
      ...m,
      unknownSince: null,
      pageMissingTicks: 0,
      lastRecoverError: '',
      lastCheckAt: new Date().toISOString(),
    };
    if (!already) {
      next.recoveredAt = new Date().toISOString();
      next.recoveredPageId = pid;
    }
    await updateTask(task.taskId, { monitor: next });
  } catch { /* ignore */ }
}

export async function recoverTaskPage(task, { reason = 'recover' } = {}) {
  if (!task || !taskCid(task)) return null;
  const cid = taskCid(task);
  const hooks = recoverTestHooks || {};
  const useHooks = !!recoverTestHooks;
  const aid = String(task.agentId || '');
  let page = null;
  if (useHooks && typeof hooks.findExisting === 'function') {
    try {
      const hit = await hooks.findExisting(task, cid);
      if (hit) page = { id: hit.id, webSocketDebuggerUrl: hit.webSocketDebuggerUrl || hit.ws, url: hit.url || (chatGeneralBase() + cid), windowId: Number(hit.windowId || 0) || 0 };
    } catch { page = null; }
  }
  if (!page && !(useHooks && typeof hooks.findExisting === 'function')) {
    try {
      const reg = await registeredPageForCid(cid);
      if (reg && reg.target && pageUrlMatchesCid(reg.target.url, cid)) {
        page = { id: reg.target.id, webSocketDebuggerUrl: reg.target.webSocketDebuggerUrl, url: reg.target.url, windowId: Number(reg.meta && reg.meta.windowId || 0) || 0 };
      }
    } catch { /* ignore */ }
  }
  if (!page && !(useHooks && typeof hooks.findExisting === 'function')) {
    const tid = String(task.targetId || '');
    try {
      const hit = tid ? (await listTargets()).find((x) => x.id === tid && x.type === 'page') : null;
      if (hit && pageUrlMatchesCid(hit.url, cid)) {
        page = { id: hit.id, webSocketDebuggerUrl: hit.webSocketDebuggerUrl, url: hit.url, windowId: 0 };
      }
    } catch { /* ignore */ }
  }
  if (page) {
    return page;
  }
  if (RECOVERING_CIDS.has(cid)) return RECOVERING_CIDS.get(cid);
  const nowMs = Date.now();
  const throttleMs = useHooks && hooks.throttleMs !== undefined ? Number(hooks.throttleMs) || 0 : (useHooks ? 0 : 15000);
  if (throttleMs > 0 && nowMs - (RECOVER_LAST_MS.get(cid) || 0) < throttleMs) return null;
  RECOVER_LAST_MS.set(cid, nowMs);
  const p = (async () => {
    try {
      if (useHooks && typeof hooks.reopen === 'function') {
        const hp = await hooks.reopen(task, cid, reason);
        if (!hp) throw new Error('recover-test-failed');
        const out = { id: hp.id || 'fake-page', webSocketDebuggerUrl: hp.webSocketDebuggerUrl || hp.ws || 'ws-test', url: hp.url || (chatGeneralBase() + cid), windowId: Number(hp.windowId || 0) || 0 };
        await resetTaskRecoveredMonitor(task, out.id);
        return out;
      }
      clearRecoverPendingAllocation(task);
      try { releaseWrite(aid); } catch { /* ignore */ }
      await ensureChromeReady();
      const fresh = await createManagedChatPage({ url: chatGeneralBase() + cid, agentId: aid, purpose: 'recover', allowOverBudget: true });
      try { await activateTarget(fresh.id); } catch { /* ignore */ }
      let latest = null;
      for (let i = 0; i < 18; i++) {
        const list = await listTargets();
        latest = list.find((x) => x.id === fresh.id);
        if (latest && conversationIdFromUrl(latest.url) === cid) break;
        await sleep(500);
      }
      if (!latest || conversationIdFromUrl(latest.url) !== cid) {
        await closeManagedTabSafely(fresh.id, 'recover-failed');
        throw new Error('recover-cid-mismatch');
      }
      const probed = await waitPageProbe(fresh.webSocketDebuggerUrl, { timeoutSec: 15 });
      if (!probed.ok) {
        await closeManagedTabSafely(fresh.id, 'recover-failed');
        throw new Error('recover-page-not-ready:' + probed.reason);
      }
      const pg = { id: fresh.id, webSocketDebuggerUrl: fresh.webSocketDebuggerUrl, ws: fresh.webSocketDebuggerUrl, url: latest.url, windowId: Number(fresh.windowId || 0) || 0 };
      const ok = await writeBackAnchors(task, pg);
      if (!ok) {
        await closeManagedTabSafely(fresh.id, 'recover-failed');
        throw new Error('recover-writeback-failed');
      }
      await resetTaskRecoveredMonitor(task, pg.id);
      await touchTask(task.taskId).catch(() => {});
      auditLog({ action: 'task-page-recover-ready', taskId: task.taskId, agentId: aid, cid, reason, targetId: pg.id });
      return pg;
    } catch (e) {
      const msg = String((e && e.message) || e).slice(0, 200);
      auditLog({ action: 'task-page-recover-failed', taskId: task.taskId, agentId: aid, cid, reason, error: msg });
      try {
        const latest = getTask(task.taskId) || task;
        await updateTask(task.taskId, { monitor: { ...(latest.monitor || {}), lastRecoverError: msg, lastCheckAt: new Date().toISOString() } });
      } catch { /* ignore */ }
      return null;
    } finally {
      RECOVERING_CIDS.delete(cid);
    }
  })();
  RECOVERING_CIDS.set(cid, p);
  return p;
}

// 30s 主动巡检：浏览器会话（running 页是否存活/已回复）+ 缓存交付状态 + 任务清单。
// 仅对“无本地 worker”或“心跳陈旧（>30s）”的任务接管恢复/抓取；本地活跃 worker 正常等待时不抢跑。
export async function patrolTasksAndSessions({ now = Date.now() } = {}) {
  const tasks = readTasks().tasks || {};
  const cacheTtlSec = Math.max(60, Number(readConfig().taskResultCacheSec) || 900);
  const stats = {
    at: new Date(now).toISOString(), active: 0, queued: 0, sessionsChecked: 0, sessionsAlive: 0,
    sessionsMissing: 0, sessionsUnknown: 0, sessionsRecovered: 0, pageRecoverFailed: 0,
    replyReady: 0, grabbed: 0, cacheBackfilled: 0, cacheSynced: 0,
  };
  for (const t of Object.values(tasks)) {
    if (!t || !t.taskId) continue;
    const st = normalizeTaskStatus(t.status);
    if (st === 'queued') { stats.queued++; continue; }
    if (st === 'done' && String(t.result || '').trim()) {
      const cached = getCachedTaskResult(t.taskId, { ttlSec: cacheTtlSec });
      if (!cached) {
        try { putCachedTaskResult(t); stats.cacheBackfilled++; } catch { /* ignore */ }
      } else if (String(cached.deliveryState || '') !== String(t.deliveryState || '') ||
        (t.deliveryState === 'delivered' && String(cached.deliveredAt || '') !== String(t.deliveredAt || ''))) {
        const staleDowngrade = cached.deliveryState === 'delivered' && t.deliveryState !== 'delivered';
        if (!staleDowngrade) {
          try { putCachedTaskResult(t); stats.cacheSynced++; } catch { /* ignore */ }
        }
      }
      continue;
    }
    if (st !== 'running') continue;
    stats.active++;
    const rec = listAgentRecords()[t.agentId] || {};
    const cid = taskCid(t) || (rec.pendingAllocation ? '' : String(rec.conversationId || ''));
    const local = LOCAL_TASKS.has(t.taskId);
    const stale = heartbeatAgeSec(t, now) > 30;
    let page = null;
    let holdId = '';
    try {
      try { if (cid) page = await registeredPageForCid(cid); } catch { page = null; }
      if (page && !(page.target && pageUrlMatchesCid(page.target.url, cid))) page = null;
      if (!page) {
        const tid = String(t.targetId || rec.targetId || '');
        try {
          if (tid) {
            const hit = (await listTargets()).find((x) => x.id === tid && x.type === 'page');
            if (hit && pageUrlMatchesCid(hit.url, cid)) page = { target: hit, meta: {} };
          }
        } catch { /* ignore */ }
      }
      if (!page) {
        stats.sessionsMissing++;
        if ((!local || stale) && canRecoverTask(t)) {
          const rp = await recoverTaskPage(t, { reason: 'patrol' });
          if (rp && rp.webSocketDebuggerUrl) {
            page = { target: { id: rp.id, webSocketDebuggerUrl: rp.webSocketDebuggerUrl, url: rp.url }, meta: {} };
            holdId = rp.id;
            try { markInFlight(holdId); } catch { /* ignore */ }
            stats.sessionsRecovered++;
            auditLog({ action: 'patrol-page-recovered', taskId: t.taskId, agentId: t.agentId, cid, targetId: rp.id });
          } else stats.pageRecoverFailed++;
        }
        if (!page) {
          auditLog({ action: 'patrol-session-missing', taskId: t.taskId, agentId: t.agentId, local, stale, cid });
          continue;
        }
      }
      stats.sessionsChecked++;
      stats.sessionsAlive++;
      let state = null;
      try { state = await pageAnswerState(page.target.webSocketDebuggerUrl); } catch { state = null; }
      if (!state || !state.ok) {
        stats.sessionsUnknown++;
        auditLog({ action: 'patrol-session-unknown', taskId: t.taskId, agentId: t.agentId, local, stale, error: String((state && state.error) || 'probe-failed').slice(0, 160) });
        continue;
      }
      const ans = String(state.lastAnswer || '').trim();
      const strictLand = Number(state.userMsgCount) === Number(t.userMsgBaseline || 0) + 1 && Number(state.assistantCount) > Number(t.assistantMsgBaseline || 0);
      const ready = !!(strictLand && ans && !isPlaceholderAnswer(ans) && String(t.phase || '') !== 'sending' && !state.generating && !state.stopped);
      if (ready) stats.replyReady++;
      if (ready && (!local || stale)) {
        const done = await finalizeAndDone(t.taskId, ans, 'patrol-grab');
        if (done && done.ok) stats.grabbed++;
        auditLog({ action: 'patrol-grab', taskId: t.taskId, agentId: t.agentId, local, stale, resultLen: ans.length });
        continue;
      }
      auditLog({ action: 'patrol-session', taskId: t.taskId, agentId: t.agentId, generating: !!state.generating, stopped: !!state.stopped, landed: strictLand, ready, local, stale, assistantCount: state.assistantCount });
    } finally {
      if (holdId) { try { unmarkInFlight(holdId); } catch { /* ignore */ } }
    }
  }
  if (stats.active || stats.queued || stats.cacheBackfilled || stats.cacheSynced || stats.grabbed || stats.sessionsRecovered || stats.pageRecoverFailed) {
    try {
      appendJsonLog(path.join(ROOT, 'output', 'scheduler.log'), { action: 'patrol', ...stats }, { prefix: { ts: stats.at }, rootDir: path.join(ROOT, 'output') });
    } catch { /* ignore */ }
  }
  return stats;
}

export async function reconcileTaskDelivery() {
  await migrateLegacyDeliveryFields();
  const tasks = readTasks().tasks || {};
  const now = Date.now();
  const ttl = Math.max(60, Number(readConfig().deliveryTtlSec) || 86400) * 1000;
  const queueTimeout = Math.max(30, Number(readConfig().queueTimeoutSec) || 300) * 1000;
  const maxUnknown = Math.max(60, Number(readConfig().monitorMaxUnknownSec) || 600) * 1000;
  const maxTtl = Math.max(60, Number(readConfig().taskMaxTtlSec) || 3600) * 1000;
  const stats = { active: 0, queuedStuck: 0, runningHung: 0, available: 0, delivered: 0, expired: 0, cacheBackfilled: 0, cacheStateSynced: 0 };
  for (const t of Object.values(tasks)) {
    if (!t) continue;
    const st = normalizeTaskStatus(t.status);
    if (st === 'queued') {
      stats.active++;
      const head = !Object.values(tasks).some((x) => x && x.taskId !== t.taskId && String(x.agentId || '') === String(t.agentId || '') && normalizeTaskStatus(x.status) === 'queued' && String(x.createdAt || '') < String(t.createdAt || ''));
      const agentBusy = Object.values(tasks).some((x) => x && x.taskId !== t.taskId && String(x.agentId || '') === String(t.agentId || '') && normalizeTaskStatus(x.status) === 'running');
      if (head && !agentBusy && !LOCAL_TASKS.has(t.taskId) && now - (Date.parse(t.eligibleAt || t.createdAt || '') || now) > queueTimeout) {
        await finalizeTask(t.taskId, 'timeout', '', 'queue-timeout'); stats.queuedStuck++;
      }
      continue;
    }
    async function handleRecoverMissing(t, ticks, recoverable) {
      const patchMonitor = { ...(t.monitor || {}), pageMissingTicks: ticks, lastCheckAt: new Date().toISOString() };
      if (recoverable) {
        await updateTask(t.taskId, { monitor: patchMonitor });
        auditLog({ action: 'reconcile-page-missing-recoverable', taskId: t.taskId, agentId: t.agentId, cid: taskCid(t), ticks });
        return;
      }
      await updateTask(t.taskId, { monitor: patchMonitor });
      if (ticks > 2) await finalizeTask(t.taskId, 'failed', '', 'page-lost');
    }
    function answerReadyForTask(t, state) {
      if (!state || !state.ok) return false;
      if (state.generating || state.stopped) return false;
      if (String(t.phase || '') === 'sending') return false;
      const ans = String(state.lastAnswer || '').trim();
      if (!ans || isPlaceholderAnswer(ans)) return false;
      const strictLand = Number(state.userMsgCount) === Number(t.userMsgBaseline || 0) + 1
        && Number(state.assistantCount) > Number(t.assistantMsgBaseline || 0);
      return strictLand;
    }

    if (st === 'running') {
      stats.active++;
      if (now - (Date.parse(t.createdAt || '') || now) > maxTtl) { await finalizeTask(t.taskId, 'failed', '', 'task-expired'); continue; }
      if (now - (Date.parse(t.heartbeatAt || t.createdAt || '') || now) <= 30000) continue;
      stats.runningHung++;
      const recoverable = canRecoverTask(t);
      let page = await recoverTaskPage(t, { reason: 'reconcile' });
      if (!page) {
        // 无 cid（不可恢复）但登记了 targetId 的旧任务：仍尝试探测原页面的 unknown 状态。
        const tid = String(t.targetId || '');
        if (tid) {
          try {
            const hit = (await listTargets()).find((x) => x && x.id === tid && x.type === 'page');
            const cid = taskCid(t);
            if (hit && (!cid || pageUrlMatchesCid(hit.url, cid))) page = hit;
          } catch { /* ignore */ }
        }
      }
      if (!page) {
        const ticks = Number((t.monitor && t.monitor.pageMissingTicks) || 0) + 1;
        await handleRecoverMissing(t, ticks, recoverable);
        continue;
      }
      const state = await pageAnswerState(page.webSocketDebuggerUrl);
      if (!state.ok) {
        const since = Date.parse((t.monitor && t.monitor.unknownSince) || '') || now;
        await updateTask(t.taskId, { monitor: { ...(t.monitor || {}), unknownSince: new Date(since).toISOString(), lastCheckAt: new Date().toISOString() } });
        if (now - since > maxUnknown) await finalizeTask(t.taskId, 'failed', '', 'monitor-timeout');
        continue;
      }
      if (state.generating) {
        await updateTask(t.taskId, { monitor: { ...(t.monitor || {}), unknownSince: null, answerState: 'generating', lastCheckAt: new Date().toISOString() } }).catch(() => {});
        await touchTask(t.taskId);
        continue;
      }
      if (state.stopped) { await finalizeTask(t.taskId, 'failed', '', 'answer-stopped'); continue; }
      const ans = String(state.lastAnswer || '').trim();
      const strictLand = Number(state.userMsgCount) === Number(t.userMsgBaseline || 0) + 1
        && Number(state.assistantCount) > Number(t.assistantMsgBaseline || 0);
      if (answerReadyForTask(t, state)) {
        await finalizeAndDone(t.taskId, ans, '');
        stats.available++;
        continue;
      }
      if (strictLand && !ans) {
        if (state.generating) { await touchTask(t.taskId); continue; }
        const freshTask = getTask(t.taskId) || t;
        const recAt = Date.parse((freshTask.monitor && freshTask.monitor.recoveredAt) || '') || 0;
        if (recAt && now - recAt < 60000) { await touchTask(t.taskId); continue; }
        if (now - (Date.parse(t.heartbeatAt || '') || now) > 90000) {
          // C2：已发送任务不再自动重发；无答案直接落 failed/answer-aborted（finalizeTask 对 failed 置 expired）。
          auditLog({ agentId: t.agentId, action: 'answer-aborted', taskId: t.taskId });
          await finalizeTask(t.taskId, 'failed', '', 'answer-aborted');
          continue;
        }
      }
      await touchTask(t.taskId);
      continue;
    }
    if (st === 'done' && String(t.result || '').trim()) {
      const cacheTtl = Math.max(60, Number(readConfig().taskResultCacheSec) || 900);
      const cached = getCachedTaskResult(t.taskId, { ttlSec: cacheTtl });
      if (!cached) {
        try { putCachedTaskResult(t); stats.cacheBackfilled++; } catch { /* ignore */ }
      } else if (String(cached.deliveryState || '') !== String(t.deliveryState || '') ||
        (t.deliveryState === 'delivered' && String(cached.deliveredAt || '') !== String(t.deliveredAt || ''))) {
        const staleDowngrade = cached.deliveryState === 'delivered' && t.deliveryState !== 'delivered';
        if (!staleDowngrade) {
          try { putCachedTaskResult(t); stats.cacheStateSynced++; } catch { /* ignore */ }
        }
      }
      if (!t.deliveryState || t.deliveryState === 'pending') {
        await updateTask(t.taskId, { deliveryState: 'available', availableAt: new Date().toISOString() });
      }
    }
    if (t.deliveryState === 'available') {
      stats.available++;
      if (now - (Date.parse(t.availableAt || t.finishedAt || '') || now) > ttl) {
        await updateTask(t.taskId, { deliveryState: 'expired' }); stats.expired++;
      }
    } else if (t.deliveryState === 'delivered') stats.delivered++;
  }
  return stats;
}

export async function markTaskDelivered(taskId, source = 'poll') {
  return markDelivered(taskId, source);
}

async function claimTaskRunning(taskId) {
  let ok = false;
  const now = new Date().toISOString();
  await mutateTasks((d) => {
    const t = d.tasks[taskId];
    if (!t || normalizeTaskStatus(t.status) !== 'queued') return;
    t.status = 'running';
    t.phase = 'running';
    t.reason = '';
    t.resumePhase = '';
    t.userMsgBaseline = 0;
    t.assistantMsgBaseline = 0;
    t.monitor = { lastCheckAt: '', pageState: 'missing', answerState: 'none', unknownSince: null, pageMissingTicks: 0, resumeAttempts: 0, lastError: '' };
    t.startedAt = now;
    t.heartbeatAt = now;
    t.updatedAt = now;
    ok = true;
  });
  return ok;
}

export async function prepareRetryTaskInService(merged = {}) {
  const id = String(merged.retryTaskId || '');
  if (!id || merged.reason !== 'retry') return null;
  const t = getTask(id);
  if (!t) throw new Error('task-not-found：retry 原记录不存在');
  const st = normalizeTaskStatus(t.status);
  // resume 重入：retry 已写 queued 但 worker 尚未认领，幂等返回，不得再次 +attempt。
  if (st === 'queued' && String(t.reason || '') === 'retry') {
    merged.attempt = Number(t.attempt || 1);
    return t;
  }
  if (!['failed', 'timeout'].includes(st)) throw new Error('retry-not-terminal：仅 failed/timeout 可 retry');
  const attempt = Number(t.attempt || 1) + 1;
  const nowIso = new Date().toISOString();
  await updateTask(id, {
    status: 'queued', phase: 'queue-wait', reason: 'retry', attempt, error: '',
    queuedAt: nowIso,
    resumePhase: '',
    cid: '',
    conversationId: '',
    userMsgBaseline: 0,
    assistantMsgBaseline: 0,
    monitor: { lastCheckAt: '', pageState: 'missing', answerState: 'none', unknownSince: null, pageMissingTicks: 0, resumeAttempts: 0, lastError: '' },
  });
  merged.attempt = attempt;
  return getTask(id);
}

export async function runTool(agentId, name, args) {
  // 0.8.10-fixed-v4：评审固定会话；requestedAgentId 只作审计，不决定 conversationId。
  const priorTaskId = String((args && (args.retryTaskId || args.resumeTaskId)) || '');
  const priorTask = priorTaskId ? getTask(priorTaskId) : null;
  const requestedAgentId = String((args && args.requestedAgentId) || (priorTask && priorTask.requestedAgentId) || agentId || '');
  const preRec = listAgentRecords()[normalizeAgentId(agentId)] || {};
  const repaired = repairTaskInput({
    name,
    agentId,
    args: { ...(args || {}) },
    serverVersion: readServerVersion(),
    code: String(preRec.code || ''),
    fileExists: (p) => {
      const abs = path.isAbsolute(p) ? p : path.resolve(ROOT, p);
      try { return fs.statSync(abs).isFile(); } catch { return false; }
    },
  });
  agentId = repaired.agentId;
  const merged = { ...repaired.args, agentId };
  const repairs = repaired.repairs.slice();
  const addRepair = (field, action, detail = '') => {
    if (repairs.some((r) => r && r.field === field && r.action === action)) return;
    repairs.push({ field, action, detail: String(detail).slice(0, 200) });
  };
  if (name === 'glm_review') {
    if (merged.isolate === true) addRepair('isolate', 'ignored-for-review');
    const mode = reviewReuseMode();
    if (mode === 'agent' && /^plugin-review-/.test(agentId)) {
      throw new Error('plugin-review- 为保留评审命名空间；reviewReuse=agent 时禁止调用方使用该前缀');
    }
    const version = normalizeContext(merged).version;
    merged.requestedAgentId = requestedAgentId;
    if (mode !== 'agent') {
      const canonical = reviewSessionAgentId(merged.files, version, mode);
      if (canonical) {
        if (canonical !== agentId) addRepair('agentId', 'session-reused', canonical);
        agentId = canonical;
        merged.agentId = canonical;
        if (merged.done === true) {
          merged.done = false;
          addRepair('done', 'ignored-for-review');
        }
      }
    }
  } else {
    merged.requestedAgentId = requestedAgentId;
  }
  if (!repaired.ok) {
    const fatalTask = await createTask({
      agentId,
      requestedAgentId,
      kind: name === 'glm_review' ? 'review' : (name === 'glm_self_review' ? 'self-review' : 'ask'),
      version: String(merged.version || readServerVersion()),
      batch: String(merged.batch || 'default'),
      status: 'failed',
      phase: 'failed',
      reason: 'no-content',
      error: 'no-content：没有可发送的文字或文件，无法调度',
      inputRepairs: repairs,
    });
    return {
      ok: false,
      taskId: fatalTask.taskId,
      status: 'failed',
      errorCode: 'no-content',
      repairs,
      hint: '任务已记录但无可执行内容；补充 prompt/instruction 或有效文件后可 retry',
    };
  }
  const isDedupTool = name === 'glm_ask' || name === 'glm_review';
  const dedupKind = name === 'glm_review' ? 'review' : 'ask';
  const timeoutSec = Number(merged.timeoutSec) || (name === 'glm_review' ? 900 : 600);
  let realHashPromise = null;
  const getRealHash = () => {
    if (!realHashPromise) {
      realHashPromise = computeRequestHash({
        agentId,
        kind: dedupKind,
        version: String(merged.version || readServerVersion()),
        batch: String(merged.batch || 'default'),
        prompt: String(merged.prompt || ''),
        instruction: String(merged.instruction || ''),
        files: Array.isArray(merged.files) ? merged.files : [],
        model: String(readConfig().model || ''),
        allowExternal: !!merged.allowExternal,
      });
    }
    return realHashPromise;
  };
  const patch = (taskId) => ({
    taskId,
    agentId,
    requestedAgentId: String(merged.requestedAgentId || requestedAgentId || ''),
    kind: dedupKind,
    version: String(merged.version || readServerVersion()),
    batch: String(merged.batch || 'default'),
    attempt: Number(merged.attempt || 1),
    reason: String(merged.reason || ''),
    title: String(merged.title || ''),
    prompt: String(merged.prompt || ''),
    instruction: String(merged.instruction || ''),
    files: Array.isArray(merged.files) ? merged.files : [],
    promptId: String(merged.promptId || '').trim() || undefined,
    inputRepairs: repairs,
    status: 'queued',
    phase: 'received',
  });
  const wantDone = !!merged.done;
  let filesMetaPromise = null;
  const getFilesMeta = () => {
    if (!filesMetaPromise) {
      filesMetaPromise = (async () => {
        const out = [];
        for (const f of Array.isArray(merged.files) ? merged.files : []) {
          const d = fileContentDigest(f);
          out.push({ name: d.name, size: d.size, sha256: d.sha256 });
        }
        return out;
      })();
    }
    return filesMetaPromise;
  };
  const buildPatch = async (taskId) => ({ ...patch(taskId), requestFiles: await getFilesMeta() });
  const handleDone = async (task) => {
    const r = await requestDone(task.taskId, wantDone);
    if (r && r.needsDone) await claimAndApplyDone(task);
  };
  const waitAttached = async (task) => {
    await handleDone(task);
    auditLog({ action: 'dedup-attach', requestedAgentId: merged.requestedAgentId || agentId, agentId: task.agentId || agentId, taskId: task.taskId });
    if (merged.async === true) {
      return {
        taskId: task.taskId, status: task.status, phase: task.phase, agentId,
        promptId: task.promptId, reused: true, reuseMode: 'attached', attached: true,
      };
    }
    const finished = await waitTaskTerminal(task.taskId, timeoutSec);
    if (!finished) throw new Error('attached-task-missing：' + task.taskId);
    const st = normalizeTaskStatus(finished.status);
    if (st === 'done') return attachedResult(finished);
    if (st === 'queued' || st === 'running') {
      return { taskId: task.taskId, status: st, phase: finished.phase, queued: true, reused: true, reuseMode: 'attached', attached: true, agentId };
    }
    throw new Error('attached-task-failed：' + st + ' ' + String(finished.error || ''));
  };
  const dedupLookup = async () => (merged.force ? '' : await getRealHash());
  const conflictError = () => new Error('prompt-id-conflict：同一 promptId 对应不同请求内容，请换 promptId');

  if (!isDedupTool) return callTool(name, merged);

  // promptId 预检：冲突不退回，自动改号并继续。
  const rewritePromptId = (why) => {
    const base = String(merged.promptId || 'task');
    merged.promptId = (base + '-r' + Date.now().toString(36)).slice(0, 64);
    repairs.push({ field: 'promptId', action: why, detail: merged.promptId });
  };
  const createWithRepair = async (allowDone) => {
    let created = await createTaskDedup(await buildPatch(undefined), { requestHash: await dedupLookup(), ttlSec: dedupTtlSec(), allowDone });
    if (created.dedup === 'conflict') {
      rewritePromptId('conflict-reassigned');
      created = await createTaskDedup(await buildPatch(undefined), { requestHash: await dedupLookup(), ttlSec: dedupTtlSec(), allowDone });
      if (created.dedup === 'conflict') {
        merged.promptId = '';
        repairs.push({ field: 'promptId', action: 'conflict-dropped', detail: '改用内容哈希去重' });
        created = await createTaskDedup(await buildPatch(undefined), { requestHash: await dedupLookup(), ttlSec: dedupTtlSec(), allowDone });
      }
    }
    return created;
  };
  let legacy = null;
  if (String(merged.promptId || '').trim()) {
    const existing = findTaskByPrompt(String(merged.promptId).trim(), agentId);
    if (existing) {
      const hash = await getRealHash().catch(() => '');
      if (merged.force) rewritePromptId('force-reassigned');
      else if (existing.requestHash && hash && existing.requestHash !== hash) rewritePromptId('conflict-reassigned');
      else if (!existing.requestHash) legacy = existing;
    }
  }
  if (legacy) {
    const st = normalizeTaskStatus(legacy.status);
    const finished = Date.parse(legacy.finishedAt || legacy.updatedAt || '') || 0;
    const legacyTtl = dedupTtlSec() * 1000;
    if (st === 'done' && String(legacy.result || '').trim() && legacyTtl > 0 && finished && Date.now() - finished <= legacyTtl) {
      await handleDone(legacy);
      return taskToResult(legacy, { reuseMode: 'cached', promptId: legacy.promptId });
    }
    if (st === 'queued' || st === 'running') return waitAttached(legacy);
  }

  if (merged.async === true) {
    return (async () => {
      let created;
      if (merged.dedup === false) {
        await prepareRetryTaskInService(merged);
        created = { task: await createTask(await buildPatch(merged.retryTaskId || merged.resumeTaskId)), dedup: 'new' };
      } else {
        created = await createWithRepair(true);
        if (created.dedup === 'done') {
          const pendingAtt = await dedupDonePending(created.task, {
            hasPending: () => PENDING_RENAMES.has(agentId),
            handleDone,
            attachedResult,
          });
          if (pendingAtt) return pendingAtt;
          const ctx = await contextSame(created.task, agentId);
          if (ctx.ok) {
            await handleDone(created.task);
            const replay = await replayTask(created.task, ctx);
            if (replay) return replay;
          }
          created = await createWithRepair(false);
        }
        if (created.dedup === 'active') return waitAttached(created.task);
      }
      const task = created.task;
      LOCAL_TASKS.add(task.taskId);
      const work = (async () => enqueue(agentId, async () => {
        LOCAL_TASKS.add(task.taskId);
        await waitPendingRename(agentId);
        let gateHeld = false;
        let stopHeartbeat = () => {};
        try {
          if (!await verifyRequestFiles(task)) return { __terminal: true };
          const prep = preAllocationNeeded(agentId, merged) ? await waitForPageCapacity(task) : await preparePageForTask(task, agentId);
          if (!prep.ok) {
            const p = terminalTaskPatch(prep.reason);
            if (p) await updateTask(task.taskId, p);
            return { __terminal: true };
          }
          const gate = await acquireGateWithDeadline(task);
          if (!gate.ok) {
            const p = terminalTaskPatch(gate.reason);
            if (p) await updateTask(task.taskId, p);
            return { __terminal: true };
          }
          gateHeld = true;
          if (!await claimTaskRunning(task.taskId)) return { __terminal: true };
          stopHeartbeat = startTaskHeartbeat(task.taskId);
          try {
            return await callTool(name, { ...merged, async: false, taskId: task.taskId });
          } catch (e) {
            const msg = String(e && e.message || e);
            if (/window-full/i.test(msg)) {
              await updateTask(task.taskId, { status: 'failed', phase: 'failed', reason: 'window-full', error: msg });
              return { __terminal: true };
            }
            throw e;
          }
        } finally { stopHeartbeat(); if (gateHeld) taskGate.release(); }
      }))();
      work.then(
        async (result) => {
          try {
            if (result && result.__terminal) return;
            const cur = getTask(task.taskId) || {};
            if (['done', 'failed', 'timeout', 'canceled', 'abandoned'].includes(normalizeTaskStatus(cur.status))) return;
            await finishTask(task, result);
          } finally { LOCAL_TASKS.delete(task.taskId); }
        },
        async (e) => {
          try {
            const cur = getTask(task.taskId) || {};
            if (['done', 'failed', 'timeout', 'canceled', 'abandoned'].includes(normalizeTaskStatus(cur.status))) return;
            const msg = String((e && e.message) || e);
            if (/page-budget-full|window-full/.test(msg)) {
              try { await finalizeTask(task.taskId, 'timeout', '', 'page-budget-timeout'); } catch { /* ignore */ }
              return;
            }
            const queued = normalizeTaskStatus(cur.status) === 'queued';
            await updateTask(task.taskId, {
              status: 'failed', phase: 'failed',
              reason: queued ? 'preflight-failed' : (cur.reason || 'failed'),
              error: msg,
            }).catch(() => {});
          } finally { LOCAL_TASKS.delete(task.taskId); }
        }
      ).catch(() => {});
      scheduleReclaim('task:' + task.taskId);
      return { taskId: task.taskId, status: 'queued', phase: 'received', agentId, promptId: task.promptId };
    })();
  }

  let created;
  if (merged.dedup === false) {
    await prepareRetryTaskInService(merged);
    created = { task: await createTask(await buildPatch(merged.retryTaskId || merged.resumeTaskId)), dedup: 'new' };
  } else {
    created = await createWithRepair(true);
    if (created.dedup === 'done') {
      const pendingAtt = await dedupDonePending(created.task, {
        hasPending: () => PENDING_RENAMES.has(agentId),
        handleDone,
        attachedResult,
      });
      if (pendingAtt) return pendingAtt;
      const ctx = await contextSame(created.task, agentId);
      if (ctx.ok) {
        await handleDone(created.task);
        const replay = await replayTask(created.task, ctx);
        if (replay) return replay;
      }
      created = await createWithRepair(false);
    }
    if (created.dedup === 'active') return waitAttached(created.task);
  }
  const syncTask = created.task;
  const queueAsync = (reason) => {
    const q = runTool(agentId, name, { ...merged, async: true, dedup: false, retryTaskId: syncTask.taskId, attempt: syncTask.attempt, reason: 'queue-wait' });
    q.catch(() => {});
    return { taskId: syncTask.taskId, status: 'queued', phase: 'queue-wait', reason, queued: true, agentId };
  };
  let gateHeld = false;
  const p = enqueue(agentId, async () => {
    await waitPendingRename(agentId);
    if (!taskGate.tryAcquire()) return queueAsync('concurrency-full');
    gateHeld = true;
    LOCAL_TASKS.add(syncTask.taskId);
    let stopHeartbeat = () => {};
    try {
      if (!await verifyRequestFiles(syncTask)) return { __terminal: true };
      const prep = preAllocationNeeded(agentId, merged) ? await waitForPageCapacity(syncTask, 5000) : await preparePageForTask(syncTask, agentId, 5000);
      if (!prep.ok) {
        gateHeld = false;
        taskGate.release();
        if (prep.reason === 'canceled') return { __terminal: true };
        return queueAsync(prep.reason === 'window-full' ? 'window-full' : 'page-budget-full');
      }
      if (!await claimTaskRunning(syncTask.taskId)) {
        const cur = getTask(syncTask.taskId) || {};
        return { ok: false, taskId: syncTask.taskId, status: cur.status || 'unknown', phase: cur.phase || '', errorCode: 'claim-failed' };
      }
      stopHeartbeat = startTaskHeartbeat(syncTask.taskId);
      const result = await callTool(name, { ...merged, taskId: syncTask.taskId });
      const finished = await finishTask(syncTask, result);
      await markTaskDelivered(syncTask.taskId, 'sync');
      return {
        ...result,
        taskId: syncTask.taskId,
        conversationId: (finished && finished.conversationId) || result.conversationId,
        windowId: Number((finished && finished.windowId) || result.windowId || 0) || 0,
      };
    } catch (e) {
      const cur = getTask(syncTask.taskId) || {};
      const msg = String(e && e.message || e);
      if (!['done', 'failed', 'timeout', 'canceled', 'abandoned'].includes(normalizeTaskStatus(cur.status))) {
        if (/page-budget-full|window-full/.test(msg)) {
          try { await finalizeTask(syncTask.taskId, 'timeout', '', 'page-budget-timeout'); } catch { /* ignore */ }
        } else {
          const queued = normalizeTaskStatus(cur.status) === 'queued';
          await updateTask(syncTask.taskId, {
            status: 'failed', phase: 'failed',
            reason: queued ? 'preflight-failed' : 'failed',
            error: msg,
          }).catch(() => {});
        }
      }
      throw e;
    } finally {
      stopHeartbeat();
      LOCAL_TASKS.delete(syncTask.taskId);
      if (gateHeld) { gateHeld = false; taskGate.release(); }
    }
  });
  p.then(
    () => scheduleReclaim('tool:' + name),
    () => scheduleReclaim('tool:' + name)
  ).catch(() => {});
  return p;
}

// 0.9.0 P0-0：重启/中断后收集 worker（不重发 prompt；按 cid 重开页面等原后台生成完成并落 done/available）。
let recoverCollectorHooks = null;
export function configureRecoverCollectorTest(hooks) { recoverCollectorHooks = hooks && typeof hooks === 'object' ? hooks : null; }
const RECOVER_COLLECTING = new Set();
const RECOVER_COLLECTOR_LAST = new Map();
export function recoveryCollectingSnapshot() { return [...RECOVER_COLLECTING]; }
export function startRecoverCollector(task, { force = false } = {}) {
  if (!task || !task.taskId) return false;
  const tid = String(task.taskId);
  if (RECOVER_COLLECTING.has(tid)) return false;
  const last = RECOVER_COLLECTOR_LAST.get(tid) || 0;
  if (!force && Date.now() - last < 5000) return false;
  RECOVER_COLLECTOR_LAST.set(tid, Date.now());
  RECOVER_COLLECTING.add(tid);
  LOCAL_TASKS.add(tid);
  const q = enqueue(task.agentId, async () => {
    let gateHeld = false;
    let stopHeartbeat = () => {};
    try {
      if (recoverCollectorHooks && typeof recoverCollectorHooks.run === 'function') {
        await recoverCollectorHooks.run(task);
        return;
      }
      const gateGot = await acquireGateForRecover();
      if (!gateGot) {
        await updateTask(tid, { monitor: { ...(task.monitor || {}), lastRecoverError: 'gate-timeout' } }).catch(() => {});
        return;
      }
      gateHeld = true;
      stopHeartbeat = startTaskHeartbeat(tid);
      const cid = taskCid(task);
      if (!cid) return;
      const page = await recoverTaskPage(task, { reason: 'collector' });
      if (!page || !page.webSocketDebuggerUrl) return;
      let ws = page.webSocketDebuggerUrl;
      const baseline = { beforeUsers: Number(task.userMsgBaseline || 0), beforeAnswers: Number(task.assistantMsgBaseline || 0) };
      const maxTtl = Math.max(60, Number(readConfig().taskMaxTtlSec) || 3600) * 1000;
      const created = Date.parse(task.createdAt || '') || Date.now();
      const deadline = Math.min(Date.now() + 900000, created + maxTtl + 600000);
      try {
        const reply = await waitWithPageRecovery({
          waitOnce: ({ remainingSec }) => waitForReply(ws, baseline, Math.max(10, remainingSec), cid),
          recoverPage: async () => {
            const np = await recoverTaskPage(getTask(tid) || task, { reason: 'collector' });
            if (!np || !np.webSocketDebuggerUrl) throw new Error('recover-page-failed');
            ws = np.webSocketDebuggerUrl;
          },
          deadline,
          maxAttempts: 4,
          log: ({ attempt, error }) => auditLog({ action: 'recover-collector-retry', taskId: tid, attempt, error: String((error && error.message) || error).slice(0, 180) }),
        });
        if (reply && reply.ok && String(reply.text || '').trim()) {
          await finalizeAndDone(tid, String(reply.text), 'resume-collect');
        } else {
          await finalizeTask(tid, 'timeout', '', 'recover-timeout');
        }
      } catch (e) {
        const msg = String((e && e.message) || e);
        if (/answer-stopped|回复已停止/.test(msg)) await finalizeTask(tid, 'failed', '', 'answer-stopped');
        else if (/reply-timeout|等待回复超时|timeout|超时/i.test(msg)) await finalizeTask(tid, 'timeout', '', 'recover-timeout');
        else {
          const cur = getTask(tid) || task;
          await updateTask(tid, { monitor: { ...(cur.monitor || {}), lastRecoverError: msg.slice(0, 180), lastCheckAt: new Date().toISOString() } }).catch(() => {});
        }
      }
    } catch (e) {
      auditLog({ action: 'recover-collector-error', taskId: tid, error: String((e && e.message) || e).slice(0, 180) });
    } finally {
      stopHeartbeat();
      if (gateHeld) { try { taskGate.release(); } catch { /* ignore */ } }
      LOCAL_TASKS.delete(tid);
      RECOVER_COLLECTING.delete(tid);
    }
  });
  q.catch(() => {});
  return true;
}

// 0.8.8：进程重启后，queued 任务没有原 worker。ask/review 自动恢复；self-review 需重新上传，标 abandoned 等待人工重提。
let RESUMING = false;

async function resumeOrphanedTasksInner({ boot = false } = {}) {
  const all = Object.values(readTasks().tasks || {});
  for (const t of all) {
    if (normalizeTaskStatus(t.status) !== 'running' || LOCAL_TASKS.has(t.taskId) || RECOVER_COLLECTING.has(t.taskId)) continue;
    const phase = String(t.phase || '');
    const cid = taskCid(t);
    if (/^recover-wait$/i.test(phase)) {
      if (cid) {
        clearRecoverPendingAllocation(t);
        try { releaseWrite(t.agentId); } catch { /* ignore */ }
        startRecoverCollector(t);
      }
      continue;
    }
    if (heartbeatAgeSec(t) <= 60) continue;
    if (/sending|sent|generating|monitor|wait-reply|retrying/i.test(phase)) {
      if (cid && !/^sending$/i.test(phase)) {
        clearRecoverPendingAllocation(t);
        const nowIso = new Date().toISOString();
        const updated = await updateTask(t.taskId, {
          status: 'running', phase: 'recover-wait', reason: 'interrupted', resumePhase: phase,
          heartbeatAt: nowIso, updatedAt: nowIso,
          monitor: { ...(t.monitor || {}), recoveredAt: nowIso, unknownSince: null, pageMissingTicks: 0, lastRecoverError: '' },
        }, { recovery: true }).catch(() => null);
        if (updated) {
          try { auditLog({ action: 'resume-collect', taskId: t.taskId, agentId: t.agentId, cid, resumePhase: phase }); } catch { /* ignore */ }
          startRecoverCollector(getTask(t.taskId) || updated);
        } else {
          await updateTask(t.taskId, { status: 'timeout', phase: 'timeout', deliveryState: 'expired', reason: 'resume-uncertain', error: '执行链中断且可能已发送，禁止重发，请用户本人确认会话' });
        }
      } else {
        await updateTask(t.taskId, { status: 'timeout', phase: 'timeout', deliveryState: 'expired', reason: 'resume-uncertain', error: '执行链中断且可能已发送，禁止重发，请用户本人确认会话' });
      }
    } else {
      await updateTask(t.taskId, { status: 'queued', phase: 'queued', reason: 'interrupted', error: '', resumePhase: phase }, { recovery: true });
    }
  }
  const tasks = Object.values(readTasks().tasks || {})
    .filter((t) => normalizeTaskStatus(t.status) === 'queued' && !LOCAL_TASKS.has(t.taskId))
    .filter((t) => (t.reason === 'interrupted' || t.reason === 'retry' || t.reason === 'queue-wait' || t.resumePhase) && (boot || taskAgeSec(t) > 60));
  const resumed = [];
  const abandoned = [];
  for (const t of tasks) {
    if (/sending|sent|generating|monitor|wait-reply|retrying|recover-wait/i.test(String(t.resumePhase || ''))) {
      if (taskCid(t) && !/^sending$/i.test(String(t.resumePhase || ''))) {
        clearRecoverPendingAllocation(t);
        const nowIso = new Date().toISOString();
        const updated = await updateTask(t.taskId, {
          status: 'running', phase: 'recover-wait', reason: 'interrupted',
          heartbeatAt: nowIso, updatedAt: nowIso,
          monitor: { ...(t.monitor || {}), recoveredAt: nowIso, unknownSince: null, pageMissingTicks: 0, lastRecoverError: '' },
        }, { recovery: true }).catch(() => null);
        if (updated) {
          try { auditLog({ action: 'resume-collect', taskId: t.taskId, agentId: t.agentId, cid: taskCid(t), resumePhase: String(t.resumePhase || '') }); } catch { /* ignore */ }
          startRecoverCollector(getTask(t.taskId) || updated); resumed.push(t.taskId); continue;
        }
      }
      await updateTask(t.taskId, { status: 'timeout', phase: 'timeout', deliveryState: 'expired', reason: 'resume-uncertain', error: '进程重启：原 attempt 可能已发送，禁止重发；请用户本人确认会话' });
      abandoned.push(t.taskId);
      continue;
    }
    if (t.kind === 'self-review') {
      LOCAL_TASKS.add(t.taskId);
      setTimeout(() => {
        runTool('unused', 'glm_self_review', {
          resumeTaskId: t.taskId,
          attempt: Number(t.attempt || 1),
          version: t.version || undefined,
          batch: t.batch || undefined,
          title: t.title || '',
          instruction: t.instruction || '',
          files: t.files || [],
          timeoutSec: 900,
        }).catch(async (e) => {
          await updateTask(t.taskId, { status: 'failed', phase: 'failed', reason: 'resume-failed', error: String(e && e.message || e) });
        }).finally(() => { LOCAL_TASKS.delete(t.taskId); });
      }, 0).unref?.();
      resumed.push(t.taskId);
      continue;
    }
    try {
      // 0.8.10-fixed：进程被杀时写锁可能残留，恢复前清理，避免 self-held 阻止重跑。
      try { releaseWrite(t.agentId); } catch { /* ignore */ }
      await runTool(t.agentId, t.kind === 'review' ? 'glm_review' : 'glm_ask', {
        async: true,
        dedup: false,
        retryTaskId: t.taskId,
        resumeTaskId: t.taskId,
        attempt: Number(t.attempt || 1),
        requestedAgentId: t.requestedAgentId || '',
        version: t.version || undefined,
        batch: t.batch || undefined,
        title: t.title || '',
        prompt: t.prompt || '',
        instruction: t.instruction || '',
        files: t.files || [],
        reason: t.reason === 'retry' ? 'retry' : 'queue-wait',
      });
      resumed.push(t.taskId);
    } catch (e) {
      await updateTask(t.taskId, { status: 'failed', phase: 'failed', reason: 'resume-failed', error: String(e && e.message || e) });
    }
  }
  return { resumed, abandoned };
}

export async function resumeOrphanedTasks(opts = {}) {
  const boot = !!(opts && opts.boot);
  if (RESUMING) return { resumed: [], abandoned: [], busy: true };
  RESUMING = true;
  try {
    return await resumeOrphanedTasksInner({ boot });
  } finally {
    RESUMING = false;
  }
}
