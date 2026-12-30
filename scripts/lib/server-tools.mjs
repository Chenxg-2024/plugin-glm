import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { appendJsonLog } from './log-rotate.mjs';
import { ensureChromeReady } from './heal.mjs';
import { ensureChromeForWork, chromeHealthLive, noteChromeLoginState } from './chrome-lifecycle.mjs';
import { normalizeLegacyErrorCode, retryAfterSecOf, canAutoRetry, recoveryClass, detectFlapping, onRecovered as autoRecoveryOnRecovered, exhaustedNextAction, rearmForExternalChange, rearmForUser, initialAutoRecovery, normalizeAutoRecovery } from './auto-recovery.mjs';
import { digestFiles } from './fast-digest.mjs';
import { MAX_UPLOAD_FILES, MAX_UPLOAD_TOTAL_BYTES } from './upload-pipeline.mjs';
import { buildPageDrift, classifyDriftFailure, clampUploadTimeoutSec, decideDriftRecovery, decidePageActivation } from './scheduler-resilience.mjs';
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
  computePageBudget,
  acquirePageSlot,
  releasePageSlot,
} from './agent-sessions.mjs';
import {
  pageStatus,
  ensureLoggedIn,
  ensureChatMode,
  ensureDeepModel,
  ensureModelTier,
  MODEL_TIERS,
  modelTierOf,
  isModelTierText,
  newChat,
  startPrompt,
  waitForReply,
  sendPrompt,
  uploadAndAsk,
  listSidebarSessions,
  bindSidebarSession,
  renameSession,
  verifyRenameAfterRefresh,
  readRenameTitleByCid,
  buildDoneTitle,
  parseSessionTitle,
  DETECT_GENERATING_JS,
  ANSWER_EXTRACT_SOURCE,
} from './glm-page.mjs';
import { markInFlight, unmarkInFlight, markRenamePending, unmarkRenamePending, tabsHealth, touchTab } from './tab-registry.mjs';
import { createTask, createTaskDedup, updateTask, completeTask, finalizeTask, markDelivered, migrateLegacyDeliveryFields, mutateTasks, requestDone, claimDoneApply, renewDoneClaim, clearDoneClaim, markDoneApplied, markDoneWarning, touchTask, getTask, readTasks, findTaskByPrompt, latestTaskForAgent, recentTaskResults, normalizeTaskStatus, displayTaskState, taskAgeSec, heartbeatAgeSec, claimTask, renewTaskLease, markTaskRetry, markTaskBlocked, cancelTask, newTaskId, validateStatePhase, TERMINAL_STATES, transitionTask, runLegacyBlockedMigration, rearmTaskRecovery, expireStaleTasks as expireStaleTasksStore, suspendTask, resumeTask } from './task-store.mjs';
import { computeRequestHash, fileContentDigest, candidateSummary, findSimilarCandidates, dedupAgentScope, normalizeRootDir } from './request-dedup.mjs';
import { scanFilesForRectification, scanFilesForRectificationAsync, genericUploadRectification, genericWafRectification, rectificationScanRules, rectificationFromScannedFiles } from './rectification-kb.mjs';
import { preflightDigestScan as rustPreflightDigestScan } from './scheduler-core.mjs';
import { listResults as listCachedResults, cacheInfo, getResult as getCachedTaskResult, putResult as putCachedTaskResult, markDelivered as markCachedDelivered, findResultByRequestHash, cleanupExpired as cleanupExpiredResults } from './task-result-cache.mjs';
import { recordSelfAction, hasRecentSelfAction, configureSelfActionLog, resetSelfActionLog } from './self-action-log.mjs';
import { noPageStatusFields, readAgentReclaimAt } from './status-semantics.mjs';
import { waitWithPageRecovery } from './wait-recovery.mjs';
import { writeDiagnostic, sanitizePage, textFingerprint } from './task-diagnostics.mjs';
import { sortDuplicateCandidates, chooseReuseCandidate, makeInvalidTargetError, readSchedulerConfig, registerBlockedProbe, registerTaskRunner } from './task-scheduler.mjs';
import { regenerateLastAnswer, probePageReply, pageSnapshot, promptFingerprint } from './glm-page.mjs';
import { effectiveProviderConfig, resolveExecutionPlan } from './provider-runtime.mjs';
import { cacheProfileKey } from './provider-plan.mjs';
import { applyTaskProviderOutcome, applySvgRedelegation } from './provider-task-state.mjs';
import { ensureQwenPage as qwenEnsurePage, qwenLoginStatus, qwenApplySelection, qwenNewChat, qwenSendPrompt, qwenWaitReply, QWEN_URL as QWEN_PAGE_URL } from './qwen-page.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');
const CONFIG_FILE = path.join(ROOT, 'config.json');

// 资源清理统一入口：closeManagedTab 抛错/返回 false 时留 agent-audit，不升级为任务失败。
async function closeManagedTabSafely(targetId, reason) {
  const id = String(targetId || '');
  if (!id) return false;
  try { recordSelfAction({ tabId: id, targetId: id, action: 'close', reason }); } catch { /* ignore */ }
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

// T-10b：任务事件（done/suspend）同步释放页占用并关空白页（0s，无定时器；只关空白页，非空白保留）
async function releasePagesAfterTaskEvent(agentId, reason = 'event') {
  try {
    const bs = await import('./blank-tab-sweep.mjs');
    await bs.sweepBlankTabs({ graceSec: 0, reason: 'event', keepAtLeastOneTab: true, releaseAgentId: String(agentId || '') });
  } catch { /* ignore */ }
}
async function suspendTaskEv(taskId, opts = {}) {
  const r = await (suspendTask)(taskId, opts);
  try { const t = getTask(taskId); if (t && normalizeTaskStatus(t.status) === 'suspended') await releasePagesAfterTaskEvent(t.agentId, 'suspend'); } catch { /* ignore */ }
  return r;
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

function maxStoppedRegen() {
  try {
    const raw = readConfig().maxAnswerStoppedRegen;
    if (raw === undefined || raw === null || raw === '') return 3;
    const v = Number(raw);
    return Number.isFinite(v) && v >= 0 ? Math.floor(v) : 3;
  } catch { return 3; }
}

const ANSWER_STOPPED_LIMIT_NEXT = '回答多次被停止且重新生成无效，已停止自动重试；请检查该会话页面/模型后手动处理，或调用 glm_cancel 取消';

// 0.10.1：三路发送证据判定（不依赖可能为空的 resumePhase；sending 且无 cid/baseline 视为未发送）。
// P0 修复（WorkBuddy 会话 92f83f0e…）：baseline 是页面既有消息数（复用会话页可 >0），不能当“本任务已发送”证据；
// 只有 cid / 已发送阶段 / conversationUserCount > baseline / sendSubmitAt|sendBinding 才算已发送/不确定。
export function hasSentEvidence(task) {
  const t = task || {};
  const cid = String(t.cid || t.conversationId || '');
  const lb = t.latestBaseline && typeof t.latestBaseline === 'object' ? t.latestBaseline : {};
  const users = Number(lb.userMsgBaseline ?? t.userMsgBaseline ?? 0) || 0;
  const answers = Number(lb.assistantMsgBaseline ?? t.assistantMsgBaseline ?? 0) || 0;
  const rpRaw = String(t.resumePhase || '').toLowerCase();
  const phRaw = String(t.phase || '').toLowerCase();
  const KNOWN_PHASES = ['received', 'queued', 'claimed', 'preparing', 'uploading', 'page-wait', 'queue-wait', 'retrying', 'sending', 'sent', 'generating', 'waiting_answer', 'recovering_page', 'recover-wait', 'monitor', 'wait-reply', 'wait_reply', 'answer_stopped'];
  const rp = rpRaw || (KNOWN_PHASES.includes(phRaw) ? phRaw : '');
  const convUsers = Number(t.conversationUserCount ?? 0) || 0;
  if (cid) return { state: 'sent', cid };
  if (convUsers > users) return { state: 'sent', cid: '' };
  // R1c P2-3：旧阶段名 monitor / wait-reply（wait_reply）按已发送阶段保守处理，避免历史任务重启误重排。
  if (['sent', 'generating', 'waiting_answer', 'recovering_page', 'recover-wait', 'monitor', 'wait-reply', 'wait_reply', 'answer_stopped'].includes(rp)) return { state: 'sent', cid: '' };
  // P1-1：发送中需“正向提交证据”（sendSubmitAt：startPrompt 前落盘）才认为可能已发送；无该标记/无 sendBinding 才可判肯定未发送。
  if (rp === 'sending') return { state: (t.sendSubmitAt || t.sendBinding) ? 'uncertain' : 'unsent', cid: '' };
  if (!rp || ['received', 'queued', 'claimed', 'preparing', 'uploading', 'page-wait', 'queue-wait', 'retrying'].includes(rp)) return { state: 'unsent', cid: '' };
  return { state: 'uncertain', cid: '' };
}

const KICK_INFLIGHT = new Set();
let KICK_TEST_HOOKS = null;
let LAUNCH_TEST_HOOK = null;
export function configureKickTest(hooks) { KICK_TEST_HOOKS = hooks && typeof hooks === 'object' ? hooks : null; }
export function configureLaunchTest(fn) { LAUNCH_TEST_HOOK = typeof fn === 'function' ? fn : null; }
function resolveMergedTask(t, getter = getTask) {
  let cur = t;
  let hops = 0;
  while (cur && cur.mergedInto && hops++ < 5) {
    const next = getter(cur.mergedInto);
    if (!next) break;
    cur = next;
  }
  return cur;
}
export function kickBlockedProbe(taskId) {
  const id = String(taskId || '');
  if (!id || KICK_INFLIGHT.has(id)) return false;
  const t = getTask(id);
  if (!t || normalizeTaskStatus(t.status) !== 'blocked') return false;
  if (KICK_TEST_HOOKS) {
    try { if (typeof KICK_TEST_HOOKS.onKick === 'function') KICK_TEST_HOOKS.onKick(id); } catch { /* ignore */ }
    if (KICK_TEST_HOOKS.disabled) return true;
  }
  KICK_INFLIGHT.add(id);
  Promise.resolve().then(() => probeBlockedTasksForScheduler(t, { force: true }))
    .catch(() => {})
    .finally(() => { KICK_INFLIGHT.delete(id); });
  return true;
}

const PROBE_MEM = new Map();
export function probeHealth() {
  return {
    memoSize: PROBE_MEM.size,
    lastAt: PROBE_MEM_LAST.at,
    lastDurationMs: PROBE_MEM_LAST.durationMs,
    checked: PROBE_MEM_LAST.checked,
    recovered: PROBE_MEM_LAST.recovered,
  };
}
const PROBE_MEM_LAST = { at: '', durationMs: 0, checked: 0, recovered: 0 };

// 通用只读探测页：优先复用空闲 spare/probe 页，否则创建 __probe__ 专用页（不写 agents.json 业务记录）。
async function getProbePage() {
  try {
    const tabs = tabsHealth().tabs || {};
    const list = await listTargets();
    for (const [id, meta] of Object.entries(tabs)) {
      if (!meta || !['spare', 'probe'].includes(String(meta.purpose || ''))) continue;
      const hit = list.find((t) => t && t.id === id && t.type === 'page' && /chatglm\.cn/i.test(t.url || ''));
      if (hit) return { ...hit, probeReused: true };
    }
  } catch { /* ignore */ }
  const page = await createManagedChatPage({ url: chatGeneralBase(), agentId: '__probe__', purpose: 'probe', allowOverBudget: true });
  return { ...page, probeNew: true };
}

// B-01（T-13）：漂移判删除前的有界复核（A21 同口径：3 次×700ms 采样，均同源且消息数 0/0 才确认页面清空=会话已删）
export function isConfirmedPageEmptied(samples) {
  const a = Array.isArray(samples) ? samples : [];
  if (a.length < 3) return false;
  return a.every((s) => s && s.sameHost === true && Number(s.users || 0) === 0 && Number(s.answers || 0) === 0);
}
async function confirmPageEmptiedForDeleted(wsUrl) {
  const samples = [];
  for (let k = 0; k < 3; k++) {
    await new Promise((r) => setTimeout(r, 700));
    try {
      const raw = await evaluate(wsUrl, "JSON.stringify({ host: location.hostname, u: document.querySelectorAll('.user-message-item').length, a: document.querySelectorAll('.assistant-message-item').length })", 5);
      const st = JSON.parse(raw || '{}');
      samples.push({ sameHost: /chatglm\.cn$/i.test(String(st.host || '')), users: Number(st.u || 0), answers: Number(st.a || 0) });
    } catch { samples.push({ sameHost: false, users: 0, answers: 0 }); }
  }
  return isConfirmedPageEmptied(samples);
}
// B-01 补正（可测失败注入）：漂移判删除决策——仅三种 adoptBinding 且复核确认清空才判 conversation-deleted；否则回落普通 drift 恢复（不改绑）
export async function decideDriftDeleteAfterRecheck(adoptBinding, confirmEmptiedFn) {
  const binding = String(adoptBinding || '');
  const set = new Set(['page-emptied-session-deleted', 'own-user-message-missing', 'page-lost-empty-cid']);
  if (!set.has(binding)) return 'drift-recover';
  let confirmed = false;
  try { confirmed = typeof confirmEmptiedFn === 'function' ? !!(await confirmEmptiedFn()) : false; } catch { confirmed = false; }
  return confirmed ? 'conversation-deleted' : 'drift-recover';
}
async function waitForReplyWithRecovery({ agentId, page, started, expectedCid, timeoutSec, deadline, setPage, taskId = '', promptText = '', allowStoppedDebounce = false, allowCidAdopt = false, sendBinding = null, onAdoptCid = null }) {
  const end = Number(deadline) || (Date.now() + Math.max(30, Number(timeoutSec) || 600) * 1000);
  let current = page;
  const getPage = () => current;
  let regenAttempts = taskId ? Math.max(0, Number((getTask(taskId) || {}).regenCount || 0)) : 0;
  let recoverRounds = 0;
  const base = () => ({
    beforeUsers: Number((started && started.beforeUsers) ?? 0) || 0,
    beforeAnswers: Number((started && started.beforeAnswers) ?? 0) || 0,
    promptText: promptText || (started && started.promptText) || '',
    // collector / recoverPage 重开后的等待允许去抖确证停止；worker 首次发送起的等待保持严格生成/增长证据。
    stoppedDebounce: allowStoppedDebounce || recoverRounds > 0 || regenAttempts > 0,
  });
  const waitOnce = async ({ remainingSec }) => {
    // targetId 绑定校验：发送绑定 targetId 必须等于当前页 id，否则禁止 cid 采纳（防跨页/跨会话错误采纳）。
    const boundOk = !(sendBinding && sendBinding.targetId) || String(sendBinding.targetId) === String(getPage() && getPage().id || '');
    return waitForReply(
      getPage().webSocketDebuggerUrl,
      base(),
      Math.max(30, Number(remainingSec) || Number(timeoutSec) || 600),
      expectedCid,
      { allowCidAdopt: !!allowCidAdopt && boundOk, sendBinding }
    );
  };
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
      try {
        // P1：先等页面就绪，再间隔二次确认；以“本轮无新增用户消息且无新增回答”判定发送未落地
        // （覆盖空白页与带历史复用页，避免懒加载瞬时 0/0 误判）。
        await waitPageProbe(fresh.webSocketDebuggerUrl, { timeoutSec: 8 });
        // 仅当触发错误是“页内漂移判 send-lost”时才做空页判定；cdp/target-closed/reply-timeout 等重启恢复不在此判 lost（避免历史未渲染误重发）。
        const triggerCode = String((error && (error.code || error.errorCode)) || '');
        const allowLostJudge = triggerCode === 'send-lost-during-wait';
        // 基线绑定 cid：send 起始 cid 与恢复目标 cid 不一致（轮换/adopt）时按新会话 0/0 期望。
        const baseCid = conversationIdFromUrl(String((started && started.url) || ''));
        const sameBaseCid = !baseCid || !cid || baseCid === cid;
        const beforeU = sameBaseCid ? Number((started && started.beforeUsers) ?? 0) : 0;
        const beforeA = sameBaseCid ? Number((started && started.beforeAnswers) ?? 0) : 0;
        let lastPs = null;
        let lostOk = true;
        let foreign = false;
        const wantP = String(promptText || '').replace(/\s+/g, ' ').trim().slice(0, 64);
        for (let k = 0; k < 2; k++) {
          if (k > 0) await new Promise((r) => setTimeout(r, 900));
          lastPs = await pageStatus({ wsUrl: fresh.webSocketDebuggerUrl });
          const grew = !lastPs || Number(lastPs.userMsgCount || 0) > beforeU || Number(lastPs.assistantCount || 0) > beforeA;
          if (!grew) continue;
          // R9（保守）：只要出现任何新增计数就不判“确认丢失”（不重发）；仅当两次探测均无新增时入口才确认 send-lost。
          // 消息文本比对仅用于审计留痕（Markdown/渲染差异不可靠），不参与“重发”决策。
          lostOk = false;
          if (wantP) {
            try {
              const raw = await evaluate(fresh.webSocketDebuggerUrl, `JSON.stringify([...document.querySelectorAll('.user-message-item')].map(n => String(n.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 200)))`, 15);
              const arr = JSON.parse(raw || '[]');
              const own = arr.some((s) => { const t = String(s || '').trim(); return !!t && (t.slice(0, 64) === wantP || t.startsWith(wantP)); });
              if (!own) auditLog({ action: 'task-page-recover-ambiguous', agentId, attempt, targetId: fresh.id, cid, note: 'counts-grew-but-text-unverified' });
            } catch { /* 审计失败不影响继续等待 */ }
          }
          break;
        }
        if (allowLostJudge && lostOk && lastPs) {
          const lost = new Error('send-lost-during-wait：恢复会话页面无本轮新增消息（发送内容未落地），已停止 recover-wait 等待');
          lost.code = 'send-lost-during-wait'; lost.errorCode = 'send-lost-during-wait'; lost.page = { ...lastPs }; lost.lostConfirmed = true;
          auditLog({ action: 'task-page-recover-empty', agentId, attempt, targetId: fresh.id, cid, beforeUsers: beforeU, beforeAnswers: beforeA, foreignMessage: foreign });
          throw lost;
        }
      } catch (probeErr) { if (String((probeErr && probeErr.code) || '') === 'send-lost-during-wait') throw probeErr; /* 探测失败不影响恢复 */ }
      return { landedConfirmed: true };
    } catch (re) {
      auditLog({ action: 'task-page-recover-error', agentId, attempt, error: String((re && re.message) || re).slice(0, 400) });
      throw re;
    }
  };
  for (;;) {
    try {
      const got = await waitWithPageRecovery({
        waitOnce,
        recoverPage,
        deadline: end,
        maxAttempts: 2,
        log: ({ attempt, error }) => auditLog({ action: 'task-page-recover-retry', agentId, attempt, error: String((error && error.message) || error).slice(0, 200) }),
      });
      // P1-B：adoptedCid 必须未被其他 agent 绑定；冲突时拒绝迁移（drift）。
      if (got && got.adoptedCid && String(got.adoptedCid) !== String(expectedCid || '')) {
        const conflict = Object.entries(listAgentRecords()).find(([id, rec]) => id !== agentId && rec && String(rec.conversationId || '') === String(got.adoptedCid));
        if (conflict) {
          const err = new Error('页面会话已漂移：新 cid 已被其他 agent 绑定，已拒绝采纳');
          err.code = 'conversation-drift-during-wait';
          err.errorCode = err.code;
          throw err;
        }
        if (typeof onAdoptCid === 'function') { try { await onAdoptCid(String(got.adoptedCid)); } catch { /* ignore */ } }
      }
      return got;
    } catch (e) {
      const code = String((e && (e.code || e.errorCode)) || '');
      const msg = String((e && e.message) || e || '');
      if (code === 'page-user-interference' || /page-user-interference/.test(msg)) throw e;
      if (code === 'login-required' || /登录已失效|未登录/.test(msg)) {
        const err = e instanceof Error ? e : new Error(msg);
        err.code = 'login-required'; err.page = e && e.page; throw err;
      }
      if (code === 'answer-stopped-limit' || /answer-stopped-limit/.test(msg)) {
        const errL = e instanceof Error ? e : new Error(msg);
        errL.code = 'user-stopped'; errL.errorCode = 'user-stopped'; errL.phase = 'stopped'; errL.recoverable = false; errL.page = e && e.page;
        throw errL;
      }
      // 0.11.6：用户停止/取消回答（去抖确证）→ 不自动重生成，直接抛 user-stopped 交 classifyTaskFailure → resolveStopDecision → suspendTaskEv（挂起，可恢复后重生成）
      const stoppedTimeout = code === 'reply-timeout' && (e && (e.phase === 'stopped' || (e.page && e.page.stopped)));
      if (code === 'answer-stopped-real' || /回复已停止|answer-stopped/.test(msg) || stoppedTimeout) {
        const errS = new Error('user-stopped：回复已停止（用户停止/取消回答）');
        errS.code = 'user-stopped'; errS.errorCode = 'user-stopped'; errS.phase = 'stopped'; errS.page = e && e.page; errS.recoverable = false;
        auditLog({ action: 'answer-stopped-suspend-intent', agentId, taskId, error: msg.slice(0, 120) });
        throw errS;
      }
      if (code === 'reply-timeout' || /等待回复超时/.test(msg)) {
        recoverRounds++;
        if (Date.now() < end) {
          try { await recoverPage(recoverRounds, e); } catch { /* ignore */ }
          await sleep(Math.min(15000, 1000 * Math.min(5, recoverRounds)));
          continue;
        }
        throw e;
      }
      if (code === 'conversation-drift-during-wait' || /页面会话已漂移/.test(msg)) {
        if (e && (e.adoptBinding === 'page-emptied-session-deleted' || e.adoptBinding === 'own-user-message-missing' || e.adoptBinding === 'page-lost-empty-cid')) {
          // 0.11.6 B-01：页面 URL 仍带 cid 但会话消息已清空/本任务消息缺失（会话被删，SPA 未跳转）→ 判 conversation-deleted → rebind
          // 但必须先经 A21 同口径有界复核（3 次×700ms 均同源且 0/0 消息）——瞬时空白/加载慢不判删除（走普通 drift 恢复）
          const wsNow = String((getPage() || {}).webSocketDebuggerUrl || '');
          const driftDecision = await decideDriftDeleteAfterRecheck(e.adoptBinding, async () => (wsNow ? confirmPageEmptiedForDeleted(wsNow) : false));
          if (driftDecision === 'conversation-deleted') {
            const goneE = new Error('conversation-deleted：原会话已被删除或不存在（页面消息清空经 3×700ms 有界复核确认）');
            goneE.code = 'conversation-deleted'; goneE.errorCode = 'conversation-deleted';
            goneE.recoverable = false; goneE.recoveryAction = 'rebind';
            goneE.nextAction = '原会话已删除；自动新建会话并改绑继续（同一任务）';
            auditLog({ action: 'conversation-deleted-detected', taskId, agentId, cid: String(expectedCid || '').slice(0, 16), via: e.adoptBinding, stage: 'wait', recheck: '3x700ms-confirmed' });
            throw goneE;
          }
          auditLog({ action: 'conversation-deleted-unconfirmed', taskId, agentId, via: e.adoptBinding, note: 'bounded-recheck-not-emptied -> fallback drift recovery' });
        }
        recoverRounds++;
        const curT = taskId ? (getTask(taskId) || {}) : {};
        const pNow = getPage() || {};
        const drift = buildPageDrift({
          expectedCid: expectedCid || taskCid(curT) || '',
          currentCid: (e && (e.currentCid || (e.page && e.page.currentCid))) || '',
          targetId: pNow.id || curT.targetId || '',
          stage: 'wait', action: 'readonly-recover', recoverable: false, cause: msg,
        });
        auditLog({ action: 'page-drift-detected', agentId, taskId, expectedCid: drift.expectedCid.slice(0, 16), currentCid: drift.currentCid.slice(0, 16), targetId: drift.targetId, stage: 'wait', recoverRounds });
        if (taskId) {
          try { await updateTask(taskId, { pageDrift: drift, lastRecoveryAction: 'page-drift-detect', errorCode: 'conversation-drift' }, { recovery: true }); } catch { /* ignore */ }
        }
        let recoverErr = null;
        const limit = 5;
        if (recoverRounds <= limit && Date.now() < end) {
          try { await recoverPage(recoverRounds, e); await sleep(800); continue; }
          catch (re) { recoverErr = re; }
        }
        if (recoverErr && recoverErr.code === 'conversation-deleted') {
          // 0.11.6：原会话已被用户删除 → 交 rebind 处理（自动新建会话改绑继续，同一 taskId）
          recoverErr.errorCode = 'conversation-deleted';
          recoverErr.recoverable = false;
          recoverErr.recoveryAction = 'rebind';
          recoverErr.nextAction = '原会话已删除；自动新建会话并改绑继续（同一任务）';
          throw recoverErr;
        }
        const causeKind = classifyDriftFailure(String((recoverErr && recoverErr.message) || msg));
        const decision = decideDriftRecovery({ attempt: recoverRounds, limit, causeKind, recoverSucceeded: false, nowMs: Date.now(), endMs: end });
        if (decision.action === 'retry') {
          await sleep(Math.min(15000, 1000 * Math.min(5, recoverRounds)));
          continue;
        }
        const err = e instanceof Error ? e : new Error(msg);
        err.code = decision.errorCode; err.errorCode = decision.errorCode; err.recoverable = false; err.noResend = decision.noResend; err.driftCause = causeKind; err.recoveryAction = decision.recoveryAction;
        throw err;
      }
      throw e;
    }
  }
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
  const nowIso = new Date().toISOString();
  // sendSubmitAt：每次新发送尝试先清空；调用方在真正 startPrompt 前立即写入正向提交标记（P1-1）。
  const patch = { phase: 'sending', heartbeatAt: nowIso, sendSubmitAt: '', progress: { stage: 'sending', updatedAt: nowIso } };
  if (Number.isFinite(Number(baseline.userMsgCount))) patch.userMsgBaseline = Number(baseline.userMsgCount);
  if (Number.isFinite(Number(baseline.assistantCount))) patch.assistantMsgBaseline = Number(baseline.assistantCount);
  const out = await updateTask(id, patch);
  if (!out || !out.taskId) throw new Error('sending-persist-failed：发送前无法落盘，已中止发送');
}

// P1-4：worker 在任务页发送前校验模型（不满足则尝试 ensureDeepModel 一次，仍失败→blocked_model；探测页保持只读）。
const MODEL_OK_RE = { glm: /GLM-5\.4/, deep: /深度/ };
function isModelDeepOk(st) {
  const txt = String((st && st.modelButton) || '');
  return MODEL_OK_RE.glm.test(txt) && MODEL_OK_RE.deep.test(txt);
}
// 仅测试：注入发送前模型校验的页面状态/ensureDeepModel（离线覆盖 P1-4 分支；不影响生产默认路径）。
const MODEL_CHECK_TEST = null;
let MODEL_CHECK_HOOKS = null;
export function configureModelCheckTest(hooks) { MODEL_CHECK_HOOKS = hooks && typeof hooks === 'object' ? hooks : null; }
// 0.11.4 模型自动降级（用户 2026-12-24 指令）：
// 初始 GLM-5.4 深度 → 连续忙/报错≥3次 → GLM-5.3 极致 → 再连续≥3次 → GLM-5.3-Flash 极致 → 再≥3次 → 暂停任务5分钟并通知委托方等待/取消。
export const MODEL_PAUSE_MS = 5 * 60 * 1000;
export function isModelTierReady(st, tier) {
  return isModelTierText(st && st.modelButton, tier);
}
export function nextModelTierOnFailure(tier, streak) {
  let t = Math.max(0, Math.min(MODEL_TIERS.length - 1, Number(tier) || 0));
  let s = (Number(streak) || 0) + 1;
  if (s >= 3) {
    if (t < MODEL_TIERS.length - 1) return { tier: t + 1, streak: 0, action: 'degrade' };
    return { tier: t, streak: s, action: 'pause' };
  }
  return { tier: t, streak: s, action: 'retry' };
}
// 回应“服务器被挤爆了/请稍后重试”等模型忙/报错：累计连续失败；≥3 次降一档；第三档仍失败则暂停 5 分钟。
export async function noteModelBusyFailure(taskId) {
  let t = {};
  try { t = getTask(taskId) || {}; } catch { t = {}; }
  let tier = Math.max(0, Math.min(MODEL_TIERS.length - 1, Number(t.modelTier) || 0));
  let streak = (Number(t.modelFailStreak) || 0) + 1;
  if (streak >= 3) {
    if (tier < MODEL_TIERS.length - 1) {
      tier += 1; streak = 0;
      await updateTask(taskId, { modelTier: tier, modelFailStreak: 0, modelLabel: MODEL_TIERS[tier].label }).catch(() => {});
      try { auditLog({ action: 'model-degrade', taskId, tier, model: MODEL_TIERS[tier].label, reason: '模型忙/报错≥3次（服务器被挤爆/请稍后重试）' }); } catch { /* ignore */ }
      return { action: 'degrade', tier, streak: 0 };
    }
    const pauseUntil = new Date(Date.now() + MODEL_PAUSE_MS).toISOString();
    await updateTask(taskId, { modelTier: tier, modelFailStreak: streak, modelPauseUntil: pauseUntil, modelPausedAt: new Date().toISOString() }).catch(() => {});
    try { auditLog({ action: 'model-paused', taskId, tier, model: MODEL_TIERS[tier].label, pauseUntil, reason: '三档模型均忙/报错≥3次' }); } catch { /* ignore */ }
    return { action: 'pause', tier, streak, pauseUntil };
  }
  await updateTask(taskId, { modelTier: tier, modelFailStreak: streak }).catch(() => {});
  return { action: 'retry', tier, streak };
}
export async function ensureTaskModelReady(ws, taskId) {
  const readStatus = async () => {
    const fn = (MODEL_CHECK_HOOKS && typeof MODEL_CHECK_HOOKS.pageStatus === 'function') ? MODEL_CHECK_HOOKS.pageStatus : pageStatus;
    return Promise.resolve().then(() => fn({ wsUrl: ws })).catch((e) => {
      throw Object.assign(new Error('page-status-failed：' + String((e && e.message) || e)), { code: 'cdp-timeout' });
    });
  };
  const setTierFn = async (w, tier) => {
    if (MODEL_CHECK_HOOKS && typeof MODEL_CHECK_HOOKS.ensureModelTier === 'function') return MODEL_CHECK_HOOKS.ensureModelTier(w, tier);
    return ensureModelTier(w, tier);
  };
  let task = {};
  try { task = getTask(taskId) || {}; } catch { task = {}; }
  let tier = Math.max(0, Math.min(MODEL_TIERS.length - 1, Number(task.modelTier) || 0));
  let streak = Math.max(0, Number(task.modelFailStreak) || 0);
  for (let guard = 0; guard < 12; guard++) {
    const st = await readStatus();
    if (isModelTierReady(st, tier)) {
      if (Number(task.modelTier || 0) !== tier) {
        await updateTask(taskId, { modelTier: tier, modelLabel: MODEL_TIERS[tier].label }).catch(() => {});
      }
      return true;
    }
    try { await setTierFn(ws, tier); } catch { /* verified below */ }
    const st2 = await readStatus();
    if (isModelTierReady(st2, tier)) {
      await updateTask(taskId, { modelTier: tier, modelLabel: MODEL_TIERS[tier].label }).catch(() => {});
      return true;
    }
    const next = nextModelTierOnFailure(tier, streak);
    tier = next.tier;
    streak = next.streak;
    if (next.action === 'degrade') {
      await updateTask(taskId, { modelTier: tier, modelFailStreak: 0 }).catch(() => {});
      try { auditLog({ action: 'model-degrade', taskId, tier, model: MODEL_TIERS[tier].label, reason: '连续忙/报错≥3次自动降级' }); } catch { /* ignore */ }
      continue;
    }
    if (next.action === 'pause') {
      const pauseUntil = new Date(Date.now() + MODEL_PAUSE_MS).toISOString();
      await updateTask(taskId, { modelTier: tier, modelFailStreak: streak, modelPauseUntil: pauseUntil, modelPausedAt: new Date().toISOString() }).catch(() => {});
      await markTaskBlocked(taskId, 'blocked_model', {
        reason: 'model-paused', errorCode: 'model-paused',
        nextAction: '模型三档均不可用（GLM-5.4 深度 → GLM-5.3 极致 → GLM-5.3-Flash 极致）；任务暂停 5 分钟并通知委托方：请等待恢复或调用 glm_cancel 取消',
      }).catch(() => {});
      try { auditLog({ action: 'model-paused', taskId, pauseUntil, model: MODEL_TIERS[tier].label }); } catch { /* ignore */ }
      const err = new Error('model-paused：三档模型均不可用，任务已暂停5分钟并通知委托方等待或取消');
      err.code = 'model-paused'; err.taskClassified = true;
      throw err;
    }
    await updateTask(taskId, { modelTier: tier, modelFailStreak: streak }).catch(() => {});
  }
  const err = new Error('model-unavailable：模型校验重试上限');
  err.code = 'model-unavailable'; err.taskClassified = true;
  throw err;
}
export async function ensureModelReadyForSend(ws, taskId) {
  if (!MODEL_CHECK_HOOKS) return ensureTaskModelReady(ws, taskId);
  // 仅测试注入 hooks 时走旧注入路径（保持既有离线回归兼容）
  const readStatus = async () => {
    const fn = (MODEL_CHECK_HOOKS && typeof MODEL_CHECK_HOOKS.pageStatus === 'function') ? MODEL_CHECK_HOOKS.pageStatus : pageStatus;
    return Promise.resolve().then(() => fn({ wsUrl: ws })).catch((e) => {
      throw Object.assign(new Error('page-status-failed：' + String((e && e.message) || e)), { code: 'cdp-timeout' });
    });
  };
  const st0 = await readStatus();
  if (isModelDeepOk(st0)) return true;
  try {
    if (MODEL_CHECK_HOOKS && typeof MODEL_CHECK_HOOKS.ensureDeepModel === 'function') await MODEL_CHECK_HOOKS.ensureDeepModel(ws);
    else await ensureDeepModel(ws);
  } catch { /* retry check below */ }
  const st2 = await readStatus();
  if (isModelDeepOk(st2)) return true;
  await markTaskBlocked(taskId, 'blocked_model', {
    reason: 'model-unavailable', errorCode: 'model-unavailable',
    nextAction: '请确认页面可用 GLM-5.4 深度思考模型；恢复后自动继续',
  }).catch(() => {});
  const err = new Error('model-unavailable：发送前校验 GLM-5.4 深度不可用');
  err.code = 'model-unavailable'; err.taskClassified = true;
  throw err;
}

// 0.10.2 P2-1：startPrompt 明确未发送错误（如 send-lost 已 5s 探测无用户消息）→ 清正向提交标记，恢复未发送可重排/重发语义。
const PRE_SEND_UNSENT_ERRORS = new Set(['send-lost', 'conversation-drift', 'not-blank', 'rename-modal-open-user', 'rename-modal-open', 'no-input', 'send-unavailable']);
export async function clearSendSubmitIfUnsent(taskId, started) {
  if (!taskId || !started || started.ok !== false) return;
  if (!PRE_SEND_UNSENT_ERRORS.has(String(started.error || ''))) return;
  await updateTask(String(taskId), { sendSubmitAt: '' }).catch(() => {});
}

const TASK_ACTIVATED = new Set();
async function maybeActivateTaskPage(taskId, targetId) {
  try {
    const cfg = readConfig();
    const tid = String(taskId || ''); const pid = String(targetId || '');
    if (!tid || !pid) return false;
    let pages = [];
    try { pages = await listTargets(); } catch { pages = []; }
    const dec = decidePageActivation({ configFlag: cfg.bringTaskPageToFront === true, activated: TASK_ACTIVATED.has(tid), pages, targetId: pid });
    if (!dec.allow) {
      if (dec.reason === 'external-page' || dec.reason === 'once-per-task') auditLog({ action: dec.reason === 'external-page' ? 'page-activate-skipped-external' : 'page-activate-skipped-once', taskId: tid, targetId: pid });
      return false;
    }
    TASK_ACTIVATED.add(tid);
    try { await activateTarget(pid); auditLog({ action: 'page-activated', taskId: tid, targetId: pid }); return true; }
    catch (e) { auditLog({ action: 'page-activate-failed', taskId: tid, targetId: pid, error: String((e && e.message) || e).slice(0, 160) }); return false; }
  } catch { return false; }
}

function makeSendBinding(page, promptText, started) {
  return {
    targetId: String((page && page.id) || ''),
    sentPromptFingerprint: promptFingerprint(promptText),
    userMsgBaseline: Number((started && started.beforeUsers) ?? 0) || 0,
    assistantMsgBaseline: Number((started && started.beforeAnswers) ?? 0) || 0,
    at: new Date().toISOString(),
  };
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
  try {
    const raw = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8').replace(/^\uFEFF/, ''));
    // 0.12.0：配置读取时自动补齐/迁移 providerConfig（不写回磁盘；旧配置 memoryPolicy=sticky）
    try { return effectiveProviderConfig(raw).config; } catch { return raw; }
  } catch (e) {
    if (!configWarned) {
      configWarned = true;
      try { console.error('[WARN] config.json 缺失或不可解析，使用默认值: ' + String((e && e.message) || e)); } catch { /* ignore */ }
    }
    try { return effectiveProviderConfig({}).config; } catch { return {}; }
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

function normTitleText(s) {
  return String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
}

async function readSelectedTitleChecked(wsUrl, expectedCid = '') {
  try {
    const raw = await evaluate(wsUrl, `JSON.stringify((() => {
      const rows = [...document.querySelectorAll('.sidebar-recent__row--selected')];
      const s = rows.length === 1 ? rows[0] : null;
      return { url: location.href, title: s ? String(s.getAttribute('aria-label') || s.innerText || '').trim() : '' };
    })())`, 5);
    const j = JSON.parse(String(raw || '{}'));
    if (expectedCid) {
      const cid = conversationIdFromUrl(j.url || '');
      if (String(cid || '') !== String(expectedCid)) return '';
    }
    return normTitleText(j.title || '');
  } catch { return ''; }
}

async function titleIsSame(wsUrl, expectedCid, title) {
  const cur = await readSelectedTitleChecked(wsUrl, expectedCid);
  return !!cur && cur === normTitleText(title);
}

async function retryTitleIsSame(wsUrl, expectedCid, title, attempts = 3) {
  for (let i = 0; i < attempts; i++) {
    if (await titleIsSame(wsUrl, expectedCid, title)) return true;
    if (i < attempts - 1) await sleepMs(700);
  }
  return false;
}

function armTitleRepairTab(targetId, ms = 150000) {
  const id = String(targetId || '');
  if (!id) return;
  try {
    if (!(tabsHealth().tabs || {})[id]) return;
    markRenamePending(id);
    touchTab(id, { renamePendingUntil: new Date(Date.now() + Math.max(1000, Number(ms) || 150000)).toISOString(), renameStartedAt: new Date().toISOString() });
  } catch { /* ignore */ }
}

function disarmTitleRepairTab(targetId) {
  const id = String(targetId || '');
  if (!id) return;
  try { unmarkRenamePending(id); } catch { /* ignore */ }
  try {
    if ((tabsHealth().tabs || {})[id]) touchTab(id, { renamePendingUntil: '', renameStartedAt: '' });
  } catch { /* ignore */ }
}

function uniqueDoneTitle(baseTitle, sidebarTitles, currentTitle) {
  const base = normTitleText(baseTitle);
  const cur = normTitleText(currentTitle);
  const set = new Set((Array.isArray(sidebarTitles) ? sidebarTitles : []).map((x) => normTitleText(typeof x === 'string' ? x : (x && x.title) || '')).filter(Boolean));
  if (!set.has(base) || cur === base) return baseTitle;
  const now = new Date();
  const p = (n) => String(n).padStart(2, '0');
  const mk = (suffix) => {
    const room = Math.max(0, 30 - [...suffix].length);
    return [...base].slice(0, room).join('') + suffix;
  };
  let cand = mk('-' + p(now.getHours()) + p(now.getMinutes()));
  if (set.has(cand)) cand = mk('-' + p(now.getHours()) + p(now.getMinutes()) + p(now.getSeconds()));
  return cand;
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

// ================= R3：pending-verification 记录 + renameWithRefreshVerify 助手 =================
// 每记录一文件（id=sanitize(cid+kind+newTitle)+hash 短码），原子写；落盘文件为唯一事实来源；消费按 id 删除。
let PENDING_VERIFY_DIR = path.join(ROOT, 'output', 'pending-verification');
export function configurePendingVerificationStorage(opts = {}) {
  if (opts && opts.dir) PENDING_VERIFY_DIR = String(opts.dir);
  return PENDING_VERIFY_DIR;
}
export function pendingVerificationDir() { return PENDING_VERIFY_DIR; }
const PENDING_VERIFY_TTL_MS = 15 * 60 * 1000;
const UNVERIFIED_COUNTS = new Map(); // per session unverified 计数（达 N=2 停手留痕；成功改名/会话重开复位）
const UNVERIFIED_MAX = 2;
function pvSanitize(s) { return String(s == null ? '' : s).replace(/[^A-Za-z0-9_-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 48); }
function pvHashShort(s) { let h = 2166136261; const t = String(s || ''); for (let i = 0; i < t.length; i++) { h ^= t.charCodeAt(i); h = Math.imul(h, 16777619) >>> 0; } return h.toString(16).padStart(8, '0').slice(0, 8); }
export function pendingVerificationId(rec) {
  const cid = pvSanitize(rec.cid || '');
  const kind = pvSanitize(rec.kind || 'verify');
  const title = pvSanitize(rec.newTitle || '');
  const sig = pvHashShort(String(rec.cid || '') + '|' + String(rec.kind || '') + '|' + String(rec.newTitle || ''));
  return (cid + '-' + kind + '-' + title).slice(0, 72) + '-' + sig;
}
export function writePendingVerification(rec = {}) {
  try {
    const now = Date.now();
    const full = {
      kind: String(rec.kind || 'verify'), cid: String(rec.cid || ''), newTitle: String(rec.newTitle || ''),
      beforeTitle: String(rec.beforeTitle || ''), createdAt: String(rec.createdAt || new Date(now).toISOString()),
      ttlMs: Number(rec.ttlMs) || PENDING_VERIFY_TTL_MS, agentId: String(rec.agentId || ''), pageId: String(rec.pageId || ''),
    };
    full.id = pendingVerificationId(full);
    fs.mkdirSync(PENDING_VERIFY_DIR, { recursive: true });
    const fp = path.join(PENDING_VERIFY_DIR, full.id + '.json');
    const tmp = fp + '.tmp-' + process.pid + '-' + now;
    fs.writeFileSync(tmp, JSON.stringify(full, null, 2) + '\n', 'utf8');
    fs.renameSync(tmp, fp);
    return { ok: true, id: full.id };
  } catch (e) {
    try { auditLog({ action: 'pending-verification-write-failed', error: String((e && e.message) || e).slice(0, 160) }); } catch { /* ignore */ }
    return { ok: false, error: String((e && e.message) || e) };
  }
}
export function readPendingVerifications(nowMs = Date.now()) {
  const out = [];
  try {
    if (!fs.existsSync(PENDING_VERIFY_DIR)) return out;
    for (const name of fs.readdirSync(PENDING_VERIFY_DIR)) {
      if (!name.endsWith('.json')) continue;
      try {
        const j = JSON.parse(fs.readFileSync(path.join(PENDING_VERIFY_DIR, name), 'utf8').replace(/^\uFEFF/, ''));
        if (!j || !j.id) continue;
        const at = Date.parse(j.createdAt || '') || 0;
        const ttl = Math.max(1000, Number(j.ttlMs) || PENDING_VERIFY_TTL_MS);
        out.push({ ...j, expired: (nowMs - at) > ttl });
      } catch { /* ignore */ }
    }
  } catch { /* ignore */ }
  return out;
}
export function deletePendingVerification(id) {
  try { fs.unlinkSync(path.join(PENDING_VERIFY_DIR, String(id || '') + '.json')); return true; } catch { return false; }
}
function unverifiedKey(cid) { return String(cid || ''); }
export function isUnverifiedBackoff(cid) { return (UNVERIFIED_COUNTS.get(unverifiedKey(cid)) || 0) >= UNVERIFIED_MAX; }
function noteUnverified(cid) {
  const k = unverifiedKey(cid);
  const n = Math.min(UNVERIFIED_MAX + 1, (UNVERIFIED_COUNTS.get(k) || 0) + 1);
  UNVERIFIED_COUNTS.set(k, n);
  return n;
}
function resetUnverified(cid) { UNVERIFIED_COUNTS.delete(unverifiedKey(cid)); }
export function unverifiedCount(cid) { return UNVERIFIED_COUNTS.get(unverifiedKey(cid)) || 0; }

// R3/R4：改名 + pending 刷新回读 + 灰色确认按钮有界重试一次（R4）
export async function renameWithRefreshVerify(wsUrl, title, cid, opts = {}) {
  const o = opts && typeof opts === 'object' ? opts : {};
  const c = String(cid || '');
  const renameFn = typeof o.renameFn === 'function' ? o.renameFn : renameSession;
  const beforeTitle = String(o.beforeTitle || '');
  const isBusy = typeof o.isBusy === 'function' ? o.isBusy : null;
  let localBudget = 2; // 每次改名合计 reload ≤2（R4 重试 1 + R2 验证 1）
  const consumeReload = typeof o.consumeReload === 'function' ? o.consumeReload : () => { if (localBudget <= 0) return false; localBudget--; return true; };
  const allowConfirmRetry = o.allowConfirmRetry !== false;
  const finishDeferred = (reason, kind, p) => {
    const pending = { kind, cid: c, newTitle: String(title || ''), beforeTitle, at: new Date().toISOString() };
    const w = writePendingVerification({ ...pending, agentId: o.agentId || '', pageId: o.pageId || '' });
    return { ok: false, deferred: true, reason: String(reason || 'page-busy'), pending: p || pending, pendingId: w.ok ? w.id : '' };
  };
  if (!c) return { ok: false, skipped: 'no-cid' };
  if (o.checkUnverifiedBackoff === true && isUnverifiedBackoff(c)) {
    return { ok: false, skipped: 'unverified-backoff', error: 'unverified-backoff', cid: c };
  }
  try {
    const r = await renameFn(wsUrl, title, c);
    if (r && r.ok) { resetUnverified(c); return r; }
    // R1 pending → R2 刷新回读验证
    if (r && r.pending === 'refresh-verify') {
      const v = await verifyRenameAfterRefresh(wsUrl, (r.cid || c), title, { beforeTitle: r.beforeTitle || beforeTitle, kind: 'verify', isBusy, consumeReload, readbackTimeoutMs: o.readbackTimeoutMs, readTitle: o.readTitle, reloadFn: o.reloadFn, sleep: o.sleep });
      if (v && v.ok) { resetUnverified(r.cid || c); return { ok: true, verifiedAfterRefresh: true, title: v.title || title, before: beforeTitle, cid: r.cid || c, url: v.url || '' }; }
      if (v && v.deferred) return finishDeferred(v.reason || 'page-busy', 'verify', v.pending);
      if (v && v.unverified) { noteUnverified(r.cid || c); return { ...v, ok: false, unverified: true, error: v.error || 'unverified', cid: r.cid || c, title: '' }; }
      return { ...(v || { ok: false, error: 'rename-not-applied-after-refresh' }), ok: false, cid: r.cid || c, title: String((v && v.title) || '') };
    }
    // R4：确认按钮灰 → 空闲前置 → reload → 按 cid 重选 → renameSession 重试 ≤1
    if (r && (r.error === 'confirm-unavailable' || r.error === 'no-confirm') && allowConfirmRetry) {
      const diag1 = (r && r.diagnostics) || null;
      let busy = false;
      if (isBusy) { try { busy = !!(await isBusy()); } catch { busy = false; } }
      if (busy) return finishDeferred('page-busy', 'retry-rename');
      if (!consumeReload()) return finishDeferred('reload-budget-exhausted', 'retry-rename');
      if (typeof o.reloadFn === 'function') { try { await o.reloadFn(); } catch { /* ignore */ } }
      else { try { await evaluate(wsUrl, 'location.reload(); "reloading"', 5); } catch { /* ignore */ } }
      const sleepF = typeof o.sleep === 'function' ? o.sleep : (ms) => new Promise((rr) => setTimeout(rr, ms));
      await sleepF(1500);
      let r2 = null;
      try { r2 = await renameFn(wsUrl, title, c); } catch (e2) { r2 = { ok: false, error: String((e2 && e2.message) || e2) }; }
      if (r2 && r2.ok) { resetUnverified(c); return { ...r2, retriedAfterConfirmUnavailable: true }; }
      if (r2 && r2.pending === 'refresh-verify') {
        const v2 = await verifyRenameAfterRefresh(wsUrl, (r2.cid || c), title, { beforeTitle: r2.beforeTitle || beforeTitle, kind: 'verify', isBusy, consumeReload, readbackTimeoutMs: o.readbackTimeoutMs, readTitle: o.readTitle, reloadFn: o.reloadFn, sleep: o.sleep });
        if (v2 && v2.ok) { resetUnverified(c); return { ok: true, verifiedAfterRefresh: true, title: v2.title || title, retriedAfterConfirmUnavailable: true }; }
        if (v2 && v2.deferred) return finishDeferred(v2.reason || 'page-busy', 'verify', v2.pending);
        if (v2 && v2.unverified) { noteUnverified(c); return { ...v2, ok: false, unverified: true }; }
        return { ...(v2 || { ok: false }), ok: false };
      }
      if (r2 && (r2.error === 'confirm-unavailable' || r2.error === 'no-confirm')) {
        return { ok: false, error: 'confirm-unavailable-after-refresh', confirmUnavailable: true, diagnostics: r2.diagnostics || null, previousDiagnostics: diag1, currentTitle: r2.currentTitle || beforeTitle };
      }
      return r2 || { ok: false, error: 'confirm-unavailable-after-refresh', confirmUnavailable: true, diagnostics: diag1 };
    }
    return r || { ok: false, error: 'unknown' };
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e), cid: c };
  }
}

// patrol 消费 pending-verification（按 kind 分流；TTL 到期分流：verify→unverified 计数；retry-rename→confirm-unavailable 确定失败、不计数、titleRepair 资格保留）
export async function processPendingVerifications({ now = Date.now() } = {}) {
  const stats = { checked: 0, verified: 0, notApplied: 0, unverified: 0, deferred: 0, expired: 0, retried: 0, confirmUnavailable: 0 };
  const recs = readPendingVerifications(now);
  for (const rec of recs) {
    stats.checked++;
    const cid = String(rec.cid || '');
    const kind = String(rec.kind || 'verify');
    if (rec.expired) {
      deletePendingVerification(rec.id);
      stats.expired++;
      if (kind === 'retry-rename') {
        stats.confirmUnavailable++;
        auditLog({ action: 'pending-verification-expired', id: rec.id, kind, cid, outcome: 'confirm-unavailable' });
      } else {
        noteUnverified(cid);
        stats.unverified++;
        auditLog({ action: 'pending-verification-expired', id: rec.id, kind, cid, outcome: 'unverified' });
      }
      continue;
    }
    let page = null;
    try { const reg = await registeredPageForCid(cid); page = reg && reg.target ? reg.target : null; } catch { page = null; }
    const ws = String((page && page.webSocketDebuggerUrl) || '');
    if (!ws) { stats.deferred++; continue; }
    try {
      if (kind === 'retry-rename') {
        const cur = await readRenameTitleByCid(ws, cid);
        if (cur && cur.ok && cur.found && String(cur.title || '') === String(rec.newTitle || '')) {
          deletePendingVerification(rec.id); resetUnverified(cid); stats.verified++;
          auditLog({ action: 'pending-verification-done', id: rec.id, kind, cid, outcome: 'verified-readback' });
          continue;
        }
        if (cur && cur.ok && cur.found) {
          const rr = await renameWithRefreshVerify(ws, rec.newTitle, cid, { beforeTitle: rec.beforeTitle || cur.title || '', agentId: rec.agentId || '', pageId: rec.pageId || '', allowConfirmRetry: true });
          if (rr && rr.ok) { deletePendingVerification(rec.id); stats.verified++; stats.retried++; auditLog({ action: 'pending-verification-done', id: rec.id, kind, cid, outcome: 'verified-retry' }); }
          else if (rr && rr.deferred) { stats.deferred++; }
          else if (rr && rr.confirmUnavailable) { deletePendingVerification(rec.id); stats.confirmUnavailable++; auditLog({ action: 'pending-verification-done', id: rec.id, kind, cid, outcome: 'confirm-unavailable-after-refresh' }); }
          else { stats.deferred++; }
        } else { stats.deferred++; }
        continue;
      }
      const v = await verifyRenameAfterRefresh(ws, cid, rec.newTitle, { beforeTitle: rec.beforeTitle || '', kind: 'verify', readbackTimeoutMs: 8000 });
      if (v && v.ok) { deletePendingVerification(rec.id); resetUnverified(cid); stats.verified++; auditLog({ action: 'pending-verification-done', id: rec.id, kind, cid, outcome: 'verified' }); }
      else if (v && v.deferred) { stats.deferred++; }
      else if (v && v.unverified) { deletePendingVerification(rec.id); noteUnverified(cid); stats.unverified++; auditLog({ action: 'pending-verification-done', id: rec.id, kind, cid, outcome: 'unverified' }); }
      else { deletePendingVerification(rec.id); stats.notApplied++; auditLog({ action: 'pending-verification-done', id: rec.id, kind, cid, outcome: 'not-applied' }); }
    } catch { stats.deferred++; }
  }
  return stats;
}

export async function autoRenameSession(agentId, wsUrl, summary, expectedCid = '', forceTitle = false, opts = {}) {
  const hooks = titleTestHooks || {};
  const getRec = () => (hooks.records ? hooks.records[agentId] : listAgentRecords()[agentId]);
  const audit = (e) => { try { (hooks.audit || auditLog)(e); } catch { /* ignore */ } };
  const sync = (id, patch, o) => { try { return (hooks.sync || syncAgentSession)(id, patch, o); } catch { return null; } };
  let pendingTitle = '';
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
    const renameFn = (hooks && typeof hooks.renameImpl === 'function') ? hooks.renameImpl
      : ((w, t, c) => renameWithRefreshVerify(w, t, c, { agentId, pageId: String((opts && opts.pageId) || ''), beforeTitle: String((getRec() || {}).title || '') }));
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
    const repairPageId = String((opts && opts.pageId) || '');
    const clearRepairOnSuccess = (patch) => {
      const oldPage = (rec.titleRepair && rec.titleRepair.pageId) || repairPageId;
      sync(agentId, { ...patch, titleRepair: null }, { expectedCid });
      if (oldPage) disarmTitleRepairTab(oldPage);
    };
    const setTitleRepair = (title, err, fromTitle) => {
      if (!expectedCid || !title) return;
      const existing = rec.titleRepair && rec.titleRepair.cid === String(expectedCid) && rec.titleRepair.title === String(title) ? rec.titleRepair : null;
      const repair = {
        cid: String(expectedCid), title: String(title), fromTitle: normTitleText(fromTitle || currentSelected || rec.title || ''),
        kind: 'name', attempts: existing ? Number(existing.attempts || 0) : 0, maxAttempts: 3,
        lastError: String(err || 'unknown').slice(0, 200), pageId: repairPageId,
        createdAt: (existing && existing.createdAt) || new Date().toISOString(),
        nextAt: new Date(Date.now() + 5000).toISOString(),
      };
      sync(agentId, { titleRepair: repair }, { expectedCid });
      if (repairPageId) armTitleRepairTab(repairPageId, 150000);
    };
    if (preferred) {
      let title = buildSessionTitle(rec.code, preferred, { version: ver });
      title = uniqueTitleForSidebar(title, side, rec, currentSelected || rec.title || '');
      pendingTitle = title;
      if (String(rec.title || '') === title || currentSelected === title) return { ok: true, skipped: 'same-title', title };
      let r = await renameFn(wsUrl, title, expectedCid);
      if (!r || !r.ok) {
        const again = await retrySame(wsUrl, expectedCid, title);
        if (again) r = { ok: true, title, sameTitle: true };
      }
      if (r && r.ok) {
        clearRepairOnSuccess({ title: r.title || title, renamed: true, originalTitle: rec.originalTitle || preferred });
        audit({ action: 'rename-ok', agentId, cid: expectedCid || '', title: r.title || title, same: !!r.sameTitle });
      } else {
        const re = String((r && r.error) || 'unknown');
        audit({ action: 'rename-failed', agentId, cid: expectedCid || '', error: re, keepTitle: rec.title || '' });
        setTitleRepair(title, re, currentSelected);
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
    pendingTitle = title;
    if (String(rec.title || '') === title || currentSelected === title) return { ok: true, skipped: 'same-title', title };
    let r = await renameFn(wsUrl, title, expectedCid);
    if (!r || !r.ok) {
      const again = await retrySame(wsUrl, expectedCid, title);
      if (again) r = { ok: true, title, sameTitle: true };
    }
    if (r && r.ok) {
      clearRepairOnSuccess({ title: r.title || title, renamed: true, originalTitle: rec.originalTitle || cleanSummary });
      audit({ action: 'rename-ok', agentId, cid: expectedCid || '', title: r.title || title, same: !!r.sameTitle });
    } else {
      const re = String((r && r.error) || 'unknown');
      audit({ action: 'rename-failed', agentId, cid: expectedCid || '', error: re, keepTitle: rec.title || '' });
      setTitleRepair(title, re, currentSelected);
    }
    return r && r.ok ? { ...r, ok: true, title } : (r || { ok: false });
  } catch (e) {
    const err = String((e && e.message) || e);
    audit({ action: 'rename-failed', agentId, cid: expectedCid || '', error: err, keepTitle: (getRec() || {}).title || '' });
    if (pendingTitle && expectedCid) {
      const recNow = getRec() || {};
      if (recNow && recNow.createdBy === 'mcp' && String(recNow.conversationId || '') === String(expectedCid)) {
        try {
          sync(agentId, { titleRepair: { cid: String(expectedCid), title: pendingTitle, fromTitle: normTitleText(recNow.title || ''), kind: 'name', attempts: 0, maxAttempts: 3, lastError: err.slice(0, 200), pageId: String((opts && opts.pageId) || ''), createdAt: new Date().toISOString(), nextAt: new Date(Date.now() + 5000).toISOString() } }, { expectedCid });
          armTitleRepairTab(String((opts && opts.pageId) || ''), 150000);
        } catch { /* ignore */ }
      }
    }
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
      await impl(aid, ws, summary, cid, false, { currentTitle, pageId: page, taskId });
    } catch (e) {
      try { auditLog({ action: 'rename-deferred-failed', agentId: aid, taskId: String(taskId || ''), error: String((e && e.message) || e).slice(0, 200) }); } catch { /* ignore */ }
    } finally {
      if (page) {
        let keepRepairPending = false;
        try {
          const recNow = (titleTestHooks && titleTestHooks.records ? titleTestHooks.records[aid] : listAgentRecords()[aid]) || {};
          keepRepairPending = !!(recNow.titleRepair && String(recNow.titleRepair.cid || '') === String(cid || ''));
        } catch { keepRepairPending = false; }
        if (!keepRepairPending) {
          try { unmarkRenamePending(page); } catch { /* ignore */ }
          try { touchTab(page, { renamePendingUntil: '', renameStartedAt: '' }); } catch { /* ignore */ }
        } else {
          try { touchTab(page, { renamePendingUntil: new Date(Date.now() + 150000).toISOString() }); } catch { /* ignore */ }
        }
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
  const hooks = titleTestHooks || {};
  const recs = hooks.records || listAgentRecords();
  const rec = recs[agentId];
  if (!rec || !cid) return false;
  const syncFn = hooks.sync || syncChecked;
  const auditFn = hooks.audit || auditLog;
  if (String(rec.conversationId || '') !== String(cid)) {
    auditFn({ agentId, action: 'mark-done-skipped', reason: 'session-moved', expectedCid: String(cid), currentCid: String(rec.conversationId || ''), targetId: String(targetId || '') });
    return false;
  }
  const targetBinding = (rec.bindings || []).find((b) => b && String(b.cid || '') === String(cid));
  const targetCreatedBy = (targetBinding && targetBinding.createdBy) || rec.createdBy || 'external';
  if (targetCreatedBy !== 'mcp') {
    auditFn({ agentId, action: 'mark-done-skipped', reason: 'external-session', cid: String(cid), targetId: String(targetId || '') });
    return false;
  }
  const readUrlFn = hooks.readUrl || ((ws) => evaluate(ws, 'location.href', 5));
  const renameFn = hooks.renameImpl || renameSession;
  const sameFn = hooks.titleIsSameImpl || titleIsSame;
  const retryDelay = Number.isFinite(Number(hooks.retryDelayMs)) ? Math.max(0, Number(hooks.retryDelayMs)) : 800;
  const parsed = parseSessionTitle(rec.title || '');
  const body = parsed.body || rec.originalTitle || rec.title || agentId;
  const shared = Object.entries(recs).find(([id, r]) =>
    id !== agentId && r && r.conversationId === cid && !r.done);
  let renamed = false;
  let sameTitle = false;
  let doneTitle = '';
  let onConversation = false;
  let selectedBefore = '';
  let lastError = '';
  let skipped = '';
  try {
    const url = String(await readUrlFn(wsUrl) || '');
    onConversation = !!cid && url.includes('/chat/general/' + cid);
  } catch { onConversation = false; }
  if (shared) skipped = 'shared';
  else if (!onConversation) skipped = 'page-mismatch';
  if (!skipped) {
    try {
      selectedBefore = hooks.readSelectedTitle
        ? String(await hooks.readSelectedTitle(wsUrl) || '')
        : await readSelectedTitleChecked(wsUrl, cid);
    } catch { selectedBefore = ''; }
    let vis = [];
    try {
      if (Array.isArray(hooks.visibleTitles)) vis = hooks.visibleTitles;
      else if (typeof hooks.visibleTitles === 'function') vis = await hooks.visibleTitles(wsUrl);
      else vis = await readVisibleSidebarTitles(wsUrl);
    } catch { vis = []; }
    doneTitle = uniqueDoneTitle(buildDoneTitle(rec.code, body), vis, selectedBefore || rec.title || '');
    let alreadyTitle = false;
    try { alreadyTitle = !!(await sameFn(wsUrl, cid, doneTitle)); } catch { alreadyTitle = false; }
    if (alreadyTitle) { renamed = true; sameTitle = true; }
    if (!renamed) {
      const nonRetryable = new Set(['rename-modal-open-user', 'rename-target-mismatch', 'cid-not-found', 'selection-lost', 'selection-lost-before-rename', 'selection-lost-before-confirm', 'rename-modal-open', 'session-moved']);
      for (let attempt = 0; attempt < 3 && !renamed; attempt++) {
        let r = null;
        try { r = await renameFn(wsUrl, doneTitle, cid); } catch (e) { r = { ok: false, error: String((e && e.message) || e) }; }
        if (r && r.ok) { renamed = true; sameTitle = !!r.sameTitle; break; }
        lastError = String((r && r.error) || 'unknown');
        try { if (await sameFn(wsUrl, cid, doneTitle)) { renamed = true; sameTitle = true; break; } } catch { /* ignore */ }
        if (nonRetryable.has(lastError)) break;
        if (attempt < 2) await sleepMs(retryDelay);
      }
    }
    if (!renamed) {
      for (let i = 0; i < 3 && !renamed; i++) {
        try { if (await sameFn(wsUrl, cid, doneTitle)) { renamed = true; sameTitle = true; break; } } catch { /* ignore */ }
        if (i < 2) await sleepMs(Math.max(1, retryDelay));
      }
    }
    if (renamed) {
      auditFn({ action: 'rename-ok', agentId, cid, title: doneTitle, same: sameTitle, source: 'mark-done' });
    } else {
      auditFn({ action: 'rename-failed', agentId, cid, error: lastError || 'unknown', source: 'mark-done', keepTitle: rec.title || '', attempts: 3 });
    }
  }
  const fallbackDoneTitle = buildDoneTitle(rec.code, body);
  const repair = (!renamed && skipped !== 'shared' && (doneTitle || skipped === 'page-mismatch')) ? {
    cid: String(cid), title: doneTitle || fallbackDoneTitle, fromTitle: normTitleText(selectedBefore || rec.title || ''), kind: 'done',
    attempts: 0, maxAttempts: 3, lastError: lastError || skipped || 'unknown', pageId: String(targetId || ''),
    createdAt: new Date().toISOString(), nextAt: new Date(Date.now() + 5000).toISOString(),
  } : null;
  const patch = {
    done: true,
    doneAt: new Date().toISOString(),
    doneTargetId: targetId,
    titleChanged: renamed,
    title: renamed ? doneTitle : rec.title,
    originalTitle: rec.originalTitle || body,
  };
  if (renamed) patch.titleRepair = null;
  else if (repair) patch.titleRepair = repair;
  try {
    syncFn(agentId, patch, cid);
  } catch (e) {
    auditFn({ agentId, action: 'mark-done-skipped', reason: 'session-moved', expectedCid: String(cid), currentCid: String((listAgentRecords()[agentId] || {}).conversationId || ''), targetId: String(targetId || ''), error: String((e && e.message) || e).slice(0, 160) });
    return false;
  }
  if (repair) armTitleRepairTab(targetId, 150000);
  else if (renamed) disarmTitleRepairTab((rec.titleRepair && rec.titleRepair.pageId) || targetId);
  auditFn({
    agentId,
    action: shared ? 'mark-done-skipped-shared' : 'mark-done',
    conversationId: cid,
    targetId,
    trigger: 'explicit',
    titleChanged: renamed,
    ...(renamed ? {} : { renameSkipped: skipped || 'rename-failed', renameError: lastError || '' }),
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

async function rotateStaleReviewSession(agentId, guard, page, ws, currentTaskId = '') {
  // 0.11.3：canonical 评审会话 + 其他 mcp 自建会话（空历史失效）均可自动轮换；外部/用户会话不动。
  if (!/^plugin-review-[0-9a-f]{6}-[0-9a-f]{4}$/.test(String(agentId || '')) && String((guard && guard.rec && guard.rec.createdBy) || '') !== 'mcp') return guard;
  try {
    // R5：同一 agent 绑定存在其他在途任务（recover-wait/retrying 不占槽时可能并发）→ 不轮换，避免共享绑定被改动。
    // R5/R7：仅当同 agent 存在真正占用页面的在途任务（发送/等待中）才跳过轮换；retrying/answer_stopped/recover-wait 不占页不阻断轮换。
    const pageBusyPhase = (p) => ['claimed', 'preparing', 'uploading', 'sending', 'sent', 'generating', 'waiting_answer', 'recovering_page'].includes(String(p || ''));
    const busyOther = Object.values(readTasks().tasks || {}).some((t) => t && !t.mergedInto && String(t.agentId || '') === String(agentId) && String(t.taskId || '') !== String(currentTaskId || '') && normalizeTaskStatus(t.status) !== 'blocked' && !TERMINAL_STATES.includes(normalizeTaskStatus(t.status)) && pageBusyPhase(t.phase));
    if (busyOther) { auditLog({ agentId, action: 'review-session-rotate-skipped', reason: 'agent-has-other-active-task' }); return guard; }
  } catch { /* ignore */ }
  const rec = listAgentRecords()[agentId] || guard.rec || {};
  const oldCid = String(rec.conversationId || '');
  if (!oldCid) return guard;
  // 0.11.3 R4：先等页面就绪 + 二次判空，避免懒加载未完成时误轮换丢失可恢复上下文。
  try { await waitPageProbe(ws, { timeoutSec: 6 }); } catch { /* ignore */ }
  const read = async () => { try { return await pageStatus({ wsUrl: ws }); } catch { return null; } };
  let st = await read();
  if (!st) return guard;
  if (Number(st.userMsgCount || 0) === 0 && Number(st.assistantCount || 0) === 0) {
    for (let i = 0; i < 6; i++) {
      await new Promise((r) => setTimeout(r, 500));
      st = await read();
      if (st && (Number(st.userMsgCount || 0) > 0 || Number(st.assistantCount || 0) > 0)) return guard;
    }
  }
  if (!st || Number(st.userMsgCount || 0) > 0 || Number(st.assistantCount || 0) > 0) return guard;
  const pageCid = String(st.conversationId || '');
  if (pageCid && pageCid !== oldCid) return guard;
  let r = null;
  let ns = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    r = await newChat(ws);
    for (let i = 0; i < 12; i++) {
      await new Promise((rr) => setTimeout(rr, 500));
      ns = await read();
      if (ns && isBlankUrl(ns.url) && Number(ns.userMsgCount || 0) === 0 && Number(ns.assistantCount || 0) === 0) break;
    }
    if (ns && isBlankUrl(ns.url) && Number(ns.userMsgCount || 0) === 0) break;
    await new Promise((rr) => setTimeout(rr, 800));
  }
  if (!ns || !isBlankUrl(ns.url)) {
    auditLog({ agentId, action: 'review-session-rotate-failed', oldCid, reason: 'blank-confirm-failed' });
    throw new Error('review-session-rotate-failed：评审会话空白失效且新建会话未生效，已拒绝向旧会话发送');
  }
  const sw = switchAgentToNewChat(agentId, { expectedPreviousCid: oldCid, url: ns.url, title: '', targetId: page.id, preferredTitle: agentId, previousStatus: 'archived' });
  if (!sw || sw.conflict) throw new Error('review-session-rotate-failed：会话记录切换冲突');
  try { await ensureDeepModel(ws); } catch { /* ignore */ }
  auditLog({ agentId, action: 'review-session-auto-rotated', reason: 'stale-empty-history', oldCid, newUrl: ns.url, targetId: page.id, clicked: !!(r && r.clicked) });
  return { ...guard, rec: listAgentRecords()[agentId] || {}, pageCid: '', kind: 'blank', url: ns.url };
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
        resume: { type: 'boolean', description: '0.11.6：任务处于 suspended 时先恢复（resumeTask→queued）再等待；缺省 false 仅返回挂起摘要' },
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
        timeoutSec: { type: 'number', description: '最长等待秒数，默认 600（只约束本次同步等待，不取消任务）' },
        allowExternal: { type: 'boolean', description: '显式允许写入用户既有会话（默认 false；自评审禁用）' },
        duplicatePolicy: { type: 'string', enum: ['reuse', 'ask', 'new'], description: '重复任务策略：reuse 默认（复用同键 done 结果/挂接进行中任务，不重复生成），ask 持久化待决策任务，new 显式新建' },
        duplicateDecision: { type: 'string', enum: ['reuse', 'new'], description: '显式重复决策：reuse 复用/挂接 exact 候选，new 显式新建任务' },
        targetTaskId: { type: 'string', description: 'duplicateDecision:reuse 时指定的可复用 exact 候选任务 ID' },
        priority: { type: 'integer', minimum: 0, maximum: 9, description: '任务优先级 0–9（默认 0，越大越先；含 aging 与饥饿保护）' },
        hardTimeoutSec: { type: 'number', description: '显式硬超时秒数（默认 0 永不自动触发；>0 到期进入 timeout 终态 hard-timeout）' },
        provider: { type: 'string', description: '0.12.0 Provider：glm|qwen（默认按保存配置优先级）' },
        model: { type: 'string', description: '0.12.0 模型（需在 Provider Manifest/modelChain 内）' },
        thinking: { type: 'string', description: '0.12.0 思考模式（Provider 枚举，如 快速/深度/极致 或 on/off）' },
        workMode: { type: 'string', description: '0.12.0 工作模式（glm: chat/task；qwen: chat/task=千问go）' },
        memoryPolicy: { type: 'string', enum: ['fresh', 'sticky'], description: '0.12.0 记忆策略：fresh 新会话不继承；sticky 持续会话/跨 Provider 注入上下文' },
        imageBlockPolicy: { type: 'string', enum: ['switch_then_svg', 'svg_then_switch', 'switch_only', 'svg_only'], description: '0.12.0 图+文服务器阻塞策略（默认 switch_then_svg）' },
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
        timeoutSec: { type: 'number', description: '最长等待秒数，默认 900（只约束本次同步等待，不取消任务）' },
        allowExternal: { type: 'boolean', description: '显式允许写入用户既有会话（默认 false；自评审禁用）' },
        duplicatePolicy: { type: 'string', enum: ['reuse', 'ask', 'new'], description: '重复任务策略：reuse 默认（复用同键 done 结果/挂接进行中任务，不重复生成），ask 持久化待决策任务，new 显式新建' },
        duplicateDecision: { type: 'string', enum: ['reuse', 'new'], description: '显式重复决策：reuse 复用/挂接 exact 候选，new 显式新建任务（同文件修订后须显式 new 或直接新请求自动新任务）' },
        targetTaskId: { type: 'string', description: 'duplicateDecision:reuse 时指定的可复用 exact 候选任务 ID' },
        priority: { type: 'integer', minimum: 0, maximum: 9, description: '任务优先级 0–9（默认 0，越大越先；含 aging 与饥饿保护）' },
        hardTimeoutSec: { type: 'number', description: '显式硬超时秒数（默认 0 永不自动触发；>0 到期进入 timeout 终态 hard-timeout）' },
        provider: { type: 'string', description: '0.12.0 Provider：glm|qwen（默认按保存配置优先级）' },
        model: { type: 'string', description: '0.12.0 模型（需在 Provider Manifest/modelChain 内）' },
        thinking: { type: 'string', description: '0.12.0 思考模式（Provider 枚举，如 快速/深度/极致 或 on/off）' },
        workMode: { type: 'string', description: '0.12.0 工作模式（glm: chat/task；qwen: chat/task=千问go）' },
        memoryPolicy: { type: 'string', enum: ['fresh', 'sticky'], description: '0.12.0 记忆策略：fresh 新会话不继承；sticky 持续会话/跨 Provider 注入上下文' },
        imageBlockPolicy: { type: 'string', enum: ['switch_then_svg', 'svg_then_switch', 'switch_only', 'svg_only'], description: '0.12.0 图+文服务器阻塞策略（默认 switch_then_svg）' },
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
        expectedCid: { type: 'string', description: '可选：期望的会话 cid；与当前绑定不一致时跳过，避免旧任务误改新会话' },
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
        timeoutSec: { type: 'number', description: '最长等待秒数，默认 900（只约束本次同步等待，不取消任务）' },
        async: { type: 'boolean', description: '异步任务：立即返回 taskId（ok:true,pending:true），用 glm_status/glm_wait 查询' },
        done: { type: 'boolean', description: '完成后标记 Done 并回收' },
        promptId: { type: 'string', description: '幂等键；同一 promptId 不同内容自动改号' },
        duplicatePolicy: { type: 'string', enum: ['reuse', 'ask', 'new'], description: '重复任务策略：reuse 默认（同键 done 复用/挂接），ask 持久化待决策，new 显式新建' },
        duplicateDecision: { type: 'string', enum: ['reuse', 'new'], description: '显式重复决策：reuse 复用/挂接 exact 候选，new 新建任务' },
        targetTaskId: { type: 'string', description: '可复用 exact 候选任务 ID' },
        priority: { type: 'integer', minimum: 0, maximum: 9, description: '任务优先级 0–9' },
        hardTimeoutSec: { type: 'number', description: '显式硬超时秒数（默认 0 永不自动触发）' },
        provider: { type: 'string', description: '0.12.0 Provider：glm|qwen（默认按保存配置优先级）' },
        model: { type: 'string', description: '0.12.0 模型（需在 Provider Manifest/modelChain 内）' },
        thinking: { type: 'string', description: '0.12.0 思考模式（Provider 枚举）' },
        workMode: { type: 'string', description: '0.12.0 工作模式（chat/task）' },
        memoryPolicy: { type: 'string', enum: ['fresh', 'sticky'], description: '0.12.0 记忆策略' },
        imageBlockPolicy: { type: 'string', enum: ['switch_then_svg', 'svg_then_switch', 'switch_only', 'svg_only'], description: '0.12.0 图+文服务器阻塞策略' },
      },
    },
  },
  {
    name: 'glm_cancel',
    description: '显式取消任务（0.10.1 唯一用户取消入口）：非终态→canceled（非 failed），停止等待/中止生成、释放页面/写锁/租约/执行槽；保留任务记录；对已终态幂等返回当前状态。',
    inputSchema: {
      type: 'object',
      properties: {
        agentId: AGENT_SCHEMA,
        taskId: { type: 'string', description: '要取消的任务编号' },
      },
      required: ['taskId'],
    },
  },
  {
    name: 'glm_decide_duplicate',
    description: '对 duplicatePolicy:"ask" 的待决策任务做决定：reuse 选择可复用候选（done 返回结果 / 进行中挂接），new 用同一 taskId 从已持久化原文重新排队执行，无需重发原文或附件。',
    inputSchema: {
      type: 'object',
      properties: {
        agentId: AGENT_SCHEMA,
        taskId: { type: 'string', description: 'duplicatePolicy:"ask" 返回的待决策任务 ID' },
        duplicateDecision: { type: 'string', enum: ['reuse', 'new'], description: 'reuse=复用 exact 候选；new=将原待决策任务转入排队执行' },
        targetTaskId: { type: 'string', description: 'reuse 时显式指定的可复用 exact 候选任务 ID' },
        timeoutSec: { type: 'number', description: 'reuse 时等待进行中候选的秒数（可选，默认不阻塞）' },
      },
      required: ['taskId', 'duplicateDecision'],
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

// 0.10.1：同步等待在终态/blocked/resume-uncertain/mergedInto 时立即返回（不挂起 timeoutSec）。
async function waitTaskOutcome(taskId, timeoutSec) {
  const deadline = Date.now() + Math.max(1, Number(timeoutSec) || 600) * 1000;
  for (;;) {
    const t = getTask(taskId);
    if (!t) return null;
    const st = normalizeTaskStatus(t.status);
    if (TERMINAL_STATES.includes(st)) return t;
    if (st === 'blocked' || t.resumeUncertain === true || (t.mergedInto && st === 'canceled')) return t;
    if (Date.now() >= deadline) return t;
    await sleepMs(300);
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
  if (!task || !task.taskId || task.doneAppliedAt) return;
  const nonce = process.pid + '-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8);
  if (!await claimDoneApply(task.taskId, nonce)) return; // 他人持有有效 claim 或已应用：静默跳过
  const timer = setInterval(() => {
    renewDoneClaim(task.taskId, nonce).catch(() => {});
  }, 20000);
  if (timer.unref) timer.unref();
  try {
    const expectedCid = String(task.conversationId || '').trim();
    if (!expectedCid) {
      auditLog({ action: 'done-apply-skipped', taskId: task.taskId, agentId: task.agentId, reason: 'no-cid' });
      await markDoneApplied(task.taskId, nonce, 'skipped-no-cid');
      return;
    }
    const curRec = listAgentRecords()[task.agentId] || {};
    if (!curRec.conversationId || String(curRec.conversationId) !== expectedCid) {
      auditLog({ action: 'done-apply-skipped', taskId: task.taskId, agentId: task.agentId, reason: 'session-moved', expectedCid, currentCid: String(curRec.conversationId || '') });
      await markDoneApplied(task.taskId, nonce, 'skipped-session-moved');
      return;
    }
    const res = await callTool('glm_mark_done', { agentId: task.agentId, expectedCid, taskId: task.taskId, note: 'dedup-done-requested' });
    if (res && res.skipped === 'session-moved') {
      auditLog({ action: 'done-apply-skipped', taskId: task.taskId, agentId: task.agentId, reason: 'session-moved', expectedCid, currentCid: String((listAgentRecords()[task.agentId] || {}).conversationId || '') });
      await markDoneApplied(task.taskId, nonce, 'skipped-session-moved');
    } else {
      await markDoneApplied(task.taskId, nonce, 'applied');
    }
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
  const tasks = Object.values(readTasks().tasks || {}).filter((t) => t && normalizeTaskStatus(t.status) === 'done' && t.doneRequested && !t.doneAppliedAt);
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
  const payload = {};
  if (result && typeof result === 'object') {
    for (const k of ['agentId', 'targetId', 'files', 'cards', 'url', 'model', 'userMsgCount', 'elapsedSec', 'warnings', 'code', 'createdBy', 'renamed', 'sessionTitle', 'reviewMode', 'reusedSession', 'recovered', 'driftedTargetId', 'drift', 'warnings', 'startedUrl', 'reuseMode']) {
      if (result[k] !== undefined) payload[k] = result[k];
    }
    if (result.resultMeta && typeof result.resultMeta === 'object') { for (const [k, v] of Object.entries(result.resultMeta)) if (payload[k] === undefined) payload[k] = v; }
  }
  const done = await completeTaskWithChainGuard(task.taskId, {
    result: String(result && result.text || ''),
    conversationId: cid,
    windowId: Number(result && result.windowId || 0) || 0,
    resultMeta: meta,
    resultPayload: payload,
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

function isWaitableTask(cur) {
  if (!cur) return false;
  const st = normalizeTaskStatus(cur.status);
  if (st === 'queued') return String(cur.phase || '') !== 'awaiting-duplicate-decision';
  if (st === 'running' && ['claimed', 'retrying', 'page-wait'].includes(String(cur.phase || '')) && cur.lease && Number(cur.lease.ownerPid) === process.pid) return true;
  return false;
}

async function markPageWait(taskId) {
  try {
    // P2-2：已处于 page-wait/page-budget 时跳过写入（acquirePageSlot onWait 每 500ms 轮询，避免重复写 tasks.json）。
    const cur = getTask(taskId);
    if (cur && String(cur.phase || '') === 'page-wait' && cur.progress && cur.progress.stage === 'page-budget') return true;
    await updateTask(taskId, { phase: 'page-wait', progress: { stage: 'page-budget', updatedAt: new Date().toISOString() } });
    return true;
  } catch { return false; }
}
async function clearPageWait(taskId) {
  const cur = getTask(taskId);
  if (cur && normalizeTaskStatus(cur.status) === 'running' && String(cur.phase || '') === 'page-wait') {
    try { await updateTask(taskId, { phase: 'retrying' }); } catch { /* ignore */ }
  }
}

let lastSpareRelease = 0;
async function preparePageForTask(task, agentId, timeoutMs = null) {
  const ch = await ensureChromeForWork('worker-prepare');
  if (!ch.ok) return { ok: false, reason: 'chrome-unavailable', detail: ch.errorCode || '' };
  const deadline = Date.now() + (timeoutMs == null ? pageQueueTimeoutMs() : timeoutMs);
  for (;;) {
    const cur = getTask(task.taskId);
    if (!isWaitableTask(cur)) return { ok: false, reason: 'canceled' };
    // P2-7：统一经容量预约 acquirePageSlot（租约 60s；等待时 running/queued page-wait 可见；失败释放）。
    const slot = await acquirePageSlot(agentId, {
      taskId: task.taskId,
      timeoutMs: Math.max(100, deadline - Date.now()),
      onWait: async () => { await markPageWait(task.taskId); if (Date.now() - lastSpareRelease > 10000) { lastSpareRelease = Date.now(); try { await releaseIdleSpare(); } catch { /* ignore */ } } },
    });
    if (!slot.ok) {
      if (Date.now() >= deadline) { await clearPageWait(task.taskId); return { ok: false, reason: 'page-budget-timeout' }; }
      continue;
    }
    let retryAfterSlot = false;
    try {
      await ensureAgentPage(agentId, { create: true });
      try { await dedupeAgentTabs(agentId); } catch { /* ignore */ }
      await clearPageWait(task.taskId);
      return { ok: true };
    } catch (e) {
      const msg = String((e && e.message) || e);
      if (/page-budget-full|window-full/.test(msg)) {
        await markPageWait(task.taskId);
        if (Date.now() - lastSpareRelease > 10000) {
          lastSpareRelease = Date.now();
          try { await releaseIdleSpare(); } catch { /* ignore */ }
        }
        if (Date.now() >= deadline) {
          await clearPageWait(task.taskId);
          return { ok: false, reason: /window-full/.test(msg) ? 'window-full' : 'page-budget-timeout' };
        }
        retryAfterSlot = true;
      } else {
        throw e;
      }
    } finally {
      releasePageSlot(slot.reservationId);
    }
    if (retryAfterSlot) { await sleepMs(1000); continue; }
  }
}

// 0.8.10-fixed：新 agent 也先等页容量（最多 pageQueueTimeoutSec），避免页满时立即失败。
async function waitForPageCapacity(task, timeoutMs = null) {
  const deadline = Date.now() + (timeoutMs == null ? pageQueueTimeoutMs() : timeoutMs);
  for (;;) {
    const cur = getTask(task.taskId);
    if (!isWaitableTask(cur)) return { ok: false, reason: 'canceled' };
    const ch = await ensureChromeForWork('worker-prepare');
    if (!ch.ok) return { ok: false, reason: 'chrome-unavailable', detail: ch.errorCode || '' };
    let managed = 0;
    try {
      const tabs = tabsHealth().tabs || {};
      managed = Object.values(tabs).filter((t) => t && t.purpose !== 'anchor' && t.reclaimPolicy !== 'never').length;
    } catch { /* ignore */ }
    let budget = 6;
    try {
      const rows = Object.values(readTasks().tasks || {}).filter((t) => t && !t.mergedInto && ['queued', 'running'].includes(String(t.status || '').toLowerCase()));
      const demand = new Set(rows.map((t) => String(t.agentId || '')).concat([String(task.agentId || '')])).size;
      budget = computePageBudget(Math.max(1, demand), readConfig());
    } catch { /* fallback */ }
    if (managed < budget) { await clearPageWait(task.taskId); return { ok: true }; }
    await markPageWait(task.taskId);
    if (Date.now() - lastSpareRelease > 10000) {
      lastSpareRelease = Date.now();
      try { await releaseIdleSpare(); } catch { /* ignore */ }
    }
    if (Date.now() >= deadline) { await clearPageWait(task.taskId); return { ok: false, reason: 'page-budget-timeout' }; }
    await sleepMs(1000);
  }
}

async function acquireGateWithDeadline(task, timeoutMs = null) {
  const deadline = Date.now() + (timeoutMs == null ? pageQueueTimeoutMs() : timeoutMs);
  const cur = getTask(task.taskId);
  if (!isWaitableTask(cur)) return { ok: false, reason: 'canceled' };
  const waitMs = Math.max(0, deadline - Date.now());
  const acquired = taskGate.acquire().then(() => 'got');
  const timer = new Promise((resolve) => setTimeout(() => resolve('timeout'), waitMs));
  const outcome = await Promise.race([acquired, timer]);
  if (outcome === 'got') {
    const now = getTask(task.taskId);
    if (!isWaitableTask(now)) { taskGate.release(); return { ok: false, reason: 'canceled' }; }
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

let heartbeatTestHooks = null;
export function configureHeartbeatTest(hooks) { heartbeatTestHooks = hooks && typeof hooks === 'object' ? hooks : null; }
// 心跳仅服务运行中任务：blocked 态无租约可续，也不应触发 hung-timeout/run-limit 重排（排队重排由探测/恢复路径显式处理）。
export function startTaskHeartbeat(taskId, everyMs = 5000) {
  let timer = null;
  let stopped = false;
  const stop = () => { if (stopped) return; stopped = true; try { clearInterval(timer); } catch { /* ignore */ } };
  timer = setInterval(async () => {
    try {
      let t = getTask(taskId);
      if (!t) { stop(); return; }
      if (heartbeatTestHooks && typeof heartbeatTestHooks.afterRead === 'function') {
        try { await heartbeatTestHooks.afterRead(taskId, t); } catch { /* ignore */ }
        t = getTask(taskId) || t;
      }
      const st = t ? normalizeTaskStatus(t.status) : '';
      if (!t || st !== 'running') { stop(); return; }
      const hbAge = heartbeatAgeSec(t);
      const runAge = t.startedAt ? Math.round((Date.now() - Date.parse(t.startedAt)) / 1000) : taskAgeSec(t);
      const maxRun = Math.max(60, Number(readConfig().maxRunSec) || Math.max(60, (Number(readConfig().taskMaxTtlSec) || 3600) - 85));
      if (hbAge >= 360) {
        stop();
        await markTaskRetry(taskId, { reason: 'hung-timeout', errorCode: 'hung-timeout', error: 'hung-timeout：心跳超过 360 秒', recoveryAction: 'requeue' }).catch(() => {});
        return;
      }
      if (runAge >= maxRun) {
        stop();
        await markTaskRetry(taskId, { reason: 'run-limit', errorCode: 'run-limit', error: 'run-limit：超过 ' + maxRun + ' 秒', recoveryAction: 'requeue' }).catch(() => {});
        return;
      }
      if (t.lease && Number(t.lease.ownerPid) === process.pid) {
        await renewTaskLease(taskId, { ownerPid: process.pid, attempt: Number(t.attempt || 1), ttlMs: readSchedulerConfig().leaseTtlMs }).catch(() => {});
      }
      await touchTask(taskId);
    } catch { /* ignore */ }
  }, Math.max(1000, Number(everyMs) || 5000));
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

function isTerminalTask(task) {
  return !!(task && TERMINAL_STATES.includes(normalizeTaskStatus(task.status)));
}

function taskBaselineOf(t) {
  const lb = (t && t.latestBaseline && typeof t.latestBaseline === 'object') ? t.latestBaseline : {};
  return {
    users: Number(lb.userMsgBaseline ?? lb.user ?? (t && t.userMsgBaseline) ?? 0) || 0,
    answers: Number(lb.assistantMsgBaseline ?? lb.assistant ?? (t && t.assistantMsgBaseline) ?? 0) || 0,
  };
}

// 0.10.2：上传/WAF 类阻塞任务若含知识库可识别附件，附加只读 rectification；无命中附通用上传失败条目（扫 task.files 带 path + root，按 sha256 缓存）。
function attachRectificationReadonly(task, target) {
  const st = normalizeTaskStatus(task && task.status);
  const ecBase = normalizeLegacyErrorCode((task && (task.errorCode || task.reason)) || '');
  if (st === 'blocked' && (ecBase === 'upload-failed' || ecBase === 'upload-timeout' || ecBase === 'platform-waf-blocked')) {
    const scanList = Array.isArray(task.files) && task.files.length ? task.files : (Array.isArray(task.requestFiles) ? task.requestFiles : []);
    const rect = scanFilesForRectification(scanList, { root: task.root || ROOT });
    const gen = ecBase === 'platform-waf-blocked' ? (genericWafRectification() || genericUploadRectification()) : genericUploadRectification();
    if (rect || gen) target.rectification = rect || gen;
  }
  return target;
}

function taskStatusView(task) {
  const st = normalizeTaskStatus(task.status);
  const terminal = TERMINAL_STATES.includes(st);
  const diagId = String((task.diagnostics && task.diagnostics.lastDiagId) || task.lastDiagId || '');
  const view = {
    ...task,
    status: st,
    pending: !terminal,
    retryAttempts: Number(task.retryAttempts || 0),
    lastRecoveryAction: String(task.lastRecoveryAction || ''),
    lastDiagId: diagId,
    blockedReason: String(st === 'blocked' ? (task.errorCode || task.reason || '') : (task.errorCode || '')),
    nextAction: String(task.nextAction || ''),
    result: String(task.result || ''),
  };
  return attachRectificationReadonly(task, view);
}

// v0.5 任务类响应：ok=请求受理且无错误（含未完成受理/阻塞/等待超时）；pending=未终态；result 仅 done 非空。
function taskWaitResponse(task, { terminal = false, timedOut = false, waitedSec = 0 } = {}) {
  const st = normalizeTaskStatus(task.status);
  const isTerminal = TERMINAL_STATES.includes(st);
  const doneOk = st === 'done' && !!String(task.result || '').trim();
  const diagId = String((task.diagnostics && task.diagnostics.lastDiagId) || task.lastDiagId || '');
  const base = {
    taskId: task.taskId,
    agentId: task.agentId,
    status: st,
    phase: st === 'done' ? 'completed' : String(task.phase || ''),
    deliveryState: String(task.deliveryState || ''),
    errorCode: st === 'done' ? '' : normalizeLegacyErrorCode(task.errorCode || (isTerminal ? (task.reason || st) : '')),
    terminal: isTerminal,
    timedOut: !!timedOut,
    waitedSec: Number(waitedSec) || 0,
    retryAttempts: Number(task.retryAttempts || 0),
    lastRecoveryAction: String(task.lastRecoveryAction || ''),
    lastDiagId: diagId,
    blocked: st === 'blocked',
    blockedReason: st === 'blocked' ? String(normalizeLegacyErrorCode(task.errorCode || task.reason || '')) : '',
    nextAction: String(task.nextAction || ''),
    progress: task.progress && typeof task.progress === 'object' ? task.progress : null,
    upload: task.upload && typeof task.upload === 'object' ? task.upload : null,
    autoRecovery: task.autoRecovery && typeof task.autoRecovery === 'object' ? task.autoRecovery : null,
    retryAfterSec: st === 'blocked' ? retryAfterSecOf(task) : ((task.progress && task.progress.stage === 'waiting-chrome') ? (Number(task.progress.retryAfterSec) || 5) : 0),
  };
  attachRectificationReadonly(task, base);
  if (st === 'suspended') {
    return { ok: true, accepted: true, pending: false, ...base, terminal: false, suspended: true, suspendReason: String(task.suspendReason || ''), suspendExpiresAt: String(task.suspendExpiresAt || ''), cancelSource: String(task.cancelSource || ''), cancelEvidence: String(task.cancelEvidence || ''), resumeHint: '再次发起同任务（同 agent+kind+requestHash）或 glm_wait({taskId, resume:true}) 可恢复', result: null };
  }
  if (doneOk) return { ok: true, accepted: true, pending: false, ...base, result: String(task.result) };
  if (isTerminal) {
    if (st === 'done') base.errorCode = 'empty-result';
    return { ok: false, accepted: true, pending: false, ...base, result: null };
  }
  return { ok: true, accepted: true, pending: true, ...base, result: null };
}

function finalTaskResponse(task, extra = {}) {
  const st = normalizeTaskStatus(task.status);
  const r = taskWaitResponse(task, { terminal: true, timedOut: false, waitedSec: 0 });
  if (st === 'done' && String(task.result || '').trim()) {
    const payload = task.resultPayload && typeof task.resultPayload === 'object' ? task.resultPayload : {};
    return {
      ...payload,
      ...r,
      text: String(task.result),
      conversationId: String(task.conversationId || payload.conversationId || ''),
      windowId: Number(task.windowId || payload.windowId || 0) || 0,
      ...extra,
    };
  }
  return { ...r, ...extra };
}

function pendingTaskResponse(task, extra = {}) {
  const r = taskWaitResponse(task, { terminal: false, timedOut: true, waitedSec: 0 });
  return { ...r, ...extra };
}

function respondedForTask(task, extra = {}) {
  return isTerminalTask(task) ? finalTaskResponse(task, extra) : pendingTaskResponse(task, extra);
}

function invalidToolResponse(errorCode, extra = {}) {
  return { ok: false, accepted: false, pending: false, errorCode: String(errorCode || 'invalid-request'), result: null, ...extra };
}

async function waitAndRespond(task, timeoutSec, extra = {}) {
  const startedAt = Date.now();
  const finished = await waitTaskOutcome(task.taskId, timeoutSec);
  const cur = finished || getTask(task.taskId) || task;
  const terminal = isTerminalTask(cur);
  const st = normalizeTaskStatus(cur.status);
  const stoppedEarly = !terminal && (st === 'blocked' || cur.resumeUncertain === true || !!cur.mergedInto);
  if (terminal && st === 'done' && String(cur.result || '').trim()) {
    try { await markTaskDelivered(cur.taskId, 'sync'); } catch { /* ignore */ }
  }
  const r = taskWaitResponse(cur, { terminal, timedOut: !terminal && !stoppedEarly, waitedSec: Math.round((Date.now() - startedAt) / 1000) });
  return { ...r, ...extra };
}

async function writeTaskDiagnostic(task, event, extra = {}) {
  try {
    const r = await writeDiagnostic({
      taskId: task.taskId || '', agentId: task.agentId || '', cid: task.cid || task.conversationId || '', targetId: task.targetId || '',
      kind: task.kind || '', version: task.version || '', batch: task.batch || '',
      phase: extra.phase || task.phase || '', status: extra.status || task.status || '',
      attempt: task.attempt || 1, retryAttempts: task.retryAttempts || 0,
      errorCode: extra.errorCode || task.errorCode || '', decision: extra.decision || '', recoveryAction: extra.recoveryAction || '',
      nextAction: extra.nextAction || task.nextAction || '', page: extra.page || { baseline: task.latestBaseline || { userMsgBaseline: task.userMsgBaseline, assistantMsgBaseline: task.assistantMsgBaseline } },
      detail: extra.detail || '',
    });
    return r && r.diagId ? r.diagId : '';
  } catch { return ''; }
}

async function handleCancelTool(agentId, args) {
  const taskId = String(args.taskId || '').trim();
  if (!taskId) return invalidToolResponse('task-required', { agentId, hint: 'glm_cancel 需要 taskId' });
  const task = getTask(taskId);
  if (!task) {
    const r = await writeDiagnostic({ taskId: '', event: 'task-not-found', agentId, errorCode: 'task-not-found', decision: 'cancel-missing', detail: 'requested=' + textFingerprint(taskId) });
    return { ok: false, accepted: true, pending: false, errorCode: 'task-not-found', status: 'not-found', result: null, agentId, diagId: r.diagId };
  }
  if (isTerminalTask(task)) {
    return { ok: true, accepted: true, pending: false, taskId, status: normalizeTaskStatus(task.status), phase: task.phase, canceled: normalizeTaskStatus(task.status) === 'canceled', alreadyTerminal: true, result: null, errorCode: String(task.errorCode || '') };
  }
  const diagId = await writeTaskDiagnostic(task, 'cancel', { errorCode: 'canceled', decision: 'user-cancel', recoveryAction: 'cancel', status: 'canceled', phase: 'canceled' });
  // 停止生成中任务的等待/生成（不删除页面消息、不改写页面用户内容）。
  try {
    const page = await ensureAgentPage(task.agentId, { create: false, readOnly: true });
    if (page && page.webSocketDebuggerUrl) {
      try {
        await evaluate(page.webSocketDebuggerUrl, "(() => { const b = document.querySelector('button.send-button--stop'); if (b) b.click(); return !!b; })()", 5);
      } catch { /* best-effort */ }
    }
  } catch { /* best-effort */ }
  try { releaseWrite(task.agentId); } catch { /* ignore */ }
  const out = await cancelTask(taskId, { reason: 'agent-cancel', diagId });
  const cur = out && out.task ? out.task : (getTask(taskId) || task);
  return {
    ok: true, accepted: true, pending: false, taskId, status: normalizeTaskStatus(cur.status), phase: cur.phase,
    canceled: normalizeTaskStatus(cur.status) === 'canceled', alreadyTerminal: !!(out && out.alreadyTerminal), result: null, errorCode: String(cur.errorCode || ''), diagId,
  };
}

function duplicateSummaries(candidates, requestHash) {
  return sortDuplicateCandidates(candidates).slice(0, 5).map((t) => candidateSummary(t, { requestHash, relation: t.relation || 'exact' }));
}

async function handleDecideDuplicateTool(agentId, args) {
  const taskId = String(args.taskId || '').trim();
  const decision = String(args.duplicateDecision || '').trim();
  if (!taskId) return invalidToolResponse('task-required', { agentId, hint: 'glm_decide_duplicate 需要 taskId' });
  if (!['reuse', 'new'].includes(decision)) return invalidToolResponse('invalid-duplicate-decision', { agentId, allowed: ['reuse', 'new'] });
  const task = getTask(taskId);
  if (!task) {
    const r = await writeDiagnostic({ taskId: '', event: 'task-not-found', agentId, errorCode: 'task-not-found', decision: 'decide-missing', detail: 'requested=' + textFingerprint(taskId) });
    return { ok: false, accepted: true, pending: false, errorCode: 'task-not-found', status: 'not-found', result: null, agentId, diagId: r.diagId };
  }
  if (String(task.phase || '') !== 'awaiting-duplicate-decision') {
    // v0.5：决议请求被拒 = ok:false,pending:false,result:null,errorCode；任务自身是否仍待处理以 taskPending/status/phase 表达。
    return { ok: false, accepted: true, pending: false, taskPending: !isTerminalTask(task), taskId, status: normalizeTaskStatus(task.status), phase: task.phase, errorCode: 'not-awaiting-decision', result: null };
  }
  if (decision === 'new') {
    const diagId = await writeTaskDiagnostic(task, 'duplicate-decision', { decision: 'duplicate-new', recoveryAction: 'requeue-same-task' });
    const updated = await updateTask(taskId, { status: 'queued', phase: 'queued', reason: 'duplicate-decision-new', error: '', errorCode: '', mergedInto: '' });
    const t = updated || (getTask(taskId) || { ...task, status: 'queued', phase: 'queued' });
    launchRecordedTask(t);
    const waitSec = Math.max(0, Number(args.timeoutSec) || 0);
    if (waitSec > 0 && args.async !== true) return waitAndRespond(t, waitSec, { duplicateDecision: 'new', decisionRequired: false, diagId: diagId || undefined });
    return { ok: true, accepted: true, pending: true, taskId, status: normalizeTaskStatus(t.status), phase: t.phase, result: null, duplicateDecision: 'new', decisionRequired: false, diagId: diagId || undefined };
  }
  // reuse：只接受本次同键 exact 候选的可复用组（1–3）
  const all = Object.values(readTasks().tasks || {}).filter((t) => t && !t.mergedInto && String(t.taskId) !== taskId && t.requestHash && t.requestHash === task.requestHash);
  const sorted = sortDuplicateCandidates(all);
  const summaries = duplicateSummaries(sorted, task.requestHash || '');
  const requestedTarget = String(args.targetTaskId || '').trim();
  let chosen = null;
  try {
    chosen = chooseReuseCandidate(sorted, { targetTaskId: requestedTarget });
  } catch (e) {
    if (e && e.code === 'invalid-target-task') {
      const origTarget = String(task.targetTaskId || '');
      if (origTarget && requestedTarget === origTarget && !sorted.some((t) => String(t.taskId) === origTarget)) {
        return { ok: false, accepted: true, pending: false, taskPending: true, taskId, status: task.status, phase: task.phase, errorCode: 'candidate-unavailable', nextAction: '改用 duplicateDecision:"new" 或等待恢复', result: null, candidates: summaries };
      }
      return invalidToolResponse('invalid-target-task', { detail: String((e && e.message) || e) });
    }
    throw e;
  }
  if (!chosen) {
    return { ok: false, accepted: true, pending: false, taskPending: true, taskId, status: task.status, phase: task.phase, errorCode: 'candidate-unavailable', nextAction: '改用 duplicateDecision:"new" 或等待恢复', result: null, candidates: summaries };
  }
  const diagId = await writeTaskDiagnostic(task, 'duplicate-decision', { decision: 'duplicate-reuse', recoveryAction: 'merge-into-candidate', detail: 'candidate=' + chosen.taskId });
  await updateTask(taskId, { status: 'canceled', phase: 'canceled', reason: 'duplicate-reused', mergedInto: String(chosen.taskId), result: '', errorCode: '' }).catch(() => {});
  const extra = { duplicate: true, reused: false, reusedTaskId: String(chosen.taskId), candidates: summaries, originalTaskId: taskId, diagId: diagId || undefined };
  if (isTerminalTask(chosen)) {
    if (normalizeTaskStatus(chosen.status) === 'done' && String(chosen.result || '').trim()) {
      try { await markTaskDelivered(chosen.taskId, 'reuse'); } catch { /* ignore */ }
      return finalTaskResponse(getTask(chosen.taskId) || chosen, { ...extra, reused: true });
    }
    return finalTaskResponse(chosen, extra);
  }
  const waitSec = Math.max(0, Number(args.timeoutSec) || 0);
  if (waitSec > 0 && args.async !== true) {
    const finished = await waitTaskTerminal(chosen.taskId, waitSec);
    const cur = finished || getTask(chosen.taskId) || chosen;
    const terminal = isTerminalTask(cur);
    const reusedDone = terminal && normalizeTaskStatus(cur.status) === 'done' && String(cur.result || '').trim();
    if (reusedDone) { try { await markTaskDelivered(cur.taskId, 'reuse'); } catch { /* ignore */ } }
    return { ...taskWaitResponse(cur, { terminal, timedOut: !terminal, waitedSec: waitSec }), ...extra, reused: !!reusedDone };
  }
  return { ...taskWaitResponse(chosen, { terminal: false, timedOut: true, waitedSec: 0 }), ...extra, reused: false };
}

export async function callTool(name, args) {
  const agentId = normalizeAgentId(args.agentId);
  if (name === 'glm_cancel') return await handleCancelTool(agentId, args || {});
  if (name === 'glm_decide_duplicate') return await handleDecideDuplicateTool(agentId, args || {});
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
    if (!taskId) return { ok: false, accepted: false, pending: false, errorCode: 'task-required', result: null, agentId, hint: 'glm_wait 需要 taskId；先用 glm_ask/glm_review 异步提交获取' };
    const rawWait = Number(args.timeoutSec);
    const maxWait = Math.min(600, Math.max(0, Number.isFinite(rawWait) && args.timeoutSec !== undefined && args.timeoutSec !== null && args.timeoutSec !== '' ? rawWait : 120));
    const deadline = Date.now() + maxWait * 1000;
    const startedAt = Date.now();
    let task = getTask(taskId);
    if (!task) {
      const cached = getCachedTaskResult(taskId, { ttlSec: Math.max(60, Number(readConfig().taskResultCacheSec) || 86400) });
      if (cached) {
        const hit = markCachedDelivered(taskId) || cached;
        return {
          ok: true, accepted: true, pending: false, taskId, agentId: cached.agentId || agentId, status: 'done',
          phase: 'completed', errorCode: '', deliveryState: hit.deliveryState || 'delivered',
          deliveredAt: hit.deliveredAt || '', result: String(cached.result || ''), terminal: true, timedOut: false, waitedSec: 0, fromCache: true,
          retryAttempts: 0, lastRecoveryAction: '', lastDiagId: '', blockedReason: '', nextAction: '',
        };
      }
      const diag = await writeDiagnostic({ taskId: '', event: 'task-not-found', agentId, errorCode: 'task-not-found', decision: 'query-missing', detail: 'requested=' + textFingerprint(taskId) });
      return { ok: false, accepted: true, pending: false, errorCode: 'task-not-found', status: 'not-found', result: null, agentId, diagId: diag.diagId };
    }
    const followTask = resolveMergedTask(task);
    const followId = String((followTask && followTask.taskId) || taskId);
    let waited = followTask;
    if (waited && normalizeTaskStatus(waited.status) === 'suspended') {
      if (args.resume === true) {
        await resumeTask(taskId, { source: 'glm_wait-resume' }).catch(() => {});
        waited = getTask(followId) || waited;
      } else {
        return { ...taskWaitResponse(waited, { terminal: false, timedOut: false, waitedSec: 0 }) };
      }
    }
    while (waited && !isTerminalTask(waited) && normalizeTaskStatus(waited.status) !== 'suspended' && Date.now() < deadline) {
      await sleepMs(500);
      waited = getTask(followId);
    }
    if (!waited) {
      const diag = await writeDiagnostic({ taskId: '', event: 'task-not-found', agentId, errorCode: 'task-not-found', decision: 'query-missing', detail: 'requested=' + textFingerprint(taskId) });
      return { ok: false, accepted: true, pending: false, errorCode: 'task-not-found', status: 'not-found', result: null, agentId, diagId: diag.diagId };
    }
    const terminal = isTerminalTask(waited);
    if (terminal && normalizeTaskStatus(waited.status) === 'done' && String(waited.result || '').trim()) {
      try { await markTaskDelivered(followId, 'wait'); waited = getTask(followId) || waited; } catch { /* ignore */ }
    }
    return { ...taskWaitResponse(waited, { terminal, timedOut: !terminal, waitedSec: Math.round((Date.now() - startedAt) / 1000) }), ...(followId !== taskId ? { requestedTaskId: taskId, followedMerged: true } : {}) };
  }

  if (name === 'glm_status') {
    if (args.taskId) {
      const reqId = String(args.taskId);
      const rawTask = getTask(reqId);
      if (!rawTask) {
        const cached = getCachedTaskResult(reqId, { ttlSec: Math.max(60, Number(readConfig().taskResultCacheSec) || 86400) });
        if (cached) {
          return {
            ok: true, accepted: true, pending: false, agentId, task: { ...cached, deliveryState: cached.deliveryState || 'available', terminal: true, pending: false, result: String(cached.result || '') }, taskId: reqId,
            status: cached.status || 'done', phase: 'completed', result: String(cached.result || ''), errorCode: '', state: 'done', ageSec: 0, heartbeatAgeSec: 0, fromCache: true,
            retryAttempts: 0, lastRecoveryAction: '', lastDiagId: '', blockedReason: '', nextAction: '',
          };
        }
        const diag = await writeDiagnostic({ taskId: '', event: 'task-not-found', agentId, errorCode: 'task-not-found', decision: 'query-missing', detail: 'requested=' + textFingerprint(reqId) });
        return { ok: false, accepted: true, pending: false, errorCode: 'task-not-found', status: 'not-found', result: null, agentId, task: null, error: 'task-not-found', state: 'not-found', diagId: diag.diagId };
      }
      const task = resolveMergedTask(rawTask);
      const view = taskStatusView(task);
      const topResult = view.pending ? null : (normalizeTaskStatus(view.status) === 'done' && String(view.result || '').trim() ? String(view.result) : null);
      return {
        ok: true, accepted: true, pending: view.pending, agentId, task: view, taskId: view.taskId, status: view.status, phase: view.phase, result: topResult, errorCode: view.errorCode,
        state: displayTaskState(task), ageSec: taskAgeSec(task), heartbeatAgeSec: heartbeatAgeSec(task),
        retryAttempts: view.retryAttempts, lastRecoveryAction: view.lastRecoveryAction, lastDiagId: view.lastDiagId, blockedReason: view.blockedReason, nextAction: view.nextAction,
        ...(view.rectification ? { rectification: view.rectification } : {}),
        ...(view.taskId !== reqId ? { requestedTaskId: reqId, followedMerged: true } : {}),
      };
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
    const cacheTtlSec = Math.max(60, Number(readConfig().taskResultCacheSec) || 86400);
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
    const resumeId = String(args.resumeTaskId || '').trim();
    const existingTaskId = String(args.taskId || '').trim();
    let selfAgent = '';
    let selfTask = null;
    if (existingTaskId) {
      selfTask = getTask(existingTaskId);
      if (!selfTask) throw new Error('task-not-found');
      selfAgent = String(selfTask.agentId || args.agentId || '');
      const stNow = normalizeTaskStatus(selfTask.status);
      if (TERMINAL_STATES.includes(stNow)) throw new Error('task-terminal');
      if (SELF_REVIEW_ACTIVE.has(selfAgent)) {
        throw new Error('agent-busy：同一自评审会话已有任务执行中，请等待完成或传 isolate:true');
      }
      SELF_REVIEW_ACTIVE.add(selfAgent);
      if (!(stNow === 'running' && selfTask.lease && Number(selfTask.lease.ownerPid) === process.pid)) {
        const claimed = await claimTask(selfTask.taskId, { ownerPid: process.pid, ttlMs: readSchedulerConfig().leaseTtlMs });
        if (!claimed) throw new Error('claim-failed：任务认领失败');
        selfTask = claimed;
      }
      if (String(selfTask.phase || '') === 'queued' || String(selfTask.phase || '') === 'received') {
        selfTask = await updateTask(selfTask.taskId, { phase: 'claimed' }) || selfTask;
      }
      args.agentId = selfAgent;
    } else {
      selfAgent = selfReviewAgentId(args.files || [], ctx.version, isolate);
      if (SELF_REVIEW_ACTIVE.has(selfAgent)) {
        throw new Error('agent-busy：同一自评审会话已有任务执行中，请等待完成或传 isolate:true');
      }
      SELF_REVIEW_ACTIVE.add(selfAgent);
      if (resumeId) {
        selfTask = await updateTask(resumeId, { status: 'queued', phase: 'queued', reason: 'resume', error: '' }, { recovery: true });
        if (!selfTask) throw new Error('resume-task-not-found');
        selfTask = await updateTask(resumeId, { status: 'running', phase: 'claimed', attempt: Number(args.attempt || selfTask.attempt || 1) });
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
          phase: 'claimed',
        });
      }
    }
    const stopHeartbeat = startTaskHeartbeat(selfTask.taskId);
    LOCAL_TASKS.add(selfTask.taskId);
    auditLog({ agentId: selfAgent, action: 'self-review-context', version: ctx.version, batch: ctx.batch, isolate, at: new Date().toISOString() });
    let page = null;
    let reserved = false;
    let cleanupCid = '';
    let selfGateHeld = false;
    const selfAttemptAtStart = Number(selfTask.attempt || 0);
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
      await ensureTaskModelReady(ws, selfTask.taskId);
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
      const selfAllowAdopt = !expectedCid && !guard.pageCid;
      if (hasFiles) {
        await ensureModelReadyForSend(ws, selfTask.taskId);
        await markTaskSending(selfTask.taskId, await ensureNotGenerating(ws, selfAgent));
        const selfFileWait = Math.max(60, Number(args.timeoutSec) || 900);
        let selfFileDeadline = 0;
        let selfSendBinding = null;
        let selfUploadSeq = 0;
        await maybeActivateTaskPage(selfTask.taskId, page.id);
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
            onBeforeSubmit: async () => { await updateTask(selfTask.taskId, { sendSubmitAt: new Date().toISOString() }); },
            uploadTimeoutSec: clampUploadTimeoutSec(readConfig().uploadTimeoutSec, 600),
            onEvent: (ev) => {
              selfUploadSeq++;
              if (!['upload-start', 'upload-complete', 'upload-failed', 'upload-page-retry', 'upload-progress', 'upload-deadline-warning'].includes(ev.type) && selfUploadSeq % 6 !== 1) return;
              const curT = getTask(selfTask.taskId) || {};
              const up = { ...(curT.upload && typeof curT.upload === 'object' ? curT.upload : {}), lastEvent: ev.type, updatedAt: new Date().toISOString() };
              if (ev.type === 'upload-start') { up.total = Number(ev.count) || 0; up.done = 0; up.failed = 0; up.deadlineSec = Number(ev.deadlineSec) || 0; }
              if (ev.type === 'upload-complete') up.done = Number(ev.count) || up.total || 0;
              if (ev.type === 'upload-failed') up.failed = (Number(up.failed) || 0) + 1;
              if (ev.elapsedMs != null) up.elapsedMs = Number(ev.elapsedMs) || 0;
              if (ev.deadlineSec != null) up.deadlineSec = Number(ev.deadlineSec) || 0;
              updateTask(selfTask.taskId, { upload: up, progress: { stage: 'uploading', updatedAt: new Date().toISOString() } }).catch(() => {});
            },
            onStarted: async (started) => {
              const cid = assertStartedCid(selfAgent, guard.pageCid, started.url);
              if (cid) syncChecked(selfAgent, { conversationId: cid }, guard.pageCid);
              selfSendBinding = makeSendBinding(page, args.instruction, started);
              try { await updateTask(selfTask.taskId, { phase: 'sent', conversationId: cid || guard.pageCid || '', targetId: page.id, sendBinding: selfSendBinding, progress: { stage: 'waiting-answer', updatedAt: new Date().toISOString() } }); } catch { /* ignore */ }
              selfFileDeadline = Date.now() + selfFileWait * 1000;
            },
            waitReply: async (wsUrl, started, timeoutSec, expectedCid) => waitForReplyWithRecovery({
              agentId: selfAgent, page, started, expectedCid: expectedCid || guard.pageCid || conversationIdFromUrl(started.url || '') || '',
              timeoutSec, deadline: selfFileDeadline || (Date.now() + Number(timeoutSec) * 1000), setPage: setSelfPage,
              taskId: selfTask.taskId, promptText: args.instruction,
              allowCidAdopt: selfAllowAdopt, sendBinding: selfSendBinding,
            }),
          }
        );
      } else {
        await ensureModelReadyForSend(ws, selfTask.taskId);
        await markTaskSending(selfTask.taskId, await ensureNotGenerating(ws, selfAgent));
        await updateTask(selfTask.taskId, { sendSubmitAt: new Date().toISOString() });
        const started = await startPrompt(ws, args.instruction, guard.pageCid);
        if (!started.ok) {
          await clearSendSubmitIfUnsent(selfTask.taskId, started);
          if (started.error === 'login-required') throw new Error('登录已失效：请告知用户本人在 Chrome 中重新登录 chatglm.cn 后再调用。');
          if (started.error === 'send-lost') throw new Error('send-lost：5 秒内没有出现用户消息，已自动重发一次仍失败；请检查页面后重发');
          throw new Error('发送失败：' + (started.error || '未知原因'));
        }
        const selfTextTimeout = Math.max(60, Number(args.timeoutSec) || 900);
        const startedSelfCid = assertStartedCid(selfAgent, guard.pageCid, started.url);
        if (startedSelfCid) syncChecked(selfAgent, { conversationId: startedSelfCid }, guard.pageCid);
        const selfSendBinding = makeSendBinding(page, args.instruction, started);
        try { await updateTask(selfTask.taskId, { phase: 'sent', conversationId: startedSelfCid || guard.pageCid || '', targetId: page.id, sendBinding: selfSendBinding, progress: { stage: 'waiting-answer', updatedAt: new Date().toISOString() } }); } catch { /* ignore */ }
        const reply = await waitForReplyWithRecovery({
          agentId: selfAgent, page, started, expectedCid: guard.pageCid || startedSelfCid || conversationIdFromUrl(started.url || '') || '',
          timeoutSec: selfTextTimeout, deadline: Date.now() + selfTextTimeout * 1000, setPage: setSelfPage,
          taskId: selfTask.taskId, promptText: args.instruction,
          allowCidAdopt: selfAllowAdopt, sendBinding: selfSendBinding,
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
      await completeTaskWithChainGuard(selfTask.taskId, {
        phase: 'completed',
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
      const friendly = /page-budget-full/.test(msg) ? 'self-review 页预算已满' : msg;
      auditLog({ agentId: selfAgent, action: 'self-review-failed', reason: friendly.slice(0, 200), errorCode: String((e && (e.code || e.errorCode)) || '') });
      try {
        const cur = getTask(selfTask.taskId);
        if (cur && Number(cur.attempt || 0) !== selfAttemptAtStart) {
          auditLog({ agentId: selfAgent, action: 'self-review-stale-attempt', taskId: selfTask.taskId, attemptAtStart: selfAttemptAtStart, attemptNow: Number(cur.attempt || 0) });
        } else if (cur && !isTerminalTask(cur) && normalizeTaskStatus(cur.status) !== 'blocked') {
          try {
            // 与 runTaskWorkerLoop 同一失败分类/落盘：诊断快照 + blocked / failed / recover-wait(collector) / retrying。
            const info = classifyTaskFailure(e, cur);
            const diagPage = (e && e.page) ? e.page : { baseline: cur.latestBaseline || { userMsgBaseline: cur.userMsgBaseline, assistantMsgBaseline: cur.assistantMsgBaseline } };
            const diagRes = await writeDiagnostic({
              taskId: cur.taskId, agentId: cur.agentId || selfAgent, cid: cur.cid || cur.conversationId || '', targetId: cur.targetId || '',
              kind: cur.kind || 'self-review', version: cur.version, batch: cur.batch, phase: cur.phase, status: cur.status,
              attempt: cur.attempt, retryAttempts: cur.retryAttempts, errorCode: info.errorCode, decision: info.action,
              recoveryAction: info.recoveryAction, nextAction: info.nextAction || '', page: diagPage,
              detail: friendly.slice(0, 240),
            }).catch(() => null);
            const did = diagRes && diagRes.diagId ? diagRes.diagId : '';
            if (info.errorCode === 'model-busy' || /model-busy|服务器被挤爆|请稍后重试|服务器繁忙|服务繁忙|当前使用人数过多|overloaded/i.test(String((e && e.message) || e))) {
              const busyNote = await noteModelBusyFailure(cur.taskId);
              if (busyNote && busyNote.action === 'pause') {
                await markTaskBlocked(cur.taskId, 'blocked_model', { reason: 'model-paused', errorCode: 'model-paused', error: friendly, diagId: did, nextAction: '模型三档均忙/报错（GLM-5.4 深度→GLM-5.3 极致→GLM-5.3-Flash 极致）；任务已暂停 5 分钟并通知委托方：请等待恢复或调用 glm_cancel 取消' }).catch(() => {});
                return;
              }
            }
            if (info.action === 'blocked') {
              await markTaskBlocked(cur.taskId, info.phase || 'blocked_runtime', { reason: info.errorCode, errorCode: info.errorCode, error: friendly, diagId: did, nextAction: info.nextAction || '', recoveryAction: info.recoveryAction }).catch(() => {});
            } else if (info.action === 'rebind') {
              await rebindTaskAfterConversationLost(cur, { where: 'scheduler' }).catch(() => {});
            } else if (info.action === 'suspend') {
              await suspendTaskEv(cur.taskId, { reason: info.suspendReason || 'user-cancel', nextAction: info.nextAction || '', cancelSource: 'user', cancelEvidence: 'inferred', diagId: did }).catch(() => {});
            } else if (info.action === 'failed') {
              const fin = await finalizeTask(cur.taskId, 'failed', '', info.errorCode || 'failed', { errorCode: info.errorCode || 'failed', nextAction: info.nextAction || '' }).catch(() => null);
              if (fin) await updateTask(cur.taskId, { error: friendly.slice(0, 500), ...(info.nextAction ? { nextAction: info.nextAction } : {}) }).catch(() => {});
            } else if (info.recoveryMode === 'resend-lost') {
              await markTaskRetry(cur.taskId, { reason: info.errorCode, errorCode: info.errorCode, error: friendly, recoveryAction: info.recoveryAction, diagId: did, resendLost: true, expectedAttempt: Number(cur.attempt || 0) }).catch(() => {});
            } else if (info.recoveryMode === 'collector') {
              const updatedR = await markRecoverWaitAtomic(cur.taskId, { reason: info.errorCode, errorCode: info.errorCode, recoveryAction: info.recoveryAction || 'recover-wait', diagId: did });
              if (updatedR) { try { startRecoverCollector(updatedR, { force: true }); } catch { /* ignore */ } }
            } else {
              await markTaskRetry(cur.taskId, { reason: info.errorCode, errorCode: info.errorCode, error: friendly, recoveryAction: info.recoveryAction, diagId: did, expectedAttempt: selfAttemptAtStart }).catch(() => {});
            }
            try { e.taskClassified = true; } catch { /* ignore */ }
          } catch {
            await updateTask(selfTask.taskId, { error: friendly.slice(0, 500) }).catch(() => {});
          }
        } else if (cur && !isTerminalTask(cur)) {
          await updateTask(selfTask.taskId, { error: friendly.slice(0, 500) });
        }
      } catch { /* ignore */ }
      throw e;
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
    const expectedCid = String(args.expectedCid || '').trim();
    if (expectedCid && String(rec.conversationId) !== expectedCid) {
      auditLog({ agentId, action: 'mark-done-skipped', reason: 'session-moved', expectedCid, currentCid: rec.conversationId, taskId: String(args.taskId || ''), targetId: rec.targetId || '' });
      return {
        ok: true,
        agentId,
        alreadyDone: !!rec.done,
        skipped: 'session-moved',
        conversationId: rec.conversationId,
        title: rec.title || '',
        titleChanged: false,
        ...closeoutFields(agentId),
      };
    }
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
          const rr = await renameWithRefreshVerify(ws, doneTitle, before.conversationId, { agentId, beforeTitle: currentTitle || '', allowConfirmRetry: true });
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
    await ensureTaskModelReady(ws, args.taskId);
    let guard = await assertPageWritable(agentId, page, ws);
    guard = await rotateStaleReviewSession(agentId, guard, page, ws, args.taskId);
    syncChecked(agentId, { version: ctx.version, batch: ctx.batch, contextAt: new Date().toISOString() }, guard.rec.conversationId || guard.pageCid || '');
    mustReserve(agentId, guard.pageCid, page.id);
    reserved = true;

    if (name === 'glm_ask') {
      if (!args.prompt || typeof args.prompt !== 'string') throw new Error('缺少 prompt');
      await ensureModelReadyForSend(ws, args.taskId);
      await markTaskSending(args.taskId, await ensureNotGenerating(ws, agentId));
      await updateTask(args.taskId, { sendSubmitAt: new Date().toISOString() });
      const started = await startPrompt(ws, args.prompt, guard.rec.conversationId);
      if (!started.ok) {
        await clearSendSubmitIfUnsent(args.taskId, started);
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
      const allowCidAdopt = !guard.pageCid && !guard.rec.conversationId;
      const sendBinding = makeSendBinding(page, args.prompt, started);
      try { await updateTask(args.taskId, { phase: 'sent', conversationId: startedCid || guard.rec.conversationId || '', targetId: page.id, sendBinding, progress: { stage: 'waiting-answer', updatedAt: new Date().toISOString() } }); } catch { /* ignore */ }
      const waitTimeout = Math.max(30, Number(args.timeoutSec) || 600);
      const reply = await waitForReplyWithRecovery({
        agentId, page, started, expectedCid: guard.rec.conversationId || startedCid || '',
        timeoutSec: waitTimeout, deadline: Date.now() + waitTimeout * 1000, setPage,
        taskId: args.taskId, promptText: args.prompt, allowCidAdopt, sendBinding,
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
      await ensureModelReadyForSend(ws, args.taskId);
      await markTaskSending(args.taskId, await ensureNotGenerating(ws, agentId));
      await updateTask(args.taskId, { sendSubmitAt: new Date().toISOString() });
      const started = await startPrompt(ws, args.instruction, guard.rec.conversationId);
      if (!started.ok) {
        await clearSendSubmitIfUnsent(args.taskId, started);
        if (started.error === 'login-required') throw new Error('登录已失效：请告知用户本人在 Chrome 中重新登录 chatglm.cn 后再调用。');
        if (started.error === 'send-lost') throw new Error('send-lost：5 秒内没有出现用户消息，已自动重发一次仍失败；请检查页面后重发');
        throw new Error('发送失败：' + (started.error || '未知原因'));
      }
      const startedCid = assertStartedCid(agentId, guard.rec.conversationId, started.url);
      if (startedCid) syncChecked(agentId, { conversationId: startedCid }, guard.rec.conversationId);
      const allowCidAdopt = !guard.pageCid && !guard.rec.conversationId;
      const sendBinding = makeSendBinding(page, args.instruction, started);
      try { await updateTask(args.taskId, { phase: 'sent', conversationId: startedCid || guard.rec.conversationId || '', targetId: page.id, sendBinding, progress: { stage: 'waiting-answer', updatedAt: new Date().toISOString() } }); } catch { /* ignore */ }
      const waitTimeout = Math.max(30, Number(args.timeoutSec) || 600);
      const reply = await waitForReplyWithRecovery({
        agentId, page, started, expectedCid: guard.rec.conversationId || startedCid || '',
        timeoutSec: waitTimeout, deadline: Date.now() + waitTimeout * 1000, setPage,
        taskId: args.taskId, promptText: args.instruction, allowCidAdopt, sendBinding,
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
    await ensureModelReadyForSend(ws, args.taskId);
    await markTaskSending(args.taskId, await ensureNotGenerating(ws, agentId));
    const fileWaitTimeout = Math.max(60, Number(args.timeoutSec) || 900);
    let fileRecoveryDeadline = 0;
    const allowCidAdoptUpload = !guard.pageCid && !guard.rec.conversationId;
    let uploadSendBinding = null;
    let uploadEventSeq = 0;
    await maybeActivateTaskPage(args.taskId, page.id);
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
        onBeforeSubmit: async () => { await updateTask(args.taskId, { sendSubmitAt: new Date().toISOString() }); },
        uploadTimeoutSec: clampUploadTimeoutSec(readConfig().uploadTimeoutSec, 600),
        onEvent: (ev) => {
          uploadEventSeq++;
          if (!['upload-start', 'upload-complete', 'upload-failed', 'upload-page-retry', 'upload-progress', 'upload-deadline-warning'].includes(ev.type) && uploadEventSeq % 6 !== 1) return;
          const curT = getTask(args.taskId) || {};
          const up = { ...(curT.upload && typeof curT.upload === 'object' ? curT.upload : {}) };
          if (ev.type === 'upload-start') { up.total = Number(ev.count) || 0; up.done = 0; up.failed = 0; up.retrying = 0; up.attempt = 0; up.deadlineSec = Number(ev.deadlineSec) || 0; }
          if (ev.type === 'upload-complete') { up.done = Number(ev.count) || up.total || 0; }
          if (ev.type === 'upload-failed') { up.failed = (Number(up.failed) || 0) + 1; up.elapsedMs = Number(ev.elapsedMs) || up.elapsedMs || 0; }
          if (ev.type === 'upload-file') { up.attempt = Math.max(Number(up.attempt) || 0, Number(ev.attempt) || 0); }
          if (ev.elapsedMs != null) up.elapsedMs = Number(ev.elapsedMs) || 0;
          if (ev.deadlineSec != null) up.deadlineSec = Number(ev.deadlineSec) || 0;
          up.lastEvent = ev.type;
          up.updatedAt = new Date().toISOString();
          updateTask(args.taskId, { upload: up, progress: { stage: 'uploading', updatedAt: new Date().toISOString() } }).catch(() => {});
        },
        onStarted: async (started) => {
          const cid = assertStartedCid(agentId, guard.rec.conversationId, started.url);
          if (cid) syncChecked(agentId, { conversationId: cid }, guard.rec.conversationId);
          uploadSendBinding = makeSendBinding(page, args.instruction, started);
          try { await updateTask(args.taskId, { phase: 'sent', conversationId: cid || guard.rec.conversationId || '', targetId: page.id, sendBinding: uploadSendBinding, progress: { stage: 'waiting-answer', updatedAt: new Date().toISOString() } }); } catch { /* ignore */ }
          fileRecoveryDeadline = Date.now() + fileWaitTimeout * 1000;
        },
        waitReply: async (wsUrl, started, timeoutSec, expectedCid) => waitForReplyWithRecovery({
          agentId, page, started, expectedCid: expectedCid || guard.rec.conversationId || conversationIdFromUrl(started.url || '') || '',
          timeoutSec, deadline: fileRecoveryDeadline || (Date.now() + Number(timeoutSec) * 1000), setPage,
          taskId: args.taskId, promptText: args.instruction,
          allowCidAdopt: allowCidAdoptUpload, sendBinding: uploadSendBinding,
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

// 0.11.6：会话丢失自动重建续跑（rebind-and-resume，同 taskId、同 chainId；rebind 不递增 attempt）
const REBIND_BREAKER = { fails: [], openUntil: 0 };
function rebindBreakerState(now = Date.now()) {
  if (REBIND_BREAKER.openUntil && now >= REBIND_BREAKER.openUntil) { REBIND_BREAKER.openUntil = 0; REBIND_BREAKER.fails = []; }
  const open = REBIND_BREAKER.openUntil > now;
  return { open, remainingMs: open ? REBIND_BREAKER.openUntil - now : 0 };
}
export function rebindBreakerSnapshot(now = Date.now()) { const s = rebindBreakerState(now); return { open: s.open, remainingMs: s.remainingMs, fails: REBIND_BREAKER.fails.slice(-5) }; }
export function resetRebindBreaker() { REBIND_BREAKER.fails = []; REBIND_BREAKER.openUntil = 0; }
// 0.11.6 T-10b：停止/取消来源矩阵（纯函数）
export function decideStopSource({ hasStopMarker = false, hasAgentCancel = false, hasSelfAction = false, retryCount = 0, retryMax = 1 } = {}) {
  if (hasAgentCancel) return { action: 'canceled', cancelSource: 'agent', cancelEvidence: 'confirmed' };
  if (hasSelfAction) return { action: 'recover', cancelSource: '', cancelEvidence: '', note: '插件自身动作（selfActionLog）→重开继续不挂起' };
  if (hasStopMarker) return { action: 'suspend', suspendReason: 'user-cancel', cancelSource: 'user', cancelEvidence: 'confirmed' };
  if (Number(retryCount || 0) >= Number(retryMax || 1)) return { action: 'suspend', suspendReason: 'unknown-cancel', cancelSource: 'unknown', cancelEvidence: 'inferred' };
  return { action: 'retry', cancelSource: 'unknown', cancelEvidence: 'inferred' };
}
// 0.11.6 T-10b：chainId 幂等收口——同 chainId 已有 done 任务（非自身）时返回该 winner
export function chainCompletionWinner(tasks, task) {
  const chain = String((task && (task.chainId || task.taskId)) || '');
  const self = String((task && task.taskId) || '');
  if (!chain) return null;
  const done = Object.values(tasks || {}).filter((t) => t && String(t.taskId || '') !== self && String(t.chainId || t.taskId || '') === chain && normalizeTaskStatus(t.status) === 'done' && String(t.result || '').trim());
  if (!done.length) return null;
  done.sort((a, b) => String(a.finishedAt || '').localeCompare(String(b.finishedAt || '')));
  return done[0];
}
// T-10b：停止来源判定（结合 selfActionLog 5min）——worker/collector 停止分支统一调用
export function resolveStopDecision(task = {}, { now = Date.now(), hasStopMarker = true } = {}) {
  const tgt = String((task && task.targetId) || '');
  const selfHit = tgt ? hasRecentSelfAction({ tabId: tgt, now }) : false;
  return { ...decideStopSource({ hasStopMarker, hasSelfAction: selfHit, retryCount: Number((task && task.retryAttempts) || 0), retryMax: 2 }), selfHit };
}
// B-01：完成带 chainId 幂等守卫——同 chainId 已有 done winner 时拒绝本次完成并记审计 duplicate_completion
export async function completeTaskWithChainGuard(taskId, patch = {}) {
  const t = getTask(taskId) || { taskId };
  const winner = chainCompletionWinner(readTasks().tasks, t);
  if (winner && String(winner.taskId) !== String(taskId)) {
    auditLog({ action: 'duplicate_completion', taskId, winnerTaskId: winner.taskId, chainId: String(t.chainId || t.taskId || '') });
    await updateTask(taskId, { status: 'canceled', phase: 'canceled', mergedInto: String(winner.taskId), reason: 'duplicate_completion', nextAction: '同 chainId 已有完成结果（幂等收口，丢弃本次结果）' }).catch(() => null);
    return { task: getTask(taskId) || t, needsDone: false, duplicateCompletion: true, winnerTaskId: winner.taskId };
  }
  const out = await completeTask(taskId, patch);
  if (out && out.task && normalizeTaskStatus(out.task.status) === 'done') { try { await releasePagesAfterTaskEvent(out.task.agentId, 'done'); } catch { /* ignore */ } }
  return out;
}
// 0.11.6 T-10b：rebind 单写者锁 + 熔断半开回队
const REBIND_LOCKS = new Map();
let rebindTestHooks = null;
export function configureRebindTest(hooks) { rebindTestHooks = hooks && typeof hooks === 'object' ? hooks : null; }
// 0.11.6：挂起自动关联候选判定（同 agent+kind+requestHash；仅 reuse 且非 force 才自动恢复）
export function pickSuspendedForRequest(tasks, { agentId = '', kind = '', requestHash = '', dupPolicyRaw = 'reuse', forceNew = false } = {}) {
  if (forceNew || dupPolicyRaw !== 'reuse' || !requestHash) return null;
  const sus = Object.values(tasks || {})
    .filter((t) => t && !t.mergedInto && normalizeTaskStatus(t.status) === 'suspended' && t.requestHash === requestHash && String(t.agentId || '') === String(agentId || '') && String(t.kind || '') === String(kind || ''))
    .sort((a, b) => String(b.suspendedAt || '').localeCompare(String(a.suspendedAt || '')));
  return sus[0] || null;
}
let taskLaunchTestHook = null;
export function configureTaskLaunchTest(fn) { taskLaunchTestHook = typeof fn === 'function' ? fn : null; }
function launchTaskRecorded(t) { return (taskLaunchTestHook || launchRecordedTask)(t); }
export async function rebindTaskAfterConversationLost(task, { where = 'unknown', oldCid = '', now = Date.now() } = {}) {
  const H = rebindTestHooks || {};
  const tid = String((task && task.taskId) || '');
  const cur = getTask(tid) || task || {};
  if (!tid) return { ok: false, skipped: 'no-task' };
  if (TERMINAL_STATES.includes(normalizeTaskStatus(cur.status))) return { ok: false, skipped: 'terminal' };
  if (Number(REBIND_LOCKS.get(tid) || 0) > now) return { ok: false, skipped: 'rebind-locked' };
  REBIND_LOCKS.set(tid, now + 30000);
  const aid = String(cur.agentId || '');
  const cid = String(oldCid || cur.cid || cur.conversationId || '');
  const rec = listAgentRecords()[aid] || {};
  const rebindMax = Math.max(1, Number(readConfig().rebindMax) || 2);
  const rc = Number(cur.rebindCount || 0);
  if (rc >= rebindMax) {
    await suspendTaskEv(tid, { reason: 'rebind-exhausted', now, nextAction: '原会话已删除，自动重建会话已达上限（' + rebindMax + ' 次）；任务已挂起，再次发起同任务或 glm_wait(resume:true) 可恢复，或重新提交任务' }).catch(() => {});
    auditLog({ action: 'conversation-rebind-exhausted', taskId: tid, agentId: aid, oldCid: cid.slice(0, 16), rebindCount: rc, where });
    return { ok: false, suspended: true, reason: 'rebind-exhausted' };
  }
  const bs = rebindBreakerState(now);
  if (bs.open) {
    await markTaskBlocked(tid, 'blocked_rebuild_breaker', { reason: 'rebuild_breaker_open', errorCode: 'rebuild_breaker_open', nextAction: '重建会话熔断中（剩余约 ' + Math.ceil(bs.remainingMs / 1000) + ' 秒）；仅影响需要重建的任务，新任务不受影响' }).catch(() => {});
    auditLog({ action: 'conversation-rebind-breaker-open', taskId: tid, agentId: aid, remainingMs: bs.remainingMs, where });
    return { ok: false, blocked: true, reason: 'rebuild_breaker_open' };
  }
  let txn = null;
  let page = null;
  try {
    // T-10b：先收割后重建 + 软恢复（旧会话可重开且有完整答案→直接 done 写缓存；可重开无完整答案→软恢复留在原会话继续）
    let hv = null;
    try { hv = await (H.harvest || defaultHarvestOldSession)(aid, cid, cur); } catch { hv = null; }
    if (hv && hv.ok && hv.mode === 'harvest') {
      if (hv.pageId) { try { await (H.closeTab || closeManagedTabSafely)(hv.pageId, 'harvest-close'); } catch { /* ignore */ } }
      const winnerH = chainCompletionWinner(readTasks().tasks, cur);
      if (winnerH && String(winnerH.taskId) !== tid) {
        auditLog({ action: 'duplicate_completion', taskId: tid, winnerTaskId: winnerH.taskId, chainId: String(cur.chainId || tid), where: 'harvest' });
        await updateTask(tid, { status: 'canceled', phase: 'canceled', mergedInto: String(winnerH.taskId), reason: 'duplicate_completion', nextAction: '同 chainId 已有完成结果（幂等收口，丢弃本次收割）' }).catch(() => null);
        return { ok: false, duplicateCompletion: true, winnerTaskId: winnerH.taskId };
      }
      const ct = await completeTaskWithChainGuard(tid, { result: String(hv.answer || '') }).catch(() => null);
      auditLog({ action: 'conversation-harvested', taskId: tid, agentId: aid, oldCid: cid.slice(0, 16), where });
      if (ct && ct.task) return { ok: true, harvested: true, taskId: tid };
      return { ok: false, harvested: false, reason: 'harvest-complete-failed' };
    }
    if (hv && hv.ok && hv.mode === 'soft') {
      if (hv.pageId && rec.targetId && hv.pageId !== rec.targetId) { try { await (H.closeTab || closeManagedTabSafely)(rec.targetId, 'soft-recover'); } catch { /* ignore */ } }
      let softUpd = null;
      try { softUpd = await updateTask(tid, { status: 'running', phase: 'recover-wait', reason: 'soft-recover', cid, conversationId: cid, lastRecoveryAction: 'soft-recover', nextAction: '原会话仍可打开（软恢复）：已在原会话继续' }, { recovery: true }); } catch { /* ignore */ }
      if (softUpd) {
        try { startRecoverCollector(getTask(tid) || cur, { force: true }); } catch { /* ignore */ }
        auditLog({ action: 'conversation-soft-recovered', taskId: tid, agentId: aid, cid: cid.slice(0, 16), where });
        return { ok: true, soft: true, taskId: tid, pageId: hv.pageId };
      }
    }
    if (rec.targetId) { try { await (H.closeTab || closeManagedTabSafely)(rec.targetId, 'rebind'); } catch { /* ignore */ } }
    txn = (H.beginAllocation || beginAgentSessionAllocation)(aid, { reason: 'rebind', version: String(cur.version || ''), batch: String(cur.batch || '') });
    if (txn.wait) throw new Error('session-wait-timeout');
    page = await (H.createPage || createManagedChatPage)({ agentId: aid, purpose: 'rebind', allowOverBudget: true });
    const probe = await (H.waitProbe || waitPageProbe)(page.webSocketDebuggerUrl, { timeoutSec: 15 });
    if (probe.loginRequired) throw new Error('login-required');
    if (!probe.ok) throw new Error('session-not-ready');
    const committed = (H.commitAllocation || commitAgentSessionAllocation)(aid, txn.txnId, page);
    const newCid = String((committed && committed.conversationId) || '');
    const cur2 = getTask(tid) || cur;
    if (normalizeTaskStatus(cur2.status) === 'suspended') { try { await resumeTask(tid, { source: 'rebind', now }); } catch { /* ignore */ } }
    const hist = Array.isArray(cur2.rebindHistory) ? cur2.rebindHistory.slice(-9) : [];
    hist.push({ at: new Date(now).toISOString(), oldCid: cid, oldTargetId: String(rec.targetId || ''), newCid, newTargetId: String(page.id || ''), reason: 'conversation-deleted', where });
    const upd = await updateTask(tid, {
      status: 'queued', phase: 'rebind-requeue', reason: 'requeue',
      rebindCount: rc + 1, rebindHistory: hist,
      cid: newCid || cur2.cid || '', conversationId: newCid || cur2.conversationId || '',
      userMsgBaseline: 0, assistantMsgBaseline: 0, latestBaseline: { userMsgBaseline: 0, assistantMsgBaseline: 0 },
      sendSubmitAt: '', sendBinding: null, upload: null, monitor: null, recoverWaitSince: '', lease: null,
      rebindExempt: true, rebindProbe: false,
      progress: { ...(cur2.progress && typeof cur2.progress === 'object' ? cur2.progress : {}), stage: 'rebind-requeued', updatedAt: new Date(now).toISOString() },
      errorCode: '', error: '', nextAction: '原会话已删除；已自动新建会话并改绑继续（同一任务）',
      availableAt: new Date(now).toISOString(),
    }, { recovery: true }).catch(() => null);
    if (!upd) throw new Error('task-update-failed');
    REBIND_BREAKER.fails = REBIND_BREAKER.fails.filter((x) => now - x < 600000);
    // 熔断半开试探成功 / 熔断结束：放行其余 blocked_rebuild_breaker 任务
    if (REBIND_BREAKER.probeTaskId === tid || REBIND_BREAKER.openUntil > 0) {
      REBIND_BREAKER.openUntil = 0; REBIND_BREAKER.fails = []; REBIND_BREAKER.probeTaskId = '';
      const blockedList = Object.values(readTasks().tasks || {})
        .filter((t) => t && normalizeTaskStatus(t.status) === 'blocked' && String(t.phase || '') === 'blocked_rebuild_breaker')
        .sort((a, b) => String(a.createdAt || '').localeCompare(String(b.createdAt || '')));
      for (const bt of blockedList) {
        await updateTask(bt.taskId, { status: 'queued', phase: 'rebind-requeue', reason: 'requeue', resumePhase: '', rebindExempt: true, rebindProbe: false, nextAction: '重建会话熔断已解除：回到队列继续重建' }, { recovery: true }).catch(() => null);
      }
    }
    auditLog({ action: 'conversation-rebound', taskId: tid, agentId: aid, oldCid: cid.slice(0, 16), newCid: newCid.slice(0, 16), newTargetId: page.id, rebindCount: rc + 1, where });
    try { (H.launch || launchRecordedTask)(getTask(tid)); } catch { /* ignore */ }
    return { ok: true, rebound: true, taskId: tid, newCid, newTargetId: page.id, rebindCount: rc + 1 };
  } catch (e) {
    try { if (txn && txn.txnId) (H.abortAllocation || abortAgentSessionAllocation)(aid, txn.txnId); } catch { /* ignore */ }
    if (page && page.id) { try { await (H.closeTab || closeManagedTabSafely)(page.id, 'rebind-rollback'); } catch { /* ignore */ } }
    const errMsg = String((e && e.message) || e).slice(0, 200);
    const curAfter = getTask(tid) || cur;
    if (curAfter.rebindProbe === true) {
      // 半开试探失败 → 重新熔断 30min，其余 blocked 任务保持阻塞
      REBIND_BREAKER.openUntil = now + 1800000; REBIND_BREAKER.probeTaskId = ''; REBIND_BREAKER.fails = [];
      try { await updateTask(tid, { rebindProbe: false }).catch(() => null); } catch { /* ignore */ }
    } else {
      REBIND_BREAKER.fails.push(now);
      if (REBIND_BREAKER.fails.length >= 3) { REBIND_BREAKER.openUntil = now + 1800000; REBIND_BREAKER.fails = []; }
    }
    await suspendTaskEv(tid, { reason: 'session-create-failed', now, nextAction: '原会话已删除；自动新建会话失败（' + errMsg.slice(0, 100) + '）；任务已挂起，再次发起同任务或 glm_wait(resume:true) 可恢复' }).catch(() => {});
    auditLog({ action: 'conversation-rebind-failed', taskId: tid, agentId: aid, error: errMsg, where });
    return { ok: false, suspended: true, reason: 'session-create-failed', error: errMsg };
  } finally {
    REBIND_LOCKS.delete(tid);
  }
}
// T-10b：熔断窗口到期 → 半开回队（被阻塞任务自动回 queued，最先入队 1 个作为试探，其余保持 blocked 直到试探成功）
export async function rebindBreakerSweep({ now = Date.now() } = {}) {
  if (!REBIND_BREAKER.openUntil) return { ok: true, released: 0, probe: '' };
  if (now < REBIND_BREAKER.openUntil) return { ok: true, released: 0, probe: '', open: true, remainingMs: REBIND_BREAKER.openUntil - now };
  const blocked = Object.values(readTasks().tasks || {})
    .filter((t) => t && normalizeTaskStatus(t.status) === 'blocked' && String(t.phase || '') === 'blocked_rebuild_breaker')
    .sort((a, b) => String(a.createdAt || '').localeCompare(String(b.createdAt || '')));
  if (!blocked.length) { REBIND_BREAKER.openUntil = 0; REBIND_BREAKER.fails = []; return { ok: true, released: 0, probe: '' }; }
  const probe = blocked[0];
  REBIND_BREAKER.openUntil = 0; REBIND_BREAKER.probeTaskId = String(probe.taskId);
  await updateTask(probe.taskId, { status: 'queued', phase: 'rebind-requeue', reason: 'requeue', resumePhase: '', rebindExempt: true, rebindProbe: true, nextAction: '重建会话熔断到期：作为半开试探回到队列重建；成功则放行其余，失败则重新熔断' }, { recovery: true }).catch(() => null);
  auditLog({ action: 'conversation-rebind-breaker-half-open', probeTaskId: probe.taskId, remainingBlocked: blocked.length - 1 });
  return { ok: true, released: 0, probe: String(probe.taskId), remaining: blocked.length - 1 };
}
// T-10b：先收割——尝试重开旧会话；有完整答案→harvest；会话可打开无完整答案→soft；否则返回 ok:false（进入重建）
let harvestTestHooks = null;
export function configureHarvestTest(hooks) { harvestTestHooks = hooks && typeof hooks === 'object' ? hooks : null; }
export async function defaultHarvestOldSession(aid, cid, task) {
  const H = harvestTestHooks || {};
  let pg = null;
  try {
    if (!cid) return { ok: false };
    pg = await (H.createPage || createManagedChatPage)({ url: chatGeneralBase() + cid, agentId: aid, purpose: 'harvest', allowOverBudget: true });
    const probe = await (H.waitProbe || waitPageProbe)(pg.webSocketDebuggerUrl, { timeoutSec: 8 }).catch(() => ({ ok: false }));
    if (!probe || !probe.ok) { try { await (H.closeTab || closeManagedTabSafely)(pg.id, 'harvest-not-ready'); } catch { /* ignore */ } return { ok: false }; }
    // 0.11.6：会话已被删时 SPA 仍停留在旧 cid URL 但消息为空——空页不算“会话可打开”，返回 ok:false 走重建（防软恢复死等）
    let counts = { u: 0, a: 0 };
    try { const raw = await (H.evaluate || evaluate)(pg.webSocketDebuggerUrl, "JSON.stringify({ u: document.querySelectorAll('.user-message-item').length, a: document.querySelectorAll('.assistant-message-item').length })", 8); counts = JSON.parse(raw || '{}') || counts; } catch { /* ignore */ }
    if (Number(counts.u || 0) <= 0 && Number(counts.a || 0) <= 0) { try { await (H.closeTab || closeManagedTabSafely)(pg.id, 'harvest-empty-deleted'); } catch { /* ignore */ } return { ok: false }; }
    let st = null;
    try { st = await (H.pageAnswerState || pageAnswerState)(pg.webSocketDebuggerUrl); } catch { st = null; }
    if (!st || !st.ok) { try { await (H.closeTab || closeManagedTabSafely)(pg.id, 'harvest-probe-failed'); } catch { /* ignore */ } return { ok: false }; }
    const ans = String(st.lastAnswer || st.answer || '').trim();
    if (ans && !/^(正在思考|思考中|思考结束|正在生成|正在加载|请稍候)/.test(ans)) return { ok: true, mode: 'harvest', answer: ans, pageId: pg.id, ws: pg.webSocketDebuggerUrl };
    return { ok: true, mode: 'soft', pageId: pg.id, ws: pg.webSocketDebuggerUrl };
  } catch { if (pg && pg.id) { try { await (H.closeTab || closeManagedTabSafely)(pg.id, 'harvest-error'); } catch { /* ignore */ } } return { ok: false }; }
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
      const errEl = last ? last.querySelector('.assistant-message-item__error') : null;
      const errorText = errEl ? String(errEl.innerText || '').trim() : '';
      const btn = document.querySelector('button.send-button');
      return {
        userMsgCount: document.querySelectorAll('.user-message-item').length,
        assistantCount: ans.length,
        lastAnswer: String(extracted.text || errorText || ''),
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
        if (latest && /chatglm\.cn/i.test(latest.url || '') && !conversationIdFromUrl(latest.url)) {
          // 打开记录会话后回落到首页/空白页：原会话已不存在（用户手动删除）→ 变通：停止 recover-wait 死循环
          const gone = new Error('conversation-deleted：原会话已被删除或不存在（打开后回落到首页/空白页）');
          gone.code = 'conversation-deleted';
          throw gone;
        }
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
      if (e && e.code === 'conversation-deleted') {
        // 0.11.6：原会话已被删 → 自动新建会话并改绑继续（同一 taskId；失败/超限转 suspended，不 failed）
        auditLog({ action: 'conversation-deleted-detected', taskId: task.taskId, agentId: aid, cid });
        try { await rebindTaskAfterConversationLost(getTask(task.taskId) || task, { where: 'recoverTaskPage', oldCid: cid }); } catch { /* ignore */ }
      }
      return null;
    } finally {
      RECOVERING_CIDS.delete(cid);
    }
  })();
  RECOVERING_CIDS.set(cid, p);
  return p;
}

// 0.11.1：标题修复闭环——改名失败后仅对仍属于同一 cid 的插件会话定时重试同一目标标题。
// 不覆盖用户/外部改过的标题；会话移走或目标页不存在达到上限即放弃并留痕，绝不误改新会话。
export async function processPendingTitleRepairs(opts = {}) {
  const now = Number.isFinite(Number(opts.now)) ? Number(opts.now) : Date.now();
  const findPage = typeof opts.findPage === 'function' ? opts.findPage : registeredPageForCid;
  const readTitle = typeof opts.readTitle === 'function' ? opts.readTitle : readSelectedTitleChecked;
  const rename = typeof opts.rename === 'function' ? opts.rename : ((w, t, c) => renameWithRefreshVerify(w, t, c, { beforeTitle: '', allowConfirmRetry: true }));
  const sync = typeof opts.sync === 'function' ? opts.sync : syncChecked;
  const audit = typeof opts.audit === 'function' ? opts.audit : auditLog;
  const stats = { checked: 0, repaired: 0, dropped: 0, failed: 0, deferred: 0 };
  const recs = listAgentRecords();
  const tasks = readTasks().tasks || {};
  const activeAgents = new Set(Object.values(tasks).filter((t) => t && ['running', 'queued'].includes(normalizeTaskStatus(t.status))).map((t) => String(t.agentId || '')));
  const syncRepair = async (agentId, patch, expectedCid) => {
    try { await sync(agentId, patch, expectedCid ? { expectedCid } : undefined); } catch { /* ignore */ }
  };
  for (const [agentId, rec] of Object.entries(recs)) {
    const rp = rec && rec.titleRepair && typeof rec.titleRepair === 'object' ? rec.titleRepair : null;
    if (!rp || !rp.cid || !rp.title) continue;
    stats.checked++;
    const nextAt = Date.parse(rp.nextAt || '') || 0;
    if (nextAt > now) { stats.deferred++; continue; }
    const activeBinding = (rec.bindings || []).find((b) => b && String(b.cid || '') === String(rec.conversationId || ''));
    const targetCreatedBy = (activeBinding && activeBinding.createdBy) || rec.createdBy || 'external';
    if (targetCreatedBy !== 'mcp' || String(rec.conversationId || '') !== String(rp.cid)) {
      await syncRepair(agentId, { titleRepair: null });
      disarmTitleRepairTab(rp.pageId);
      stats.dropped++;
      audit({ agentId, action: 'title-repair-dropped', reason: targetCreatedBy !== 'mcp' ? 'not-mcp' : 'session-moved', cid: rp.cid, title: rp.title, expectedCid: rp.cid, currentCid: String(rec.conversationId || '') });
      continue;
    }
    if (activeAgents.has(agentId)) { stats.deferred++; continue; }
    if (PENDING_RENAMES.has(agentId)) { stats.deferred++; continue; }
    let finishRepair = () => {};
    const repairGate = new Promise((resolve) => { finishRepair = resolve; });
    PENDING_RENAMES.set(agentId, { promise: repairGate, pageId: rp.pageId || '', cid: rp.cid });
    try {
    let page = null;
    try { page = await findPage(rp.cid); } catch { page = null; }
    const pageWs = String((page && ((page.target && page.target.webSocketDebuggerUrl) || page.webSocketDebuggerUrl)) || '');
    const pageId = String((page && ((page.target && page.target.id) || page.id)) || '');
    if (!pageWs) {
      const attempts = Number(rp.attempts || 0) + 1;
      const maxAttempts = Math.max(1, Number(rp.maxAttempts) || 3);
      if (attempts >= maxAttempts) {
        await syncRepair(agentId, { titleRepair: null }, rp.cid);
        disarmTitleRepairTab(rp.pageId);
        stats.failed++;
        audit({ agentId, action: 'title-repair-abandoned', cid: rp.cid, title: rp.title, attempts, error: 'page-missing' });
      } else {
        const delay = Math.min(60000, Math.max(5000, 5000 * attempts));
        await syncRepair(agentId, { titleRepair: { ...rp, attempts, nextAt: new Date(now + delay).toISOString(), lastError: 'page-missing' } }, rp.cid);
        stats.failed++;
        audit({ agentId, action: 'title-repair-failed', cid: rp.cid, title: rp.title, attempts, error: 'page-missing' });
      }
      continue;
    }
    try {
      const curTitle = normTitleText(await readTitle(pageWs, rp.cid));
      if (curTitle && curTitle === normTitleText(rp.title)) {
        await syncRepair(agentId, { title: rp.title, renamed: true, titleRepair: null }, rp.cid);
        disarmTitleRepairTab(pageId || rp.pageId);
        stats.repaired++;
        audit({ agentId, action: 'title-repair-ok', mode: 'readback', cid: rp.cid, title: rp.title });
        continue;
      }
      if (rp.fromTitle && curTitle && normTitleText(rp.fromTitle) !== curTitle) {
        await syncRepair(agentId, { title: curTitle, renamed: true, titleRepair: null }, rp.cid);
        disarmTitleRepairTab(pageId || rp.pageId);
        stats.dropped++;
        audit({ agentId, action: 'title-repair-dropped', reason: 'title-changed', cid: rp.cid, title: rp.title, pageTitle: curTitle });
        continue;
      }
      const r = await rename(pageWs, rp.title, rp.cid);
      if (r && (r.deferred === true || r.unverified === true)) {
        if (r.unverified === true) {
          noteUnverified(rp.cid);
          audit({ agentId, action: 'title-repair-unverified', cid: rp.cid, title: rp.title, error: String(r.error || 'unverified'), count: unverifiedCount(rp.cid) });
        } else {
          audit({ agentId, action: 'title-repair-deferred', cid: rp.cid, title: rp.title, reason: String(r.reason || 'deferred') });
        }
        if (isUnverifiedBackoff(rp.cid)) {
          audit({ agentId, action: 'title-repair-backoff', cid: rp.cid, title: rp.title, count: unverifiedCount(rp.cid) });
          stats.deferred++;
          continue;
        }
        await syncRepair(agentId, { titleRepair: { ...rp, nextAt: new Date(now + 15000).toISOString(), lastError: String(r.error || r.reason || 'unverified').slice(0, 200) } }, rp.cid);
        stats.deferred++;
        continue;
      }
      if (!r || !r.ok) throw new Error(String((r && r.error) || 'rename-failed'));
      await syncRepair(agentId, { title: r.title || rp.title, renamed: true, titleRepair: null }, rp.cid);
      disarmTitleRepairTab(pageId || rp.pageId);
      stats.repaired++;
      audit({ agentId, action: 'title-repair-ok', mode: 'renamed', cid: rp.cid, title: r.title || rp.title });
    } catch (e) {
      const attempts = Number(rp.attempts || 0) + 1;
      const maxAttempts = Math.max(1, Number(rp.maxAttempts) || 3);
      const err = String((e && e.message) || e).slice(0, 200);
      if (attempts >= maxAttempts) {
        await syncRepair(agentId, { titleRepair: null }, rp.cid);
        disarmTitleRepairTab(pageId || rp.pageId);
        stats.failed++;
        audit({ agentId, action: 'title-repair-abandoned', cid: rp.cid, title: rp.title, attempts, error: err });
      } else {
        const delay = Math.min(60000, Math.max(5000, 5000 * attempts));
        armTitleRepairTab(pageId || rp.pageId, 150000);
        await syncRepair(agentId, { titleRepair: { ...rp, pageId: pageId || rp.pageId || '', attempts, nextAt: new Date(now + delay).toISOString(), lastError: err } }, rp.cid);
        stats.failed++;
        audit({ agentId, action: 'title-repair-failed', cid: rp.cid, title: rp.title, attempts, error: err });
      }
    }
    } finally {
      try { finishRepair(); } catch { /* ignore */ }
      const curGate = PENDING_RENAMES.get(agentId);
      if (curGate && curGate.promise === repairGate) PENDING_RENAMES.delete(agentId);
    }
  }
  return stats;
}

// 30s 主动巡检：浏览器会话（running 页是否存活/已回复）+ 缓存交付状态 + 任务清单。
// 仅对“无本地 worker”或“心跳陈旧（>30s）”的任务接管恢复/抓取；本地活跃 worker 正常等待时不抢跑。
export async function patrolTasksAndSessions({ now = Date.now() } = {}) {
  try { const cl = cleanupExpiredResults(now); if (cl && cl.removed) auditLog({ action: 'cache-cleanup', removed: cl.removed }); } catch { /* ignore */ }
  try { } catch { /* ignore */ }
  try { await rebindBreakerSweep({ now }); } catch { /* ignore */ }
  try { const bs = await import('./blank-tab-sweep.mjs'); await bs.sweepBlankTabs({ now, graceSec: Number(readConfig().blankGraceSec) || 15, reason: 'patrol', dryRun: readConfig().blankSweepDryRun === true }); } catch { /* ignore */ }
  const tasks = readTasks().tasks || {};
  const cacheTtlSec = Math.max(60, Number(readConfig().taskResultCacheSec) || 86400);
  const stats = {
    at: new Date(now).toISOString(), active: 0, queued: 0, sessionsChecked: 0, sessionsAlive: 0,
    sessionsMissing: 0, sessionsUnknown: 0, sessionsRecovered: 0, pageRecoverFailed: 0,
    replyReady: 0, grabbed: 0, cacheBackfilled: 0, cacheSynced: 0,
    titleRepairChecked: 0, titleRepairRepaired: 0, titleRepairDropped: 0, titleRepairFailed: 0,
  };
  try {
    const pv = await processPendingVerifications({ now });
    stats.pendingVerification = pv;
  } catch { /* ignore */ }
  try {
    const tr = await processPendingTitleRepairs({ now });
    stats.titleRepairChecked = tr.checked;
    stats.titleRepairRepaired = tr.repaired;
    stats.titleRepairDropped = tr.dropped;
    stats.titleRepairFailed = tr.failed;
  } catch { /* ignore */ }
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
      const lbGrab = taskBaselineOf(t);
      const strictLand = Number(state.userMsgCount) === lbGrab.users + 1 && Number(state.assistantCount) > lbGrab.answers;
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

// 已发送任务的恢复/不确定分流（统一出口，避免 retrying 过渡窗口被调度器抢跑重发）。
async function markRecoverWaitAtomic(taskId, { reason = '', errorCode = '', recoveryAction = 'recover-wait', diagId = '', eligibleAt = '' } = {}) {
  const cur = getTask(taskId);
  if (!cur || isTerminalTask(cur)) return null;
  const patch = {
    status: 'running', phase: 'recover-wait',
    reason: String(reason || errorCode || 'recover-wait'),
    errorCode: String(errorCode || 'page-recovery-required'),
    eligibleAt: eligibleAt || new Date().toISOString(),
    lastRecoveryAction: String(recoveryAction || 'recover-wait'),
    retryAttempts: Number(cur.retryAttempts || 0) + 1,
    recoverWaitSince: String(cur.phase || '') === 'recover-wait' && cur.recoverWaitSince ? String(cur.recoverWaitSince) : new Date().toISOString(),
  };
  if (diagId) patch.diagnostics = { ...(cur.diagnostics || {}), lastDiagId: diagId };
  return await updateTask(taskId, patch, { recovery: true }).catch(() => null);
}

async function markResumeUncertainAtomic(taskId, { reason = 'resume-uncertain', diagId = '' } = {}) {
  return await markTaskBlocked(taskId, 'blocked_runtime', {
    reason, errorCode: 'resume-uncertain', diagId, recoveryAction: 'blocked-probe', resumeUncertain: true,
    nextAction: '无法确认本次请求是否已发送（系统不自动重发）；① 调用 glm_cancel 取消后重新下单；② 传 duplicatePolicy:"new"（或 glm_decide_duplicate duplicateDecision:"new"）强制新建',
  }).catch(() => null);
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
        // 排队超时只告警不判死（0.10.1）：保持 queued，等待调度器/恢复 worker。
        stats.queuedStuck++;
        await updateTask(t.taskId, { reason: 'queue-timeout' }).catch(() => {});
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
      if (ticks > 2) {
        const d = await writeTaskDiagnostic(t, 'page-lost', { errorCode: 'page-recovery-required', decision: 'recover', recoveryAction: 'recover-wait', detail: 'pageMissingTicks=' + ticks }).catch(() => '');
        // 0.10.2 P1-1：统一用 hasSentEvidence（正向发送证据）三路分流，sending/uploading/page-wait 无标记=未发送可重排。
        const evLost = hasSentEvidence(t);
        if (taskCid(t)) {
          await markRecoverWaitAtomic(t.taskId, { reason: 'page-lost', errorCode: 'page-recovery-required', recoveryAction: 'recover-wait', diagId: d });
          try { startRecoverCollector(getTask(t.taskId) || t, { force: true }); } catch { /* ignore */ }
        } else if (evLost.state === 'unsent') {
          await markTaskRetry(t.taskId, { reason: 'page-lost', errorCode: 'page-recovery-required', recoveryAction: 'requeue', diagId: d }).catch(() => {});
        } else {
          await markResumeUncertainAtomic(t.taskId, { reason: 'page-lost-uncertain', diagId: d });
        }
      }
    }
    function answerReadyForTask(t, state) {
      if (!state || !state.ok) return false;
      if (state.generating || state.stopped) return false;
      if (String(t.phase || '') === 'sending') return false;
      const ans = String(state.lastAnswer || '').trim();
      if (!ans || isPlaceholderAnswer(ans)) return false;
      const lb = taskBaselineOf(t);
      const strictLand = Number(state.userMsgCount) === lb.users + 1
        && Number(state.assistantCount) > lb.answers;
      return strictLand;
    }

    if (st === 'running') {
      stats.active++;
      // 0.11.2：retrying 是等待 eligibleAt 的退避态，交还调度器按退避重试；不得按 running-hung 每 5s 重置 eligibleAt。
      if (String(t.phase || '') === 'retrying') continue;
      // 0.10.1：taskMaxTtlSec 不再自动判死（仅 hardTimeoutSec>0 由调度器触发 timeout 终态）。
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
        if (now - since > maxUnknown) {
          const d = await writeTaskDiagnostic(t, 'monitor-timeout', { errorCode: 'page-recovery-required', decision: 'recover', recoveryAction: 'recover-wait', detail: 'unknownSec=' + Math.round((now - since) / 1000) }).catch(() => '');
          // 与 handleRecoverMissing 同一三分流：有 cid→recover-wait 收集；未发送→retry 重排；其余（已发送无 cid/不确定）→resume-uncertain，禁止误重发。
          const evM = hasSentEvidence(t);
          if (taskCid(t)) {
            await markRecoverWaitAtomic(t.taskId, { reason: 'monitor-timeout', errorCode: 'page-recovery-required', recoveryAction: 'recover-wait', diagId: d });
            try { startRecoverCollector(getTask(t.taskId) || t, { force: true }); } catch { /* ignore */ }
          } else if (evM.state === 'unsent') {
            await markTaskRetry(t.taskId, { reason: 'monitor-timeout', errorCode: 'page-recovery-required', recoveryAction: 'requeue', diagId: d }).catch(() => {});
          } else {
            await markResumeUncertainAtomic(t.taskId, { reason: 'monitor-timeout-uncertain', diagId: d }).catch(() => {});
          }
        }
        continue;
      }
      if (state.generating) {
        await updateTask(t.taskId, { monitor: { ...(t.monitor || {}), unknownSince: null, answerState: 'generating', lastCheckAt: new Date().toISOString() } }).catch(() => {});
        await touchTask(t.taskId);
        continue;
      }
      if (state.stopped) {
        if (/服务器被挤爆|请稍后重试|服务器繁忙|服务繁忙|当前使用人数过多|系统繁忙|overloaded|too many requests/i.test(String(state.lastAnswer || state.text || ''))) {
          const busyNote = await noteModelBusyFailure(t.taskId);
          if (busyNote && busyNote.action === 'pause') {
            await markTaskBlocked(t.taskId, 'blocked_model', { reason: 'model-paused', errorCode: 'model-paused', error: '模型三档均忙/报错（服务器被挤爆/请稍后重试）', nextAction: '模型三档均忙/报错（GLM-5.4 深度→GLM-5.3 极致→GLM-5.3-Flash 极致）；任务已暂停 5 分钟并通知委托方：请等待恢复或调用 glm_cancel 取消' }).catch(() => {});
          } else {
            await markTaskRetry(t.taskId, { reason: 'model-busy', errorCode: 'model-busy', error: '模型繁忙（服务器被挤爆/请稍后重试）：自动降级后重发', recoveryAction: 'model-degrade', resendLost: true }).catch(() => {});
          }
          continue;
        }
        const d = await writeTaskDiagnostic(t, 'answer-stopped-detected', { errorCode: 'answer-stopped-real', decision: 'recover', recoveryAction: 'recover-wait', page: state }).catch(() => '');
        if (taskCid(t)) {
          await markRecoverWaitAtomic(t.taskId, { reason: 'answer-stopped', errorCode: 'answer-stopped-real', recoveryAction: 'regenerate', diagId: d });
          try { startRecoverCollector(getTask(t.taskId) || t, { force: true }); } catch { /* ignore */ }
        } else {
          await markResumeUncertainAtomic(t.taskId, { reason: 'answer-stopped-no-cid', diagId: d });
        }
        continue;
      }
      const ans = String(state.lastAnswer || '').trim();
      const lbCur = taskBaselineOf(t);
      const strictLand = Number(state.userMsgCount) === lbCur.users + 1
        && Number(state.assistantCount) > lbCur.answers;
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
          // 0.10.1：已发送任务不重发、不判死；进入 recover-wait/retrying 由恢复流程继续取回。
          auditLog({ agentId: t.agentId, action: 'answer-aborted', taskId: t.taskId });
          const d = await writeTaskDiagnostic(t, 'answer-aborted', { errorCode: 'answer-stopped-real', decision: 'recover', recoveryAction: 'recover-wait', page: state }).catch(() => '');
          if (taskCid(t)) {
            await markRecoverWaitAtomic(t.taskId, { reason: 'answer-aborted', errorCode: 'answer-stopped-real', recoveryAction: 'regenerate', diagId: d });
            try { startRecoverCollector(getTask(t.taskId) || t, { force: true }); } catch { /* ignore */ }
          } else {
            await markResumeUncertainAtomic(t.taskId, { reason: 'answer-aborted-no-cid', diagId: d });
          }
          continue;
        }
      }
      await touchTask(t.taskId);
      continue;
    }
    if (st === 'done' && String(t.result || '').trim()) {
      const cacheTtl = Math.max(60, Number(readConfig().taskResultCacheSec) || 86400);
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
  const nowMs = Date.now();
  const cur = getTask(taskId);
  if (cur && normalizeTaskStatus(cur.status) === 'running' && cur.phase === 'claimed' && cur.lease && Number(cur.lease.ownerPid) === process.pid) return true;
  const claimed = await claimTask(taskId, { ownerPid: process.pid, ttlMs: readSchedulerConfig().leaseTtlMs, now: nowMs }).catch(() => null);
  if (!claimed) return false;
  await updateTask(taskId, { phase: 'preparing' }).catch(() => {});
  return true;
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
    status: 'queued', phase: 'queued', reason: 'retry', attempt, error: '',
    queuedAt: nowIso,
    resumePhase: '',
    cid: '',
    conversationId: '',
    userMsgBaseline: 0,
    assistantMsgBaseline: 0,
    latestBaseline: { userMsgBaseline: 0, assistantMsgBaseline: 0 },
    monitor: { lastCheckAt: '', pageState: 'missing', answerState: 'none', unknownSince: null, pageMissingTicks: 0, resumeAttempts: 0, lastError: '' },
  }, { recovery: true });
  merged.attempt = attempt;
  return getTask(id);
}

function toolNameForKind(kind) {
  if (kind === 'review') return 'glm_review';
  if (kind === 'self-review') return 'glm_self_review';
  return 'glm_ask';
}

export function buildRunArgsFromTask(task) {
  const kind = String(task.kind || 'ask');
  const name = toolNameForKind(kind);
  const args = {
    agentId: task.agentId,
    version: task.version || undefined,
    batch: task.batch || undefined,
    title: task.title || '',
    done: !!task.doneRequested,
    allowExternal: !!task.allowExternal,
    files: Array.isArray(task.files) ? task.files : [],
    timeoutSec: Number(task.timeoutSec) || (name === 'glm_ask' ? 600 : 900),
    async: false,
    priority: Number(task.priority) || 0,
    hardTimeoutSec: Number(task.hardTimeoutSec) || 0,
    isolate: !!task.isolate,
  };
  if (kind === 'ask') args.prompt = task.prompt || '';
  else args.instruction = task.instruction || '';
  // self-review 直接路径按 taskId 复用同一任务记录，避免重建时缺 taskId 导致 createTask 产生重复记录。
  if (kind === 'self-review') args.taskId = String(task.taskId || '');
  return { name, args };
}

export function classifyTaskFailure(e, task = {}) {
  const msg = String((e && e.message) || e || '');
  const code = String((e && e.code) || '');
  const phase = String(task.phase || '');
  const hasCid = !!(task && (task.cid || task.conversationId));
  const wasSent = hasCid || /sending|sent|generating|waiting_answer|recover/i.test(phase);
  if (code === 'page-user-interference' || /page-user-interference|页面用户干扰|页面出现额外用户消息|非本任务额外消息/.test(msg)) {
    return { action: 'blocked', phase: 'blocked_page-interference', errorCode: 'page-user-interference', recoveryAction: 'blocked-probe', nextAction: '检查该会话页面：请撤销页面中的额外用户消息，或调用 glm_cancel 取消后重新提交' };
  }
  if (code === 'login-required' || /未登录 chatglm\.cn|登录已失效|login-required|请告知用户本人.*登录/.test(msg)) {
    return { action: 'blocked', phase: 'blocked_login', errorCode: 'login-required', recoveryAction: 'blocked-probe', nextAction: '请用户本人在 Chrome 中登录 chatglm.cn 后等待自动恢复（不丢任务）' };
  }
  if (code === 'model-paused' || /model-paused/.test(msg)) {
    return { action: 'blocked', phase: 'blocked_model', errorCode: 'model-paused', recoveryAction: 'blocked-probe', nextAction: '模型三档均不可用（GLM-5.4 深度 → GLM-5.3 极致 → GLM-5.3-Flash 极致）；任务已暂停 5 分钟并通知委托方：请等待自动恢复或调用 glm_cancel 取消' };
  }
  if (code === 'model-busy' || /model-busy|服务器被挤爆|请稍后重试|服务器繁忙|服务繁忙|当前使用人数过多|系统繁忙|overloaded|too many requests/i.test(msg)) {
    return { action: 'retry', errorCode: 'model-busy', recoveryAction: 'model-degrade', recoveryMode: 'worker', nextAction: '模型忙/报错：连续≥3次自动降级（GLM-5.4 深度→GLM-5.3 极致→GLM-5.3-Flash 极致），第三档仍失败暂停5分钟并通知委托方等待或取消' };
  }
  if (/切换 GLM-5\.(4|3) (深度|极致) 失败|no-glm54-row|no-model-button|no-deep-row|no-model-row|no-tier-sub-row|tier-verify-failed|model-unavailable|模型不可用/.test(msg)) {
    return { action: 'blocked', phase: 'blocked_model', errorCode: 'model-unavailable', recoveryAction: 'blocked-probe', nextAction: '请确认页面模型可用（GLM-5.4 深度 / GLM-5.3 极致 / GLM-5.3-Flash 极致）；恢复后自动继续' };
  }
  // 0.10.2 R3 P1-B：上传类错误码/消息优先于 chrome/cdp 正则（附件名如 chrome-lifecycle.mjs、cdp.mjs 不得把上传失败误判为 Chrome 故障）。
  if (code === 'platform-waf-blocked' || /platform-waf-blocked/.test(msg)) {
    return { action: 'blocked', phase: 'blocked_runtime', errorCode: 'platform-waf-blocked', recoveryAction: 'kb-rectify', nextAction: '附件内容触发 GLM 平台 WAF（HTTP 405）拦截；插件不再自动重试；请查看 glm_status/glm_wait 返回的 rectification 并转交材料方整改后重新委托（不要拆 probe 或调试插件）' };
  }
  if (code === 'upload-failed' || code === 'upload-timeout' || /upload-failed|上传失败|upload-timeout/.test(msg)) {
    const upCode = code === 'upload-timeout' ? 'upload-timeout' : (code === 'upload-failed' ? 'upload-failed' : (/upload-timeout/.test(msg) ? 'upload-timeout' : 'upload-failed'));
    return { action: 'blocked', phase: 'blocked_runtime', errorCode: upCode, recoveryAction: 'blocked-probe', nextAction: '附件上传失败；自动退避重试中（保留任务），或调用 glm_cancel 取消后重新下单' };
  }
  // 0.11.3：轮换/发送后页面回落且无本任务消息（或恢复页 0 历史）→ 发送未落地，清失效 cid 后自动重排重发（限次）。
  if (code === 'send-lost-during-wait' || /send-lost-during-wait/.test(msg)) {
    return { action: 'retry', errorCode: 'send-lost-during-wait', recoveryAction: 'resend-after-send-lost', recoveryMode: 'resend-lost', nextAction: '发送未落地（页面回落到未发送状态/恢复页无历史），已清除失效 cid 并自动重排重发' };
  }
  // R1c P2-1：Node 系统码 ECONNREFUSED/ECONNRESET 也属 Chrome/CDP 不可用，保留 blocked-probe 自愈而非降级 task-error。
  const codeIsChrome = !code || /^(chrome-|cdp-|ECONN)/.test(code);
  if (codeIsChrome && /cdp|chrome|ECONNREFUSED|ECONNRESET|WebSocket|Target closed|connect.*9024|浏览器/.test(msg) && !/page-budget|window-full/.test(msg)) {
    return { action: 'blocked', phase: 'blocked_runtime', errorCode: /ECONNREFUSED|connect|cdp/i.test(msg) ? 'cdp-timeout' : 'chrome-unavailable', recoveryAction: 'blocked-probe', nextAction: 'Chrome/CDP 不可用；恢复后自动继续，或检查 Chrome 实例' };
  }
  if (code === 'conversation-deleted' || /conversation-deleted|原会话已被(用户)?删除/.test(msg)) {
    // 0.11.6：会话被删 → 自动新建会话改绑继续（rebind，同一 taskId；不再判 failed）
    return { action: 'rebind', errorCode: 'conversation-deleted', recoveryAction: 'rebind', nextAction: '原会话已删除；自动新建会话并改绑继续（同一任务）' };
  }
  if (code === 'user-stopped' || code === 'answer-stopped-real' || code === 'answer-stopped' || /回复已停止|answer-stopped/.test(msg)) {
    // 0.11.6：用户停止/取消回答（去抖确证）→ 挂起，不判 failed、不再自动无限重生成
    return { action: 'suspend', suspendReason: 'user-cancel', errorCode: 'user-stopped', recoveryAction: 'suspend', nextAction: '用户已停止/取消回答，任务已挂起；再次发起同任务（同 agent+kind+requestHash）或 glm_wait({taskId, resume:true}) 继续' };
  }
  if (/conversation-drift|页面会话已漂移/.test(msg) && !/reply-timeout|等待回复超时|monitor-timeout|page-lost|page-recovery-required|recover-timeout/i.test(msg)) {
    return { action: 'blocked', phase: 'blocked_runtime', errorCode: 'conversation-drift', recoveryAction: 'manual', nextAction: '页面会话漂移且原会话不可恢复（不重发已发送任务）；请人工取回原会话或调用 glm_cancel 取消' };
  }
  if (/reply-timeout|等待回复超时|monitor-timeout|page-lost|page-recovery-required|recover-timeout/i.test(msg)) {
    if (wasSent) {
      return {
        action: 'retry',
        errorCode: /等待回复超时|reply-timeout/.test(msg) ? 'reply-timeout' : 'page-recovery-required',
        recoveryAction: 'recover-wait', recoveryMode: 'collector', nextAction: '任务保留，按 cid 重开/恢复等待，不重发',
      };
    }
    return { action: 'retry', errorCode: 'page-recovery-required', recoveryAction: 'recover-wait', recoveryMode: 'collector' };
  }
  if (code === 'answer-stopped-limit' || /answer-stopped-limit|重生成上限/.test(msg)) {
    return { action: 'blocked', phase: 'blocked_runtime', errorCode: 'answer-stopped', recoveryAction: 'blocked-probe', nextAction: ANSWER_STOPPED_LIMIT_NEXT };
  }
  if (/answer-stopped|回复已停止/.test(msg)) {
    return { action: 'retry', errorCode: 'answer-stopped-real', recoveryAction: 'regenerate', recoveryMode: wasSent ? 'collector' : '' };
  }
  if (/page-budget-full|window-full/.test(msg)) return { action: 'blocked', phase: 'blocked_runtime', errorCode: 'page-budget', recoveryAction: 'blocked-probe', nextAction: '页面预算已满，等待空闲页回收后自动继续' };
  if (/page-budget-timeout/.test(msg)) return { action: 'blocked', phase: 'blocked_runtime', errorCode: 'page-budget', recoveryAction: 'blocked-probe', nextAction: '页面预算等待超时，自动退避重试' };
  if (/concurrency-timeout/.test(msg)) return { action: 'retry', errorCode: 'concurrency-timeout', recoveryAction: 'requeue' };
  if (/send-lost/.test(msg)) return { action: 'retry', errorCode: 'send-lost', recoveryAction: 'resend' };
  if (/page-not-writable|not-blank|no-input|send-unavailable|rename-modal-open/.test(msg)) return { action: 'retry', errorCode: 'page-not-writable', recoveryAction: 'requeue' };
  if (/generating-unknown/.test(msg)) return { action: 'retry', errorCode: 'page-not-writable', recoveryAction: 'requeue' };
  if (/glm-unavailable/.test(msg)) return { action: 'blocked', phase: 'blocked_runtime', errorCode: 'glm-unavailable', recoveryAction: 'blocked-probe', nextAction: 'GLM 环境不可用；保留任务等待恢复或显式 glm_cancel' };
  if (/no-content|文件不存在|不是文件|超过 20MB/.test(msg)) return { action: 'failed', errorCode: 'no-content', recoveryAction: 'failed' };
  return { action: 'retry', errorCode: 'task-error', recoveryAction: 'requeue' };
}

// 统一任务执行 worker：认领租约、资源排队、调用页面执行、分类重试/阻塞/恢复；不因 answer-stopped/timeout 判死。
// 0.12.0：Qwen 任务执行分支（真实 Qwen 页面，登录检测/模式切换/发送/等待；独立于 GLM 页面链）
async function runQwenTaskWorkerLoop(taskId, name, taskIn, mergedIn) {
  const cfg = readSchedulerConfig();
  let stopHeartbeat = () => {};
  try {
    let cur = getTask(taskId) || taskIn;
    if (!cur || isTerminalTask(cur) || normalizeTaskStatus(cur.status) === 'blocked') return;
    if (!(normalizeTaskStatus(cur.status) === 'running' && cur.lease && Number(cur.lease.ownerPid) === process.pid)) {
      const c = await claimTask(taskId, { ownerPid: process.pid, ttlMs: cfg.leaseTtlMs });
      if (!c) return;
      cur = c;
    }
    stopHeartbeat = startTaskHeartbeat(taskId);
    const page = await qwenEnsurePage();
    const login = await qwenLoginStatus(page);
    if (login.loginState !== 'in') {
      const err = new Error('qwen 登录态不可用：' + login.loginState); err.code = 'login-required'; err.errorCode = 'login-required'; throw err;
    }
    if (String(cur.memoryPolicy || 'fresh') === 'fresh') { try { await qwenNewChat(page); } catch { /* ignore */ } }
    const selRes = await qwenApplySelection(page, { model: cur.providerModel || 'qwen-3.8-flash', thinking: cur.providerThinking || 'on', workMode: cur.providerWorkMode || 'chat' });
    if (!selRes.ok) { const err = new Error(selRes.error || 'qwen selection failed'); err.code = 'provider-blocked'; err.errorCode = 'provider-blocked'; throw err; }
    const promptText = String(cur.prompt || cur.instruction || mergedIn.prompt || mergedIn.instruction || '');
    await qwenSendPrompt(page, promptText);
    const wr = await qwenWaitReply(page, { timeoutSec: Math.max(1, Number(cur.timeoutSec) || 600), pollMs: 1000 });
    if (!wr.ok) { const err = new Error(wr.timeout ? 'qwen wait timeout' : (wr.errorText || 'qwen wait failed')); err.code = wr.timeout ? 'timeout' : 'provider-blocked'; err.errorCode = err.code; throw err; }
    const result = { text: String(wr.text || ''), conversationId: '', url: (page && page.url) || QWEN_PAGE_URL, model: cur.providerModel || 'qwen-3.8-flash', providerId: 'qwen', attemptId: cur.attemptId || '', epoch: Number(cur.epoch || 1) || 1, userMsgCount: 0 };
    await finishTask(cur, result);
    return;
  } catch (e) {
    const msg = String((e && e.message) || e);
    const outcome = /login|未登录|登录态|auth/i.test(msg) ? 'auth_expired' : 'blocked';
    const pr = await applyProviderOutcomeToTask(taskId, { outcome, errorCode: String(e && (e.errorCode || e.code) || ''), payload: {}, result: { epoch: cur.epoch, attemptId: cur.attemptId } }).catch(() => ({ ok: false }));
    if (pr && pr.ok) {
      if (['switch_provider', 'next_model', 'retry_page_lost', 'remove_model', 'image_block_switch_provider'].includes(pr.action)) return;
      if (['return_svg', 'dead_letter', 'cancelled', 'suspended'].includes(pr.action)) return;
    }
    const latest = getTask(taskId) || taskIn || {};
    if (!isTerminalTask(latest)) await finalizeTask(taskId, 'failed', '', (e && (e.errorCode || e.code)) || 'provider-error', { errorCode: (e && (e.errorCode || e.code)) || 'provider-error', nextAction: msg.slice(0, 200) }).catch(() => null);
    return;
  } finally {
    try { stopHeartbeat(); } catch { /* ignore */ }
  }
}

// 0.12.0：错误 → Provider outcome 分类（供 worker catch 接入 orchestrator；旧任务无 providerPlan 时不走此路径）
export function providerOutcomeFromError(e, latest = {}) {
  const msg = String((e && e.message) || e || '');
  const code = String((e && (e.errorCode || e.code)) || '');
  const text = msg + ' ' + code;
  const hasImages = (Array.isArray(latest.files) && latest.files.length > 0) || (Array.isArray(latest.requestFiles) && latest.requestFiles.length > 0);
  if (hasImages && /服务器阻塞|服务端阻塞|图片.{0,8}阻塞|图\+文.{0,12}阻塞|image[_-]?blocked/i.test(text)) {
    return { outcome: 'IMAGE_BLOCKED', errorCode: 'IMAGE_BLOCKED', payload: { hasImages: true, hasText: true, textPathHealthy: true } };
  }
  if (/login|登录|auth|未登录|登录态|session.?expired/i.test(text)) return { outcome: 'auth_expired', errorCode: code || 'auth-required' };
  if (/page.?lost|target closed|页面关闭|页面丢失|未找到 .*页面|no target/i.test(text)) return { outcome: 'page_lost', errorCode: code || 'page-lost' };
  if (/model.?unavailable|模型.*(不可用|不存在|下线)|model not found/i.test(text)) return { outcome: 'model_unavailable', errorCode: code || 'model-unavailable' };
  if (/timeout|超时|stall|卡顿/i.test(text)) return { outcome: 'stall', errorCode: code || 'stall' };
  return { outcome: 'blocked', errorCode: code || 'provider-blocked' };
}

async function runTaskWorkerLoop(taskId, name, agentIdIn, mergedIn) {
  const cfg = readSchedulerConfig();
  let stopHeartbeat = () => {};
  try {
    for (;;) {
      let cur = getTask(taskId);
      if (!cur || isTerminalTask(cur)) return;
      if (String(cur.phase || '') === 'awaiting-duplicate-decision') return;
      if (normalizeTaskStatus(cur.status) === 'blocked') return;
      if (normalizeTaskStatus(cur.status) === 'running' && String(cur.phase || '') === 'retrying') {
        const rp = String(cur.resumePhase || '');
        const evW = hasSentEvidence(cur);
        if (cur.resumeUncertain === true || evW.state === 'sent' || evW.state === 'uncertain') {
          // 已发送/可能已发送的任务绝不经 retrying 重新发送：有 cid 转 collector，无 cid 或 sending→blocked_runtime/resume-uncertain。
          // 0.10.1：sending 阶段但 cid 空且 baseline 0（hasSentEvidence=unsent）不在此列，可安全重试（RC-9 修复）。
          if (taskCid(cur) && rp !== 'sending' && cur.resumeUncertain !== true) {
            const rw = await markRecoverWaitAtomic(taskId, { reason: 'retrying-guard', errorCode: 'page-recovery-required', recoveryAction: 'recover-wait' });
            if (rw) { try { startRecoverCollector(rw, { force: true }); } catch { /* ignore */ } }
          } else {
            await markResumeUncertainAtomic(taskId, { reason: 'retrying-guard-uncertain' });
          }
          return;
        }
        const waitMs = Math.max(0, (Date.parse(cur.eligibleAt || '') || 0) - Date.now());
        if (waitMs > 0) await sleep(Math.min(waitMs, 30000));
        cur = getTask(taskId);
        if (!cur || isTerminalTask(cur)) return;
        if (normalizeTaskStatus(cur.status) === 'blocked') return;
        if (normalizeTaskStatus(cur.status) === 'running' && cur.phase === 'retrying') {
          await updateTask(taskId, { status: 'queued', phase: 'queued', reason: 'retry', error: '', errorCode: '' }, { recovery: true }).catch(() => {});
          cur = getTask(taskId);
          if (!cur || isTerminalTask(cur)) return;
        }
      }
      const runAgent = String(cur.agentId || agentIdIn || mergedIn.agentId || 'default');
      if (String(cur.providerId || 'glm') === 'qwen') {
        await runQwenTaskWorkerLoop(taskId, name, cur, { ...mergedIn, agentId: runAgent, taskId });
        const afterQ = getTask(taskId);
        if (afterQ && !isTerminalTask(afterQ) && normalizeTaskStatus(afterQ.status) === 'queued') continue;
        return;
      }
      const merged = { ...mergedIn, agentId: runAgent, taskId };
      let gateHeld = false;
      let advanced = false;
      try {
        const active = getTask(taskId);
        if (!active || isTerminalTask(active) || active.status === 'blocked') return;
        if (!await verifyRequestFiles(active)) return;
        const prep = preAllocationNeeded(runAgent, merged) ? await waitForPageCapacity(active) : await preparePageForTask(active, runAgent);
        if (!prep.ok) {
          const tnow = getTask(taskId) || active;
          if (isTerminalTask(tnow)) return;
          const reason = prep.reason || 'prep-failed';
          const diagRes = await writeDiagnostic({
            taskId, agentId: runAgent, kind: active.kind, version: active.version, batch: active.batch, phase: tnow.phase, status: tnow.status,
            errorCode: /timeout/.test(reason) ? reason : 'requeue', decision: 'retry', recoveryAction: 'requeue',
            page: { baseline: active.latestBaseline || { userMsgBaseline: active.userMsgBaseline, assistantMsgBaseline: active.assistantMsgBaseline } },
          }).catch(() => null);
          const did = diagRes && diagRes.diagId ? diagRes.diagId : '';
          if (reason === 'chrome-unavailable') {
            await markTaskBlocked(taskId, 'blocked_runtime', { reason: 'chrome-unavailable', errorCode: 'chrome-unavailable', error: 'Chrome 不可用（' + (prep.detail || 'autoStart=false/未启动') + '）', diagId: did, recoveryAction: 'blocked-probe' });
            return;
          }
          if (reason === 'page-budget-timeout' || reason === 'window-full') {
            await markTaskBlocked(taskId, 'blocked_runtime', { reason: 'page-budget', errorCode: 'page-budget', error: '页面预算排队超时', diagId: did, recoveryAction: 'blocked-probe', nextAction: '页面预算不足；等待页面回收后自动继续' });
            return;
          }
          await markTaskRetry(taskId, { reason, errorCode: /timeout/.test(reason) ? reason : 'requeue', error: '资源等待未就绪：' + reason, recoveryAction: 'requeue', diagId: did });
          continue;
        }
        const gate = await acquireGateWithDeadline(active);
        if (!gate.ok) {
          const tnow = getTask(taskId) || active;
          if (isTerminalTask(tnow)) return;
          await markTaskRetry(taskId, { reason: gate.reason || 'concurrency-timeout', errorCode: gate.reason || 'concurrency-timeout', error: '并发执行槽等待未就绪', recoveryAction: 'requeue' });
          continue;
        }
        gateHeld = true;
        let claimed = getTask(taskId);
        if (!claimed || isTerminalTask(claimed) || claimed.status === 'blocked') return;
        if (!(normalizeTaskStatus(claimed.status) === 'running' && claimed.lease && Number(claimed.lease.ownerPid) === process.pid)) {
          const c = await claimTask(taskId, { ownerPid: process.pid, ttlMs: cfg.leaseTtlMs });
          if (!c) return;
          claimed = c;
        }
        stopHeartbeat();
        stopHeartbeat = startTaskHeartbeat(taskId);
        let result = null;
        const attemptAtSend = Number(claimed.attempt || 0);
        try {
          result = await callTool(name, { ...merged, agentId: claimed.agentId || runAgent, taskId, async: false });
        } catch (e) {
          const latest = getTask(taskId) || claimed;
          // 0.11.3 R5：整个 catch 先做尝试代次校验——旧尝试的迟到错误不得改写已重排/新尝试/终态任务。
          if (Number(latest.attempt || 0) !== attemptAtSend) {
            auditLog({ agentId: latest.agentId || runAgent, action: 'task-stale-attempt-dropped', taskId, attemptAtSend, attemptNow: Number(latest.attempt || 0), error: String((e && e.message) || e).slice(0, 160) });
            return;
          }
          if (e && e.taskClassified) return; // callTool 直接路径（如 self-review）已完成分类/落盘/重启安排
          if (isTerminalTask(latest)) return;
          // 0.12.0：所有 Provider 失败类型 → orchestrator 决策（模型链降级/切 Provider/认证/页丢失/图+文阻塞/SVG 挂起/终态）
          try {
            if (latest.providerPlan) {
              const ocX = providerOutcomeFromError(e, latest);
              const prX = await applyProviderOutcomeToTask(taskId, { outcome: ocX.outcome, errorCode: ocX.errorCode, payload: ocX.payload || {}, result: { epoch: claimed.epoch !== undefined ? claimed.epoch : latest.epoch, attemptId: claimed.attemptId !== undefined ? claimed.attemptId : latest.attemptId } });
              if (prX && prX.ok) {
                auditLog({ agentId: latest.agentId || runAgent, action: 'provider-outcome', taskId, outcome: ocX.outcome, providerAction: prX.action, providerId: (prX.task && prX.task.providerId) || '', model: (prX.task && prX.task.providerModel) || '' });
                if (['switch_provider', 'next_model', 'retry_page_lost', 'remove_model', 'image_block_switch_provider'].includes(prX.action)) { advanced = true; continue; }
                if (['return_svg', 'dead_letter', 'cancelled', 'suspended'].includes(prX.action)) return;
              }
            }
          } catch { /* ignore provider-hook error and fall back to existing classification */ }
          const info = classifyTaskFailure(e, { ...claimed, ...latest });
          const diagPage = (e && e.page) ? e.page : { baseline: latest.latestBaseline || { userMsgBaseline: latest.userMsgBaseline, assistantMsgBaseline: latest.assistantMsgBaseline } };
          const diagRes = await writeDiagnostic({
            taskId, agentId: latest.agentId || runAgent, cid: latest.cid || latest.conversationId || '', targetId: latest.targetId || '',
            kind: latest.kind, version: latest.version, batch: latest.batch, phase: latest.phase, status: latest.status,
            attempt: latest.attempt, retryAttempts: latest.retryAttempts, errorCode: info.errorCode, decision: info.action,
            recoveryAction: info.recoveryAction, nextAction: info.nextAction || '', page: diagPage,
            detail: String((e && e.message) || e).slice(0, 240),
          }).catch(() => null);
          const did = diagRes && diagRes.diagId ? diagRes.diagId : '';
          auditLog({ agentId: latest.agentId || runAgent, action: 'task-error-classified', taskId, errorCode: info.errorCode, recoveryAction: info.recoveryAction, plan: info.action, error: String((e && e.message) || e).slice(0, 200) });
          if (info.errorCode === 'model-busy' || /model-busy|服务器被挤爆|请稍后重试|服务器繁忙|服务繁忙|当前使用人数过多|系统繁忙|overloaded|too many requests/i.test(String((e && e.message) || e))) {
            const busyNote = await noteModelBusyFailure(taskId);
            if (busyNote && busyNote.action === 'pause') {
              await markTaskBlocked(taskId, 'blocked_model', { reason: 'model-paused', errorCode: 'model-paused', error: String((e && e.message) || e), diagId: did, nextAction: '模型三档均忙/报错（GLM-5.4 深度→GLM-5.3 极致→GLM-5.3-Flash 极致）；任务已暂停 5 分钟并通知委托方：请等待恢复或调用 glm_cancel 取消' }).catch(() => {});
              return;
            }
            // 忙/挤爆说明本轮没有有效回答：清失效 cid/发送证据后按新档位重发（resendLost=true），不要进 recover-wait 死循环。
            const busyR = await markTaskRetry(taskId, { reason: 'model-busy', errorCode: 'model-busy', error: String((e && e.message) || e), recoveryAction: 'model-degrade', diagId: did, resendLost: true, expectedAttempt: Number(latest.attempt || 0) });
            if (busyR) { advanced = true; continue; }
            return;
          }
          if (info.action === 'blocked') {
            await markTaskBlocked(taskId, info.phase || 'blocked_runtime', { reason: info.errorCode, errorCode: info.errorCode, error: String((e && e.message) || e), diagId: did, nextAction: info.nextAction || '', recoveryAction: info.recoveryAction });
            return;
          }
          if (info.action === 'rebind') {
            await rebindTaskAfterConversationLost(getTask(taskId) || latest, { where: 'worker' }).catch(() => {});
            return;
          }
          if (info.action === 'suspend') {
            const csx = getTask(taskId) || latest || {};
            const decW = resolveStopDecision(csx, { hasStopMarker: /回复已停止|answer-stopped/.test(String((e && e.message) || e)) || code === 'answer-stopped-real' || code === 'user-stopped' });
            if (decW.action === 'recover') {
              await markTaskRetry(taskId, { reason: 'self-action-recover', errorCode: info.errorCode, error: String((e && e.message) || e), recoveryAction: 'retry', diagId: did }).catch(() => {});
              return;
            }
            await suspendTaskEv(taskId, { reason: decW.suspendReason || 'user-cancel', nextAction: info.nextAction || '', cancelSource: decW.cancelSource || 'user', cancelEvidence: decW.cancelEvidence || 'inferred', diagId: did }).catch(() => {});
            return;
          }
          if (info.action === 'failed') {
            const fin = await finalizeTask(taskId, 'failed', '', info.errorCode || 'failed', { errorCode: info.errorCode || 'failed', nextAction: info.nextAction || '' }).catch(() => null);
            if (fin) await updateTask(taskId, { error: String((e && e.message) || e).slice(0, 500), ...(info.nextAction ? { nextAction: info.nextAction } : {}) }).catch(() => {});
            return;
          }
          if (info.recoveryMode === 'collector') {
            // 已发送任务不重发：原子进入 recover-wait 由恢复收集器按 cid 重开取回（同一 taskId，无 retrying 竞态窗口）。
            const curR = getTask(taskId) || latest;
            const patch = {
              status: 'running', phase: 'recover-wait', reason: info.errorCode, errorCode: info.errorCode, error: String((e && e.message) || e),
              eligibleAt: new Date().toISOString(), lastRecoveryAction: info.recoveryAction || 'recover-wait',
              retryAttempts: Number(curR.retryAttempts || 0) + 1,
            };
            if (did) patch.diagnostics = { ...(curR.diagnostics || {}), lastDiagId: did };
            const updatedR = await updateTask(taskId, patch, { recovery: true }).catch(() => null);
            if (updatedR) { try { startRecoverCollector(updatedR, { force: true }); } catch { /* ignore */ } }
            return;
          }
          if (info.recoveryMode === 'resend-lost') {
            // 0.11.3：发送未落地（页面回落/恢复页空）→ 清失效 cid 与发送证据后重排重发；同任务最多 3 次，超过判 failed。
            if (Number(latest.retryAttempts || 0) >= 3) {
              const fin = await finalizeTask(taskId, 'failed', '', info.errorCode || 'send-lost-during-wait', { errorCode: info.errorCode || 'send-lost-during-wait' }).catch(() => null);
              if (fin) await updateTask(taskId, { error: String((e && e.message) || e).slice(0, 500), nextAction: '重发 3 次仍未落地，请人工检查页面后重新提交' }).catch(() => {});
              return;
            }
            const lostR = await markTaskRetry(taskId, { reason: info.errorCode, errorCode: info.errorCode, error: String((e && e.message) || e), recoveryAction: info.recoveryAction, diagId: did, resendLost: true, expectedAttempt: Number(latest.attempt || 0) });
            if (lostR) advanced = true;
            if (advanced) continue;
            return;
          }
          await markTaskRetry(taskId, { reason: info.errorCode, errorCode: info.errorCode, error: String((e && e.message) || e), recoveryAction: info.recoveryAction, diagId: did, expectedAttempt: attemptAtSend });
          advanced = true;
          continue;
        }
        if (result) {
          const cur2 = getTask(taskId) || claimed;
          if (['canceled', 'timeout', 'failed', 'abandoned'].includes(normalizeTaskStatus(cur2.status))) return;
          await finishTask(claimed, result);
          return;
        }
        return;
      } catch (e) {
        const latest = getTask(taskId) || {};
        if (isTerminalTask(latest)) return;
        const info = classifyTaskFailure(e, latest);
        const diagRes = await writeDiagnostic({
          taskId, agentId: latest.agentId || agentIdIn || '', errorCode: info.errorCode, decision: info.action,
          recoveryAction: info.recoveryAction, phase: latest.phase, status: latest.status,
          page: (e && e.page) || {}, detail: String((e && e.message) || e).slice(0, 240),
        }).catch(() => null);
        const did = diagRes && diagRes.diagId ? diagRes.diagId : '';
        if (info.action === 'blocked') {
          await markTaskBlocked(taskId, info.phase || 'blocked_runtime', { reason: info.errorCode, errorCode: info.errorCode, error: String((e && e.message) || e), diagId: did, nextAction: info.nextAction || '' }).catch(() => {});
          return;
        }
        if (info.action === 'rebind') {
          await rebindTaskAfterConversationLost(latest, { where: 'worker-outer' }).catch(() => {});
          return;
        }
        if (info.action === 'suspend') {
          const csx2 = getTask(taskId) || latest || {};
          const decW2 = resolveStopDecision(csx2, { hasStopMarker: /回复已停止|answer-stopped/.test(String((e && e.message) || e)) || code === 'answer-stopped-real' || code === 'user-stopped' });
          if (decW2.action === 'recover') {
            await markTaskRetry(taskId, { reason: 'self-action-recover', errorCode: info.errorCode, error: String((e && e.message) || e), recoveryAction: 'retry', diagId: did }).catch(() => {});
            return;
          }
          await suspendTaskEv(taskId, { reason: decW2.suspendReason || 'user-cancel', nextAction: info.nextAction || '', cancelSource: decW2.cancelSource || 'user', cancelEvidence: decW2.cancelEvidence || 'inferred', diagId: did }).catch(() => {});
          return;
        }
        if (info.action === 'failed') {
          await finalizeTask(taskId, 'failed', '', info.errorCode || 'failed', { errorCode: info.errorCode || 'failed', nextAction: info.nextAction || '' }).catch(() => {});
          return;
        }
        await markTaskRetry(taskId, { reason: info.errorCode, errorCode: info.errorCode, error: String((e && e.message) || e), recoveryAction: info.recoveryAction, diagId: did }).catch(() => {});
        advanced = true;
      } finally {
        stopHeartbeat();
        stopHeartbeat = () => {};
        if (gateHeld) { try { taskGate.release(); } catch { /* ignore */ } }
        gateHeld = false;
      }
      if (!advanced) return;
    }
  } finally {
    stopHeartbeat();
    LOCAL_TASKS.delete(taskId);
    try { scheduleReclaim('worker:' + taskId); } catch { /* ignore */ }
  }
}

// 0.12.0：Provider 调度结果 → 任务落盘（供 worker/重试/SVG 重新委托调用）
export async function applyProviderOutcomeToTask(taskId, { outcome = '', errorCode = '', now = Date.now(), payload = {}, result = null } = {}) {
  const cur = getTask(String(taskId || ''));
  if (!cur) return { ok: false, reason: 'task-not-found' };
  if (isTerminalTask(cur)) return { ok: false, reason: 'task-terminal' };
  const res = applyTaskProviderOutcome(cur, { outcome, errorCode, now, payload, result });
  if (!res.ok) {
    if (res.reason === 'stale_attempt' || res.reason === 'state-not-running') {
      auditLog({ agentId: cur.agentId || 'default', action: 'provider-outcome-dropped', taskId: String(taskId), outcome, reason: res.reason, expected: res.expected || null, got: res.got || null });
    }
    return res;
  }
  const updated = await updateTask(String(taskId), res.patch, { recovery: true }).catch(() => null);
  return { ...res, task: updated || getTask(String(taskId)) || cur };
}

export async function redelegateSvgTask(taskId, { now = Date.now() } = {}) {
  const cur = getTask(String(taskId || ''));
  if (!cur) return { ok: false, reason: 'task-not-found' };
  if (isTerminalTask(cur)) return { ok: false, reason: 'task-terminal' };
  const res = applySvgRedelegation(cur, { now });
  if (!res.ok) return res;
  const updated = await updateTask(String(taskId), res.patch, { recovery: true }).catch(() => null);
  return { ...res, task: updated || getTask(String(taskId)) || cur };
}

export function launchRecordedTask(task) {
  if (!task || !task.taskId) return false;
  const id = String(task.taskId);
  if (LOCAL_TASKS.has(id)) return false;
  const cur = getTask(id);
  if (!cur || isTerminalTask(cur)) return false;
  if (normalizeTaskStatus(cur.status) === 'blocked') return false;
  if (String(cur.phase || '') === 'awaiting-duplicate-decision') return false;
  if (LAUNCH_TEST_HOOK) { try { LAUNCH_TEST_HOOK(cur); return true; } catch { return false; } }
  const { name, args } = buildRunArgsFromTask(cur);
  LOCAL_TASKS.add(id);
  const q = enqueue(String(cur.agentId || 'default'), () => runTaskWorkerLoop(id, name, String(cur.agentId || 'default'), args));
  q.catch(() => {}).finally(() => { LOCAL_TASKS.delete(id); });
  return true;
}

export async function runTool(agentId, name, args) {
  if (name !== 'glm_ask' && name !== 'glm_review' && name !== 'glm_self_review') {
    return callTool(name, { ...(args || {}) });
  }
  if (String(agentId || '').trim().startsWith('__')) return invalidToolResponse('invalid-agent', { detail: 'agentId 以 __ 开头为保留命名空间（探测页专用）' });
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
  if (String(agentId || '').trim().startsWith('__')) return invalidToolResponse('invalid-agent', { detail: 'agentId 以 __ 开头为保留命名空间' });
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
    return invalidToolResponse('no-content', { agentId, repairs, hint: '没有可发送的文字或文件，未创建任务；补充 prompt/instruction 或有效文件后重试' });
  }
  const ctx = normalizeContext(merged);
  const kind = name === 'glm_review' ? 'review' : (name === 'glm_self_review' ? 'self-review' : 'ask');
  if (name === 'glm_self_review') {
    const mode = String(readConfig().selfReviewReuse || 'project').toLowerCase();
    const isolate = !!merged.isolate || mode === 'new';
    const selfAgent = selfReviewAgentId(Array.isArray(merged.files) ? merged.files : [], ctx.version, isolate);
    agentId = selfAgent;
    merged.agentId = selfAgent;
    merged.isolate = isolate;
  }
  if (name === 'glm_ask' && (!merged.prompt || typeof merged.prompt !== 'string')) {
    return invalidToolResponse('invalid-request', { agentId, detail: '缺少 prompt' });
  }
  if ((name === 'glm_review' || name === 'glm_self_review') && (!merged.instruction || typeof merged.instruction !== 'string')) {
    return invalidToolResponse('invalid-request', { agentId, detail: '缺少 instruction' });
  }
  const priorityGiven = merged.priority !== undefined && merged.priority !== null && merged.priority !== '';
  const priority = priorityGiven ? Number(merged.priority) : 0;
  if (priorityGiven && (!Number.isInteger(priority) || priority < 0 || priority > 9)) {
    return invalidToolResponse('invalid-priority', { agentId, detail: 'priority 必须为 0–9 的整数' });
  }
  const hardGiven = merged.hardTimeoutSec !== undefined && merged.hardTimeoutSec !== null && merged.hardTimeoutSec !== '';
  const hardTimeoutSec = hardGiven ? Number(merged.hardTimeoutSec) : 0;
  if (hardGiven && (!Number.isFinite(hardTimeoutSec) || hardTimeoutSec < 0)) {
    return invalidToolResponse('invalid-hard-timeout', { agentId, detail: 'hardTimeoutSec 必须为 >=0 的数字' });
  }
  const dupPolicyRaw = (merged.duplicatePolicy === undefined || merged.duplicatePolicy === null || merged.duplicatePolicy === '') ? 'reuse' : String(merged.duplicatePolicy).trim();
  if (!['reuse', 'ask', 'new'].includes(dupPolicyRaw)) return invalidToolResponse('invalid-duplicate-policy', { agentId, detail: 'duplicatePolicy 只允许 reuse/ask/new' });
  const dupDecisionRaw = (merged.duplicateDecision === undefined || merged.duplicateDecision === null || merged.duplicateDecision === '') ? '' : String(merged.duplicateDecision).trim();
  if (dupDecisionRaw && !['reuse', 'new'].includes(dupDecisionRaw)) return invalidToolResponse('invalid-duplicate-decision', { agentId, detail: 'duplicateDecision 只允许 reuse/new' });
  const timeoutSec = Math.max(1, Number(merged.timeoutSec) || (name === 'glm_ask' ? 600 : 900));
  // 0.12.0：可选执行参数（provider/model/thinking/workMode/memoryPolicy/imageBlockPolicy）→ 保存配置 + 任务级覆盖解析
  const providerOverrides = {};
  if (merged.provider !== undefined && merged.provider !== null && merged.provider !== '') providerOverrides.providerId = String(merged.provider).trim() || undefined;
  if (merged.providerId !== undefined && merged.providerId !== null && merged.providerId !== '' && !providerOverrides.providerId) providerOverrides.providerId = String(merged.providerId).trim() || undefined;
  if (merged.model !== undefined && merged.model !== null && merged.model !== '') providerOverrides.model = String(merged.model).trim() || undefined;
  if (merged.thinking !== undefined && merged.thinking !== null && merged.thinking !== '') providerOverrides.thinking = String(merged.thinking).trim() || undefined;
  if (merged.workMode !== undefined && merged.workMode !== null && merged.workMode !== '') providerOverrides.workMode = String(merged.workMode).trim() || undefined;
  if (merged.memoryPolicy !== undefined && merged.memoryPolicy !== null && merged.memoryPolicy !== '') providerOverrides.memoryPolicy = String(merged.memoryPolicy).trim() || undefined;
  let providerPlan = null;
  let providerProfile = null;
  let providerConfigSnapshot = null;
  try {
    const preFiles = Array.isArray(merged.files) ? merged.files : [];
    const planRes = resolveExecutionPlan(readConfig(), { taskOverrides: providerOverrides, hasImages: preFiles.length > 0 });
    if (!planRes.ok) return invalidToolResponse('invalid-provider-selection', { agentId, detail: (planRes.errors || []).join('; ') || 'Provider 参数校验失败', errors: planRes.errors || [] });
    providerPlan = planRes.plan;
    providerProfile = planRes.profile;
    providerConfigSnapshot = planRes.providerConfig;
    if (merged.imageBlockPolicy !== undefined && merged.imageBlockPolicy !== null && merged.imageBlockPolicy !== '') {
      const ib = String(merged.imageBlockPolicy).trim();
      if (!['switch_then_svg', 'svg_then_switch', 'switch_only', 'svg_only'].includes(ib)) return invalidToolResponse('invalid-provider-selection', { agentId, detail: 'imageBlockPolicy 只允许 switch_then_svg/svg_then_switch/switch_only/svg_only' });
      providerPlan.imageBlockPolicy = { ...(providerPlan.imageBlockPolicy || {}), onImageBlock: ib };
      const byProv = providerPlan.imageBlockPolicyByProvider || {};
      for (const k of Object.keys(byProv)) byProv[k] = { ...byProv[k], onImageBlock: ib };
      providerPlan.imageBlockPolicyByProvider = byProv;
    }
  } catch (e) {
    return invalidToolResponse('invalid-provider-selection', { agentId, detail: String((e && e.message) || e).slice(0, 240) });
  }
  const hasExplicitProviderOverride = Object.keys(providerOverrides).length > 0;
  const legacyGlmDefault = !hasExplicitProviderOverride && providerProfile.providerId === 'glm' && providerProfile.model === 'GLM-5.4' && providerProfile.thinking === '深度' && providerProfile.workMode === 'chat';
  const executionProfileKey = legacyGlmDefault ? '' : cacheProfileKey(providerProfile);
  const cfgLimits = readConfig();
  const maxUploadFiles = Math.min(32, Math.max(1, Math.floor(Number(cfgLimits.maxUploadFiles) || MAX_UPLOAD_FILES)));
  const maxUploadTotalBytes = Math.max(1024, Number(cfgLimits.maxUploadTotalBytes) || MAX_UPLOAD_TOTAL_BYTES);
  const limitInfo = { maxUploadFiles, maxUploadTotalBytes, maxFileBytes: 20 * 1024 * 1024 };
  const rawFiles = Array.isArray(merged.files) ? merged.files : [];
  if (rawFiles.length > maxUploadFiles) {
    return invalidToolResponse('invalid-files', { agentId, detail: `files-too-many: ${rawFiles.length} > ${maxUploadFiles}`, limits: limitInfo, repairs });
  }
  const filesMeta = [];
  let rustScanFiles = null;
  try {
    let digests = null;
    // 0.10.2 R5：总字节 ≥512KiB 时由 Rust scheduler core 多线程单遍读+SHA-256+KB 扫描（bench 实测 512KiB 2.56×/2MiB 2.86×/16×1MB 1.61–2.43×/20×3MB 2.06–2.14×）；
    // 小附件与 native 不可用/异常回退 JS 缓存快路径 + 异步扫描，输出契约与 digestFiles 一致。
    if (rawFiles.length) {
      const rustPre = await rustPreflightDigestScan(rawFiles, rectificationScanRules(), { minTotalBytes: 512 * 1024 });
      if (rustPre && Array.isArray(rustPre.files)) { digests = rustPre.files; rustScanFiles = rustPre.files; }
    }
    if (!digests) digests = await digestFiles(rawFiles);
    let totalBytes = 0;
    const seenDup = new Set();
    for (const d of digests) {
      const sz = Number(d.size) || 0;
      totalBytes += sz;
      const key = String(d.name || '').toLowerCase() + '|' + sz;
      if (seenDup.has(key)) {
        return invalidToolResponse('invalid-files', { agentId, detail: `duplicate-file-entry: ${String(d.name || '').toLowerCase()} (${sz}B)`, limits: limitInfo, repairs });
      }
      seenDup.add(key);
      filesMeta.push({ name: d.name, size: sz, sha256: d.sha256, path: d.path });
    }
    if (totalBytes > maxUploadTotalBytes) {
      return invalidToolResponse('invalid-files', { agentId, detail: `files-total-too-large: ${totalBytes} > ${maxUploadTotalBytes}`, limits: limitInfo, repairs });
    }
  } catch (e) {
    return invalidToolResponse('invalid-files', { agentId, detail: String((e && e.message) || e).slice(0, 240), limits: limitInfo, repairs });
  }
  // 0.10.2：失败整改知识库预检（如 GLM 上传前置 WAF 的 chr 拼接内容特征）——命中即返回结构化整改指引，不创建任务/不重试。
  // R1 修订：异步读 + sha256 缓存；拒绝写审计（不含 excerpt）；响应加 reasonCode 便于上层分流。
  const rectification = rustScanFiles ? rectificationFromScannedFiles(rustScanFiles) : await scanFilesForRectificationAsync(filesMeta, { root: ROOT });
  if (rectification) {
    const detail = `platform-waf-blocked: 附件内容触发 GLM 平台 WAF 拦截（${rectification.kbId}）：${rectification.failedFiles.join(', ')}；请按 rectification 整改后重新委托`;
    auditLog({ action: 'rectification-rejected', kbId: rectification.kbId, files: rectification.failedFiles, agentId, tool: name, version: ctx.version, batch: ctx.batch, detail: detail.slice(0, 240) });
    return invalidToolResponse('invalid-files', {
      agentId,
      reasonCode: 'platform-waf-blocked',
      detail,
      limits: limitInfo,
      repairs,
      rectification,
    });
  }
  let requestHash = '';
  try {
    requestHash = await computeRequestHash({
      tool: name, agentId, kind, root: ROOT, version: ctx.version, batch: ctx.batch, title: String(merged.title || ''),
      prompt: String(merged.prompt || ''), instruction: String(merged.instruction || ''),
      files: rawFiles, fileDigests: filesMeta, done: !!merged.done,
      model: String(readConfig().model || ''), allowExternal: !!merged.allowExternal,
      executionProfile: executionProfileKey,
    });
  } catch (e) {
    return invalidToolResponse('invalid-files', { agentId, detail: String((e && e.message) || e).slice(0, 240), limits: limitInfo, repairs });
  }
  // 0.11.6：缓存优先（24h 内同 agent+kind+requestHash 直接返回结果；命中时同 hash 挂起任务 superseded）
  // 仅当 tasks 台账中没有同 hash 的非 suspended 任务（done/queued/running）且未指定 targetTaskId 时才走缓存直达；
  // 记录仍存在时沿用既有去重/ask/target 流程（不改变既有行为；缓存仍由 store 的 done 复用路径命中）。
  const forceNewPre = !!merged.force || dupDecisionRaw === 'new' || dupPolicyRaw === 'new';
  const explicitTargetPre = String(merged.targetTaskId || '').trim();
  if (!forceNewPre && requestHash && !explicitTargetPre) {
    try {
      const hasNonSuspendedSameHash = Object.values(readTasks().tasks || {}).some((t) => t && !t.mergedInto && t.requestHash === requestHash && String(t.kind || '') === kind && normalizeTaskStatus(t.status) !== 'suspended');
      const hitC = hasNonSuspendedSameHash ? null : findResultByRequestHash(requestHash, { agentId, kind });
      if (hitC) {
        try { const mc = markCachedDelivered; mc(hitC.taskId); } catch { /* ignore */ }
        let supersededTaskId = '';
        try {
          for (const [tid, tt] of Object.entries(readTasks().tasks || {})) {
            if (tt && !tt.mergedInto && String(tt.status || '') === 'suspended' && tt.requestHash === requestHash && String(tt.agentId || '') === String(agentId || '') && String(tt.kind || '') === String(kind || '')) {
              await updateTask(tid, { status: 'canceled', phase: 'canceled', reason: 'superseded-by-cached-result', mergedInto: String(hitC.taskId), errorCode: 'superseded-by-cached-result' }).catch(() => {});
              supersededTaskId = tid;
              try { auditLog({ action: 'suspended-superseded-by-cache', taskId: tid, cachedTaskId: hitC.taskId, agentId }); } catch { /* ignore */ }
            }
          }
        } catch { /* ignore */ }
        return { ok: true, accepted: true, pending: false, taskId: hitC.taskId, status: 'done', phase: 'completed', result: hitC.result, cached: true, cacheHit: true, cachedAt: hitC.cachedAt, ...(supersededTaskId ? { supersededTaskId } : {}) };
      }
    } catch { /* ignore */ }
  }
  // 0.11.6：无缓存命中时才查 suspended 自动关联恢复（同 agent+kind+requestHash；默认 reuse 策略）
  if (!forceNewPre && requestHash && dupPolicyRaw === 'reuse') {
    try {
      const s0 = pickSuspendedForRequest(readTasks().tasks, { agentId, kind, requestHash, dupPolicyRaw, forceNew: forceNewPre });
      if (s0) {
        const rs = await resumeTask(s0.taskId, { source: 'same-request' });
        if (rs && rs.ok) {
          try { auditLog({ action: 'suspended-auto-resumed', taskId: s0.taskId, agentId, requestHash: String(requestHash).slice(0, 23), source: 'same-request' }); } catch { /* ignore */ }
          const t2 = getTask(s0.taskId) || rs.task;
          try { launchTaskRecorded(t2); } catch { /* ignore */ }
          const extra = { resumed: true, linkedTo: s0.taskId, previousStatus: 'suspended' };
          if (merged.async === true) return { ...taskWaitResponse(getTask(s0.taskId) || t2, { terminal: false, timedOut: true, waitedSec: 0 }), ...extra };
          return await waitAndRespond(getTask(s0.taskId) || t2, timeoutSec, extra);
        }
      }
    } catch { /* ignore */ }
  }
  let candidatesAll = [];
  try {
    const allTasks = Object.values(readTasks().tasks || {}).filter((t) => t && !t.mergedInto && t.requestHash === requestHash && String(t.kind || '') === kind);
    candidatesAll = sortDuplicateCandidates(allTasks.map((t) => ({ ...t, relation: 'exact' })));
    const cfgDedup = readConfig();
    if (cfgDedup.similarDuplicateEnabled === true && candidatesAll.length < 5) {
      const sim = findSimilarCandidates(Object.values(readTasks().tasks || {}).filter((t) => t && !t.mergedInto), {
        kind, version: ctx.version, batch: ctx.batch, instruction: String(merged.instruction || ''), prompt: String(merged.prompt || ''),
        files: filesMeta, excludeIds: candidatesAll.map((t) => t.taskId), agentId, root: normalizeRootDir(ROOT),
      });
      for (const s of sim.slice(0, Math.max(0, 5 - candidatesAll.length))) candidatesAll.push({ ...s, relation: 'similar' });
      candidatesAll = sortDuplicateCandidates(candidatesAll);
    }
  } catch { candidatesAll = []; }
  const summaries = duplicateSummaries(candidatesAll, requestHash);
  const exactCandidates = candidatesAll.filter((t) => t.relation !== 'similar');
  const usableForAsk = exactCandidates.filter((t) => String(t.phase || '') !== 'awaiting-duplicate-decision');
  const forceNew = !!merged.force || dupDecisionRaw === 'new' || dupPolicyRaw === 'new';
  const wantAsk = dupPolicyRaw === 'ask' && !forceNew && dupDecisionRaw !== 'reuse';
  const explicitTarget = String(merged.targetTaskId || '').trim();
  let chosen = null;
  if (!forceNew) {
    if (explicitTarget) {
      try { chosen = chooseReuseCandidate(exactCandidates, { targetTaskId: explicitTarget }); }
      catch (e) {
        if (e && e.code === 'invalid-target-task') return invalidToolResponse('invalid-target-task', { agentId, detail: String((e && e.message) || e) });
        throw e;
      }
      if (!chosen) return invalidToolResponse('invalid-target-task', { agentId, detail: 'targetTaskId 不在本次 exact 候选' });
    } else if (!wantAsk) {
      chosen = chooseReuseCandidate(exactCandidates, {});
    }
  }
  const createNewTask = async ({ pendingDecision = false, duplicateOf = '', candidatesForDecision = [] } = {}) => {
    let promptId = String(merged.promptId || '').trim() || undefined;
    if (promptId) {
      const existing = findTaskByPrompt(promptId, agentId);
      if (existing && existing.requestHash && existing.requestHash !== requestHash) {
        promptId = (promptId + '-r' + Date.now().toString(36)).slice(0, 64);
        addRepair('promptId', 'conflict-reassigned', promptId);
      }
    }
    const task = await createTask({
      taskId: newTaskId(), agentId, requestedAgentId: String(merged.requestedAgentId || requestedAgentId || ''),
      root: normalizeRootDir(ROOT),
      kind, version: ctx.version, batch: ctx.batch, title: String(merged.title || ''),
      prompt: String(merged.prompt || ''), instruction: String(merged.instruction || ''),
      files: Array.isArray(merged.files) ? merged.files : [],
      requestFiles: filesMeta.map(({ name, size, sha256 }) => ({ name, size, sha256 })),
      inputRepairs: repairs, requestHash,
      priority, hardTimeoutSec, timeoutSec, allowExternal: !!merged.allowExternal, isolate: !!merged.isolate,
      duplicateOf: String(duplicateOf || ''),
      duplicatePolicy: pendingDecision ? 'ask' : (dupPolicyRaw === 'new' ? 'new' : 'reuse'),
      duplicateCandidates: (candidatesForDecision || []).slice(0, 10).map((t) => ({ taskId: String(t.taskId || ''), relation: t.relation || 'exact' })),
      targetTaskId: String(merged.targetTaskId || ''),
      doneRequested: !!merged.done,
      status: 'queued', phase: pendingDecision ? 'awaiting-duplicate-decision' : 'received',
      promptId, attempt: Number(merged.attempt || 1), reason: '',
      providerId: providerProfile.providerId,
      providerModel: providerProfile.model,
      providerThinking: providerProfile.thinking,
      providerWorkMode: providerProfile.workMode,
      memoryPolicy: providerProfile.memoryPolicy,
      providerPlan,
      providerConfigSnapshot,
      attemptId: 'att-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8),
      epoch: 1,
      imageBlockPolicy: providerPlan ? providerPlan.imageBlockPolicy : null,
    });
    const diag = await writeTaskDiagnostic(task, 'duplicate-detected', {
      decision: pendingDecision ? 'duplicate-ask' : (duplicateOf ? 'duplicate-new' : 'no-duplicate'),
      page: { baseline: { user: 0, assistant: 0 } },
    }).catch(() => '');
    auditLog({ action: 'duplicate-detected', taskId: task.taskId, agentId, kind, duplicateOf: duplicateOf || '', candidates: (candidatesForDecision || []).map((t) => t.taskId).slice(0, 5), requestHash: requestHash.slice(0, 23) });
    if (diag) await updateTask(task.taskId, { diagnostics: { lastDiagId: diag } }).catch(() => {});
    return task;
  };
  const applyDoneIfRequested = async (t) => {
    if (!merged.done) return;
    try {
      const r = await requestDone(t.taskId, true);
      if (r && r.needsDone) await claimAndApplyDone(t);
    } catch { /* ignore */ }
  };
  const startNewAndRespond = async (task, extra = {}, { launch = true } = {}) => {
    if (launch) launchTaskRecorded(task);
    if (merged.async === true) {
      return { ...taskWaitResponse(task, { terminal: false, timedOut: true, waitedSec: 0 }), ...extra };
    }
    return waitAndRespond(task, timeoutSec, extra);
  };
  // 1) 显式新建 / force（跳过复用，记录 duplicateOf 指向旧候选）
  if (forceNew) {
    const dupOf = usableForAsk[0] ? String(usableForAsk[0].taskId) : (exactCandidates[0] ? String(exactCandidates[0].taskId) : '');
    const task = await createNewTask({ duplicateOf: dupOf, candidatesForDecision: candidatesAll });
    const extra = { ...(dupOf ? { duplicateOf: dupOf } : {}), ...(summaries.length ? { candidates: summaries } : {}), duplicateDecision: dupDecisionRaw || (dupPolicyRaw === 'new' ? 'new' : undefined) };
    return startNewAndRespond(task, extra);
  }
  // 2) duplicatePolicy=ask 且命中可询问候选：持久化待决策任务（同 taskId 后续由 glm_decide_duplicate 决议）
  if (wantAsk) {
    if (usableForAsk.length > 0) {
      const dupOf = String(usableForAsk[0].taskId);
      const task = await createNewTask({ pendingDecision: true, duplicateOf: dupOf, candidatesForDecision: candidatesAll });
      return {
        ok: true, accepted: true, pending: true, duplicate: true, decisionRequired: true, duplicatePolicy: 'ask', taskId: task.taskId,
        status: 'queued', phase: 'awaiting-duplicate-decision', result: null, candidates: summaries,
        nextAction: '调用 glm_decide_duplicate({taskId, duplicateDecision:"reuse"|"new"}) 决议，无需重发原文/附件',
      };
    }
    // 无重复候选：正常新建执行
    const task = await createNewTask({ candidatesForDecision: [] });
    return startNewAndRespond(task, { decisionRequired: false });
  }
  // 3) 可复用候选：挂接/复用，不新建、不重复发送
  if (chosen) {
    const dupQueued = exactCandidates.filter((t) => String(t.taskId) !== String(chosen.taskId) && normalizeTaskStatus(t.status) === 'queued' && String(t.phase || '') !== 'awaiting-duplicate-decision');
    for (const dup of dupQueued) {
      try { await updateTask(dup.taskId, { status: 'canceled', phase: 'canceled', reason: 'duplicate-merged', mergedInto: String(chosen.taskId), errorCode: 'duplicate-merged', result: '' }); } catch { /* ignore */ }
    }
    if (dupQueued.length) auditLog({ action: 'duplicate-merged', taskId: chosen.taskId, mergedTaskIds: dupQueued.map((d) => d.taskId), agentId: chosen.agentId });
    await applyDoneIfRequested(chosen);
    const reuseExtra = { duplicate: true, reusedTaskId: String(chosen.taskId), candidates: summaries };
    // 0.10.1：命中 blocked 候选立即返回结构化摘要（不进入 waitAndRespond 挂起）；exhausted 且未发送 → 原子重武装。
    if (normalizeTaskStatus(chosen.status) === 'blocked') {
      const cur = getTask(chosen.taskId) || chosen;
      if (normalizeTaskStatus(cur.status) !== 'blocked') {
        // 已被别处恢复：返回真实状态（不再硬编码 blocked:true）。
        const tnow = isTerminalTask(cur);
        return { ...taskWaitResponse(cur, { terminal: tnow, timedOut: false, waitedSec: 0 }), ...reuseExtra, duplicate: true, reusedTaskId: cur.taskId, blocked: false, recovering: !tnow, recoveryRequested: true, retryAfterSec: 0 };
      }
      const ev = hasSentEvidence(cur);
      const ar = normalizeAutoRecovery(cur.autoRecovery);
      if (ar.exhausted && ev.state === 'unsent') {
        // 原子重武装：重武装后的账本随 CAS 一并写入（CAS 失败不预先改账本）。
        const rearmedAr = rearmForUser(ar, Date.now());
        const tr = await transitionTask(cur.taskId, {
          from: { status: 'blocked', phase: cur.phase, errorCode: cur.errorCode || '', updatedAt: cur.updatedAt },
          to: { status: 'queued', phase: 'queued', reason: 'rearmed-on-reorder', errorCode: '', error: '', nextAction: '', retryAttempts: 0, autoRecovery: rearmedAr, eligibleAt: new Date().toISOString() },
          reason: 'rearmed-on-reorder',
        });
        if (tr.ok) {
          auditLog({ action: 'recovery-rearmed', taskId: cur.taskId, agentId, source: 'runTool' });
          launchRecordedTask(tr.task); kickBlockedProbe(cur.taskId);
          return { ...taskWaitResponse(tr.task, { terminal: false, timedOut: false, waitedSec: 0 }), ...reuseExtra, duplicate: true, reusedTaskId: cur.taskId, blocked: false, recoveryRequested: true, rearmed: true };
        }
        const cur2 = getTask(cur.taskId) || cur;
        const st2 = normalizeTaskStatus(cur2.status);
        if (st2 !== 'blocked') return { ...taskWaitResponse(cur2, { terminal: isTerminalTask(cur2), timedOut: false, waitedSec: 0 }), ...reuseExtra, duplicate: true, reusedTaskId: cur.taskId, blocked: false, recovering: !isTerminalTask(cur2), recoveryRequested: true, rearmed: false };
      }
      const kicked = kickBlockedProbe(cur.taskId);
      const cur2 = getTask(cur.taskId) || cur;
      const st2 = normalizeTaskStatus(cur2.status);
      if (st2 !== 'blocked') {
        return { ...taskWaitResponse(cur2, { terminal: isTerminalTask(cur2), timedOut: false, waitedSec: 0 }), ...reuseExtra, duplicate: true, reusedTaskId: cur.taskId, blocked: false, recovering: !isTerminalTask(cur2), recoveryRequested: kicked, retryAfterSec: 0 };
      }
      const code = normalizeLegacyErrorCode(cur2.errorCode || cur2.reason || '');
      const nextAction = ev.state === 'uncertain' || cur2.resumeUncertain === true
        ? '取消该任务后重新下单，或传 duplicatePolicy:"new" 强制新建'
        : (cur2.nextAction || '阻塞处理中；已请求自动恢复，可稍后 glm_status/glm_wait 查看');
      return {
        ...taskWaitResponse(cur2, { terminal: false, timedOut: false, waitedSec: 0 }),
        ...reuseExtra, duplicate: true, reusedTaskId: cur.taskId, blocked: true, blockedReason: code,
        recoveryRequested: kicked, retryAfterSec: retryAfterSecOf(cur2), nextAction,
      };
    }
    if (isTerminalTask(chosen) && normalizeTaskStatus(chosen.status) === 'done' && String(chosen.result || '').trim()) {
      try { await markTaskDelivered(chosen.taskId, 'reuse'); } catch { /* ignore */ }
      return finalTaskResponse(getTask(chosen.taskId) || chosen, { ...reuseExtra, reused: true });
    }
    if (merged.async === true) {
      return { ...taskWaitResponse(chosen, { terminal: false, timedOut: true, waitedSec: 0 }), ...reuseExtra, reused: false, attached: true };
    }
    const resp = await waitAndRespond(chosen, timeoutSec, { ...reuseExtra, attached: true });
    return { ...resp, reused: normalizeTaskStatus(resp.status) === 'done' && String(resp.result || '').trim() ? true : false };
  }
  // 显式 reuse 但无任何可复用 exact 候选
  if (dupDecisionRaw === 'reuse') {
    return invalidToolResponse('candidate-unavailable', { agentId, candidates: summaries, detail: '没有可复用的 exact 候选；改用 duplicateDecision:"new" 或重新提交' });
  }
  // 4) 仅不可复用终态候选（组4）或无可复用候选：自动新建（duplicateOf 指向旧候选）
  const fallbackOld = exactCandidates.find((t) => normalizeTaskStatus(t.status) !== 'queued' && String(t.phase || '') !== 'awaiting-duplicate-decision') || null;
  const duplicateOf = fallbackOld ? String(fallbackOld.taskId) : '';
  const task = await createNewTask({ duplicateOf, candidatesForDecision: candidatesAll });
  const extra = {
    ...(duplicateOf ? { duplicate: true, duplicateOf } : {}),
    ...(summaries.length ? { candidates: summaries } : {}),
  };
  return startNewAndRespond(task, extra);
}

async function runToolLegacy(agentId, name, args) {
  // 0.8.10-fixed-v4：评审固定会话；requestedAgentId 只作审计，不决定 conversationId。
  if (String(agentId || '').trim().startsWith('__')) return invalidToolResponse('invalid-agent', { detail: 'agentId 以 __ 开头为保留命名空间（探测页专用）' });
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
  if (String(agentId || '').trim().startsWith('__')) return invalidToolResponse('invalid-agent', { detail: 'agentId 以 __ 开头为保留命名空间' });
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
    // 0.11.2：同 agent/version/title 且内容一致的 review 仍有未终态任务时挂接复用，不再造重影任务（force/显式 duplicate new 可绕过）。
    if (!merged.force && merged.duplicateDecision !== 'new' && merged.duplicatePolicy !== 'new') {
      try {
        const patch0 = await buildPatch(undefined);
        const attachTask = pickAttachableReviewTask(readTasks().tasks || {}, {
          ...patch0,
          agentId: String(patch0.agentId || agentId),
          version: String(patch0.version || ctx.version),
        });
        if (attachTask) return { task: attachTask, dedup: 'active' };
      } catch { /* ignore attach probe */ }
    }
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
  const liveForElig = getTask(tid) || task;
  if (!force) {
    const elig = Date.parse(liveForElig.eligibleAt || '') || 0;
    if (elig && elig > Date.now()) return false;
  }
  RECOVER_COLLECTOR_LAST.set(tid, Date.now());
  RECOVER_COLLECTING.add(tid);
  LOCAL_TASKS.add(tid);
  const q = enqueue(task.agentId, async () => {
    const hooks = (recoverCollectorHooks && typeof recoverCollectorHooks === 'object') ? recoverCollectorHooks : {};
    const waitFn = typeof hooks.waitForReply === 'function' ? hooks.waitForReply : null;
    const regenFn = typeof hooks.regenerateLastAnswer === 'function' ? hooks.regenerateLastAnswer : regenerateLastAnswer;
    const recoverPageFn = typeof hooks.recoverTaskPage === 'function' ? hooks.recoverTaskPage : recoverTaskPage;
    const sleepFn = typeof hooks.sleep === 'function' ? hooks.sleep : sleep;
    const maxRegen = typeof hooks.maxStoppedRegen === 'number' ? Math.max(0, Math.floor(hooks.maxStoppedRegen)) : maxStoppedRegen();
    const roundWaitSec = typeof hooks.roundWaitSec === 'number' ? Math.max(1, Number(hooks.roundWaitSec) || 120) : 120;
    let gateHeld = false;
    let stopHeartbeat = () => {};
    const dropGate = () => { if (gateHeld) { try { taskGate.release(); } catch { /* ignore */ } gateHeld = false; } };
    const takeGate = async () => {
      const got = await acquireGateForRecover();
      if (!got) return false;
      gateHeld = true;
      return true;
    };
    try {
      if (typeof hooks.run === 'function') {
        await hooks.run(task);
        return;
      }
      stopHeartbeat = startTaskHeartbeat(tid);
      const cid = taskCid(task);
      if (!cid) {
        await markResumeUncertainAtomic(tid, { reason: 'recover-cid-missing' }).catch(() => {});
        return;
      }
      const lb = taskBaselineOf(task);
      // collector 属恢复等待：允许去抖确证停止（无 generating/增长历史证据时，新增回答已停止且文本稳定亦可判定并重生成）。
      const baseline = { beforeUsers: lb.users, beforeAnswers: lb.answers, promptText: String(task.prompt || task.instruction || ''), stoppedDebounce: true };
      const overallEnd = Date.now() + 30 * 60 * 1000; // 观察窗口上限；每轮 ≤120s 并在轮间释放并发闸门
      let ws = '';
      if (!(await takeGate())) {
        const curG = getTask(tid) || task;
        await updateTask(tid, { monitor: { ...(curG.monitor || {}), lastRecoverError: 'gate-timeout' } }).catch(() => {});
        await markRecoverWaitAtomic(tid, { reason: 'recover-gate-timeout', errorCode: 'recover-timeout', recoveryAction: 'recover-wait', eligibleAt: new Date(Date.now() + 15000).toISOString() }).catch(() => {});
        return;
      }
      try {
        const initialPage = await recoverPageFn(getTask(tid) || task, { reason: 'collector' });
        if (!initialPage || !initialPage.webSocketDebuggerUrl) {
          const d0 = await writeTaskDiagnostic({ ...task, taskId: tid }, 'page-recovery-failed', { errorCode: 'page-recovery-required', decision: 'retry', recoveryAction: 'recover-wait' }).catch(() => '');
          await markRecoverWaitAtomic(tid, { reason: 'page-recover-failed', errorCode: 'page-recovery-required', recoveryAction: 'recover-wait', diagId: d0, eligibleAt: new Date(Date.now() + 15000).toISOString() }).catch(() => {});
          return;
        }
        ws = initialPage.webSocketDebuggerUrl;
      } finally {
        dropGate();
      }
      while (Date.now() < overallEnd) {
        const cur = getTask(tid) || task;
        if (isTerminalTask(cur) || normalizeTaskStatus(cur.status) === 'blocked') return;
        if (!(await takeGate())) {
          const curG = getTask(tid) || cur;
          await updateTask(tid, { monitor: { ...(curG.monitor || {}), lastRecoverError: 'gate-timeout' } }).catch(() => {});
          await markRecoverWaitAtomic(tid, { reason: 'recover-gate-timeout', errorCode: 'recover-timeout', recoveryAction: 'recover-wait', eligibleAt: new Date(Date.now() + 15000).toISOString() }).catch(() => {});
          return;
        }
        let sleepMs = 0;
        try {
          try {
            const reply = await (waitFn ? waitFn(ws, baseline, roundWaitSec, cid) : waitForReply(ws, baseline, roundWaitSec, cid));
            if (reply && reply.ok && String(reply.text || '').trim()) {
              const fin = await finalizeAndDone(tid, String(reply.text), 'resume-collect');
              if (fin && fin.ok) {
                await updateTask(tid, { resultMeta: { ...(cur.resultMeta || {}), elapsedSec: Number(reply.elapsedSec) || 0, url: String(reply.page && reply.page.url || cur.resultMeta && cur.resultMeta.url || ''), model: String(reply.page && reply.page.modelText || '') }, conversationId: cur.conversationId || cid })
                  .catch(() => {});
              }
              return;
            }
          } catch (e) {
            const code = String((e && (e.code || e.errorCode)) || '');
            const msg = String((e && e.message) || e || '');
            if (code === 'page-user-interference' || /page-user-interference/.test(msg)) {
              const d = await writeTaskDiagnostic({ ...cur, taskId: tid }, 'page-user-interference', { errorCode: 'page-user-interference', decision: 'blocked', recoveryAction: 'blocked-probe', page: (e && e.page) || {}, nextAction: '检查该会话页面：请撤销页面中的额外用户消息，或调用 glm_cancel 取消后重新提交' }).catch(() => '');
              await markTaskBlocked(tid, 'blocked_page-interference', { reason: 'page-user-interference', errorCode: 'page-user-interference', diagId: d, nextAction: '检查该会话页面：请撤销页面中的额外用户消息，或调用 glm_cancel 取消后重新提交' }).catch(() => {});
              return;
            }
            if (code === 'login-required' || /登录已失效|未登录/.test(msg)) {
              const d = await writeTaskDiagnostic({ ...cur, taskId: tid }, 'login-required', { errorCode: 'login-required', decision: 'blocked', recoveryAction: 'blocked-probe', page: (e && e.page) || {} }).catch(() => '');
              await markTaskBlocked(tid, 'blocked_login', { reason: 'login-required', errorCode: 'login-required', diagId: d, nextAction: '请用户本人在 Chrome 中登录 chatglm.cn 后等待自动恢复（不丢任务）' }).catch(() => {});
              return;
            }
            if (code === 'model-paused' || /model-paused/.test(msg)) {
              const d = await writeTaskDiagnostic({ ...cur, taskId: tid }, 'model-paused', { errorCode: 'model-paused', decision: 'blocked', recoveryAction: 'blocked-probe', page: (e && e.page) || {} }).catch(() => '');
              await markTaskBlocked(tid, 'blocked_model', { reason: 'model-paused', errorCode: 'model-paused', diagId: d, nextAction: '模型三档均不可用（GLM-5.4 深度 → GLM-5.3 极致 → GLM-5.3-Flash 极致）；任务已暂停 5 分钟并通知委托方：请等待恢复或调用 glm_cancel 取消' }).catch(() => {});
              return;
            }
            if (/切换 GLM-5\.(4|3) (深度|极致) 失败|no-glm54|no-model-row|no-tier-sub-row|tier-verify-failed|model-unavailable/.test(msg)) {
              const d = await writeTaskDiagnostic({ ...cur, taskId: tid }, 'model-blocked', { errorCode: 'model-unavailable', decision: 'blocked', recoveryAction: 'blocked-probe', page: (e && e.page) || {} }).catch(() => '');
              await markTaskBlocked(tid, 'blocked_model', { reason: 'model-unavailable', errorCode: 'model-unavailable', diagId: d, nextAction: '请确认页面模型可用（GLM-5.4 深度 / GLM-5.3 极致 / GLM-5.3-Flash 极致）；恢复后自动继续' }).catch(() => {});
              return;
            }
            const stoppedLike = code === 'answer-stopped-real' || /回复已停止|answer-stopped/.test(msg)
              || (code === 'reply-timeout' && (e.phase === 'stopped' || !!(e.page && e.page.stopped)));
            if (stoppedLike) {
              // 0.11.6：恢复后首遇停止态走重生成（B-01）；否则经来源矩阵（B-02 selfActionLog）判定：recover→重生成，suspend→挂起
              const cs0 = getTask(tid) || cur;
              const prevRegen0 = Math.max(0, Number(cs0.regenCount || 0));
              const dec0 = resolveStopDecision(cs0);
              if ((cs0.resumedFromSuspend === true && prevRegen0 < maxRegen) || dec0.action === 'recover') {
                if (dec0.action === 'recover') { try { auditLog({ action: 'answer-stopped-self-action-recover', taskId: tid, agentId: cs0.agentId || '', selfHit: dec0.selfHit === true }); } catch { /* ignore */ } }
                await updateTask(tid, { resumedFromSuspend: false }).catch(() => {});
              } else {
                await suspendTaskEv(tid, { reason: dec0.suspendReason || 'user-cancel', nextAction: '用户已停止/取消回答，任务已挂起；再次发起同任务（同 agent+kind+requestHash）或 glm_wait({taskId, resume:true}) 继续', cancelSource: dec0.cancelSource || 'user', cancelEvidence: dec0.cancelEvidence || 'inferred' }).catch(() => {});
                try { auditLog({ action: 'answer-stopped-suspended', taskId: tid, agentId: cs0.agentId || '', errorCode: String(code || 'answer-stopped'), decision: dec0 }); } catch { /* ignore */ }
                return;
              }
              const curNow = getTask(tid) || cur;
              const prevRegen = Math.max(0, Number(curNow.regenCount || 0));
              if (prevRegen >= maxRegen) {
                const dLim = await writeTaskDiagnostic({ ...curNow, taskId: tid }, 'answer-stopped-limit', { errorCode: 'answer-stopped', decision: 'blocked', recoveryAction: 'blocked-probe', page: (e && e.page) || {}, detail: 'regenCount=' + prevRegen }).catch(() => '');
                await markTaskBlocked(tid, 'blocked_runtime', { reason: 'answer-stopped-limit', errorCode: 'answer-stopped', diagId: dLim, recoveryAction: 'blocked-probe', nextAction: ANSWER_STOPPED_LIMIT_NEXT }).catch(() => {});
                return;
              }
              const nextRegen = prevRegen + 1;
              const d = await writeTaskDiagnostic({ ...curNow, taskId: tid }, 'reply-stopped-detected', { errorCode: 'answer-stopped-real', decision: 'confirmed-stopped', recoveryAction: 'regenerate', page: (e && e.page) || {}, detail: 'regenAttempt=' + nextRegen }).catch(() => '');
              let rg = { ok: false };
              try { rg = await regenFn(ws, { beforeAnswers: lb.answers }, cid); } catch { /* ignore */ }
              await updateTask(tid, {
                diagnostics: { ...(curNow.diagnostics || {}), lastDiagId: d || (curNow.diagnostics && curNow.diagnostics.lastDiagId) || '' },
                lastRecoveryAction: 'regenerate', retryAttempts: Number(curNow.retryAttempts || 0) + 1, regenCount: nextRegen,
                errorCode: 'answer-stopped-real', phase: 'recovering_page', eligibleAt: new Date().toISOString(),
              }).catch(() => {});
              if (!rg || !rg.ok) {
                try {
                  const np = await recoverPageFn(getTask(tid) || curNow, { reason: 'collector' });
                  if (np && np.webSocketDebuggerUrl) ws = np.webSocketDebuggerUrl;
                } catch { /* ignore */ }
              } else {
                auditLog({ action: 'answer-regenerate-clicked', agentId: curNow.agentId, taskId: tid, regenAttempt: nextRegen, targetIndex: rg.targetIndex });
              }
              sleepMs = Math.min(8000, 1000 * Math.pow(2, Math.min(3, Math.max(0, nextRegen - 1))));
            } else {
              if (code === 'conversation-deleted') {
                try { await rebindTaskAfterConversationLost(getTask(tid) || cur, { where: 'collector' }); } catch { /* ignore */ }
                return;
              }
              // reply-timeout / 页面丢失 / 漂移 / CDP 抖动：按 cid 重开继续等待，不重发、不判死；轮次上限后延长退避。
              const prevRounds = Math.max(0, Number((getTask(tid) || cur).collectorRounds || 0));
              const rounds = prevRounds + 1;
              try {
                const np = await recoverPageFn(getTask(tid) || cur, { reason: 'collector' });
                if (np && np.webSocketDebuggerUrl) ws = np.webSocketDebuggerUrl;
              } catch { /* ignore */ }
              { const curNow2 = getTask(tid) || cur; if (isTerminalTask(curNow2) || normalizeTaskStatus(curNow2.status) === 'blocked') return; }
              sleepMs = rounds <= 6
                ? Math.min(15000, 1000 * Math.max(1, Math.min(5, rounds)))
                : Math.min(120000, 15000 * Math.pow(2, Math.min(3, rounds - 6)));
              const patch = { collectorRounds: rounds, eligibleAt: new Date(Date.now() + sleepMs).toISOString() };
              if (rounds === 1 || rounds % 5 === 0) {
                const dR = await writeTaskDiagnostic({ ...(getTask(tid) || cur), taskId: tid }, 'recover-wait-retry', { errorCode: code || 'reply-timeout', decision: 'recover', recoveryAction: 'recover-wait', page: (e && e.page) || {}, detail: 'round=' + rounds }).catch(() => '');
                const curD = getTask(tid) || cur;
                patch.diagnostics = { ...(curD.diagnostics || {}), lastDiagId: dR || (curD.diagnostics && curD.diagnostics.lastDiagId) || '' };
              }
              await updateTask(tid, patch).catch(() => {});
            }
          }
        } finally {
          dropGate();
        }
        if (sleepMs > 0) await sleepFn(sleepMs);
      }
      const lastTask = getTask(tid) || task;
      if (!isTerminalTask(lastTask) && normalizeTaskStatus(lastTask.status) !== 'blocked') {
        const rounds = Math.max(0, Number(lastTask.collectorRounds || 0));
        const backoffMs = Math.min(120000, 15000 * Math.pow(2, Math.min(3, Math.max(0, rounds - 6))));
        await updateTask(tid, { status: 'running', phase: 'recover-wait', reason: 'recover-timeout', errorCode: 'recover-timeout', eligibleAt: new Date(Date.now() + backoffMs).toISOString(), lastRecoveryAction: 'recover-wait' }).catch(() => {});
      }
    } catch (e) {
      auditLog({ action: 'recover-collector-error', taskId: tid, error: String((e && e.message) || e).slice(0, 180) });
      const cur = getTask(tid) || task;
      if (!isTerminalTask(cur) && normalizeTaskStatus(cur.status) !== 'blocked') {
        await updateTask(tid, { status: 'running', phase: 'recover-wait', reason: 'recover-collector-error', errorCode: 'recover-timeout', eligibleAt: new Date(Date.now() + 15000).toISOString(), lastRecoveryAction: 'recover-wait' }).catch(() => {});
      }
    } finally {
      stopHeartbeat();
      dropGate();
      LOCAL_TASKS.delete(tid);
      RECOVER_COLLECTING.delete(tid);
    }
  });
  q.catch(() => {});
  return true;
}
// 0.10.1：重启/周期恢复统一入口——queued/retrying 交由 worker；已发送有 cid 的 running 转 recover-wait 收集（不重发）；
// 发送中无法确认的任务进入 blocked_runtime/resume-uncertain；不把可恢复任务判死，也不丢记录。
let RESUMING = false;
async function resumeOrphanedTasksInner({ boot = false } = {}) {
  const nowIso = new Date().toISOString();
  const resumed = [];
  const abandoned = [];
  const tasks = Object.values(readTasks().tasks || {});
  for (const t of tasks) {
    if (!t || isTerminalTask(t)) continue;
    const st = normalizeTaskStatus(t.status);
    const phase = String(t.phase || '');
    if (st === 'queued') {
      if (phase === 'awaiting-duplicate-decision') continue;
      if (LOCAL_TASKS.has(t.taskId)) continue;
      const oldEnough = (boot || taskAgeSec(t) > 60);
      if (!(oldEnough || t.reason === 'interrupted' || t.reason === 'retry' || t.reason === 'queue-wait' || t.resumePhase)) continue;
      const resumePhase = String(t.resumePhase || '');
      if (resumePhase && /sending|sent|generat|wait|monitor|recover/i.test(resumePhase)) {
        // 0.10.2 P1-1：统一按 hasSentEvidence 三路分流（sent+有 cid→collector；unsent→重排；其余→resume-uncertain）。
        const evQ = hasSentEvidence(t);
        if (evQ.state === 'sent' && taskCid(t)) {
          clearRecoverPendingAllocation(t);
          try { releaseWrite(t.agentId); } catch { /* ignore */ }
          const updatedQ = await updateTask(t.taskId, { status: 'running', phase: 'recover-wait', reason: 'interrupted', lease: null, resumePhase, eligibleAt: nowIso }, { recovery: true }).catch(() => null);
          if (updatedQ) {
            try { auditLog({ action: 'resume-collect', taskId: t.taskId, agentId: t.agentId, cid: taskCid(t), resumePhase }); } catch { /* ignore */ }
            startRecoverCollector(getTask(t.taskId) || updatedQ);
            resumed.push(t.taskId);
          }
        } else if (evQ.state === 'unsent') {
          try { releaseWrite(t.agentId); } catch { /* ignore */ }
          const uq = await updateTask(t.taskId, { resumePhase: '', reason: 'retry' }, { recovery: true }).catch(() => null);
          if (launchRecordedTask(getTask(t.taskId) || uq || t)) resumed.push(t.taskId);
        } else {
          await markResumeUncertainAtomic(t.taskId, { reason: 'resume-uncertain' }).catch(() => {});
          abandoned.push(t.taskId);
        }
        continue;
      }
      try { releaseWrite(t.agentId); } catch { /* ignore */ }
      if (launchRecordedTask(t)) resumed.push(t.taskId);
      continue;
    }
    if (st === 'running') {
      if (LOCAL_TASKS.has(t.taskId) || RECOVER_COLLECTING.has(t.taskId)) continue;
      if (/^recover-wait$/i.test(phase)) {
        if (taskCid(t)) {
          const elig = Date.parse(t.eligibleAt || '') || 0;
          if (elig && elig > Date.now()) continue;
          clearRecoverPendingAllocation(t);
          try { releaseWrite(t.agentId); } catch { /* ignore */ }
          if (startRecoverCollector(t)) resumed.push(t.taskId);
        }
        continue;
      }
      if (phase === 'retrying') {
        const elig = Date.parse(t.eligibleAt || '') || 0;
        if (elig && elig > Date.now()) continue;
        if (launchRecordedTask(t)) resumed.push(t.taskId);
        continue;
      }
      if (heartbeatAgeSec(t) <= 60) continue;
      // 0.10.2 P1-1：统一按 hasSentEvidence 三路分流（sent+有 cid→collector；unsent（含 sending/uploading/page-wait 无标记）→重排；其余→resume-uncertain）。
      const evR = hasSentEvidence(t);
      if (evR.state === 'sent' && taskCid(t)) {
        clearRecoverPendingAllocation(t);
        const updated = await updateTask(t.taskId, { status: 'running', phase: 'recover-wait', reason: 'interrupted', resumePhase: phase, lease: null }, { recovery: true }).catch(() => null);
        if (updated) {
          try { auditLog({ action: 'resume-collect', taskId: t.taskId, agentId: t.agentId, cid: taskCid(t), resumePhase: phase }); } catch { /* ignore */ }
          startRecoverCollector(getTask(t.taskId) || updated);
          resumed.push(t.taskId);
        }
      } else if (evR.state === 'unsent') {
        const updated = await updateTask(t.taskId, { status: 'queued', phase: 'queued', reason: 'interrupted', resumePhase: '', lease: null }, { recovery: true }).catch(() => null);
        if (updated && launchRecordedTask(updated)) resumed.push(t.taskId);
      } else {
        await markResumeUncertainAtomic(t.taskId, { reason: 'resume-uncertain' }).catch(() => {});
        abandoned.push(t.taskId);
      }
      continue;
    }
    // blocked：保留任务，等待轻量探测/恢复或用户 glm_cancel；不判死。
  }
  return { resumed, abandoned };
}

// 调度器 blocked 轻量探测：每 15s 只读探测；恢复条件满足时把任务交回 recover-wait/worker（不丢任务、不删消息）。
export async function probeBlockedTasksForScheduler(task, { cfg = null, force = false } = {}) {
  if (!task || !task.taskId) return { action: 'none' };
  const cur = getTask(task.taskId) || task;
  if (normalizeTaskStatus(cur.status) !== 'blocked') return { action: 'none' };
  const phase = String(cur.phase || '');
  const now = Date.now();
  const c = cfg || readSchedulerConfig();
  const memo = PROBE_MEM.get(cur.taskId) || { lastProbeAt: 0 };
  const probeMs = Math.max(1000, (Number(c.pageInterferenceProbeSec) || 15) * 1000);
  if (!force && memo.lastProbeAt && now - memo.lastProbeAt < probeMs) return { action: 'none' };
  memo.lastProbeAt = now; PROBE_MEM.set(cur.taskId, memo);
  if (PROBE_MEM.size > 500) { for (const k of PROBE_MEM.keys()) { if (PROBE_MEM.size <= 300) break; PROBE_MEM.delete(k); } }
  PROBE_MEM_LAST.at = new Date(now).toISOString();
  let errCur = normalizeLegacyErrorCode(cur.errorCode || cur.reason || '');
  const testProbeMode = !!(recoverTestHooks && (typeof recoverTestHooks.probeBlockedPage === 'function' || typeof recoverTestHooks.probeBlockedStatus === 'function'));
  // chrome 类 blocked_runtime：先 ensure（复用路径会检测 Chrome 新代际并 external 重置 totalCount）；即使任务已耗尽/已 flapping 也要观察代际变化。
  if (phase === 'blocked_runtime' && !testProbeMode && (recoveryClass(errCur) === 'chrome' || cur.errorCode === 'recovery-flapping')) {
    try { await ensureChromeForWork('probe'); } catch { /* ignore */ }
    const fresh = getTask(cur.taskId);
    if (fresh) {
      if (fresh.autoRecovery) cur.autoRecovery = fresh.autoRecovery;
      if (fresh.errorCode) { cur.errorCode = fresh.errorCode; errCur = normalizeLegacyErrorCode(fresh.errorCode); }
      if (fresh.reason) cur.reason = fresh.reason;
      if (fresh.nextAction !== undefined) cur.nextAction = fresh.nextAction;
      if (fresh.status && fresh.status !== 'blocked') return { action: 'none' };
    }
  }
  if (phase === 'blocked_runtime' && (cur.resumeUncertain === true || errCur === 'resume-uncertain' || errCur === 'answer-stopped')) return { action: 'none' };
  if (phase === 'blocked_runtime' && String(cur.errorCode || '') === 'recovery-flapping') {
    // 仍处于 flapping（未被外部重置）：不自动恢复；flappingFrom 保存原始错误码，外部变化时 task-store 会恢复原码。
    return { action: 'none', flapping: true };
  }
  if (phase === 'blocked_runtime' && !recoveryClass(cur.errorCode || errCur)) return { action: 'none' };
  if (phase === 'blocked_runtime' && !canAutoRetry(cur, now)) {
    return { action: 'none', deferred: retryAfterSecOf(cur, now) > 0, retryAfterSec: retryAfterSecOf(cur, now), exhausted: !!(cur.autoRecovery && cur.autoRecovery.exhausted) };
  }
  const requeueAsCollector = async (detail) => {
    await writeTaskDiagnostic(cur, 'blocked-recovered', { errorCode: 'page-recovered', decision: 'recover', recoveryAction: 'recover-wait', detail }).catch(() => '');
    const curR = cur;
    const tr = await transitionTask(cur.taskId, {
      from: { status: 'blocked', phase: cur.phase, errorCode: cur.errorCode || '', updatedAt: curR.updatedAt },
      to: {
        status: 'running', phase: 'recover-wait', reason: 'blocked-recovered', errorCode: '', error: '', nextAction: '',
        eligibleAt: new Date().toISOString(), lastRecoveryAction: 'recover-wait', retryAttempts: 0,
        autoRecovery: autoRecoveryOnRecovered(cur.autoRecovery, now),
        progress: { ...(cur.progress && typeof cur.progress === 'object' ? cur.progress : {}), stage: 'recover-wait', updatedAt: new Date().toISOString() },
      },
      reason: 'blocked-probe-collector',
    });
    if (!tr.ok) return false;
    try { releaseWrite(cur.agentId); } catch { /* ignore */ }
    PROBE_MEM_LAST.recovered++;
    startRecoverCollector(getTask(cur.taskId) || tr.task, { force: true });
    return true;
  };
  const requeueAsWorker = async (detail) => {
    await writeTaskDiagnostic(cur, 'blocked-recovered', { errorCode: 'page-recovered', decision: 'recover', recoveryAction: 'requeue', detail }).catch(() => '');
    const tr = await transitionTask(cur.taskId, {
      from: { status: 'blocked', phase: cur.phase, errorCode: cur.errorCode || '', updatedAt: cur.updatedAt },
      to: {
        status: 'running', phase: 'retrying', reason: 'blocked-recovered', errorCode: '', error: '', nextAction: '',
        eligibleAt: new Date().toISOString(), lastRecoveryAction: 'requeue', retryAttempts: 0,
        autoRecovery: autoRecoveryOnRecovered(cur.autoRecovery, now),
        progress: { ...(cur.progress && typeof cur.progress === 'object' ? cur.progress : {}), stage: 'preparing', updatedAt: new Date().toISOString() },
      },
      reason: 'blocked-probe-requeue',
    });
    if (!tr.ok) return false;
    PROBE_MEM_LAST.recovered++;
    launchRecordedTask(getTask(cur.taskId) || tr.task);
    return true;
  };
  if (phase === 'blocked_runtime') {
    // 防抖动：同一任务 10 分钟内同一 requeue 键 ≥3 次 → recovery-flapping，停止自动恢复。
    const flap = detectFlapping(cur, 'blocked-probe-requeue', now);
  // P2-3：flapping 时保留原错误码与耗尽账本，便于外部状态变化重置后恢复（不是永久死状态）。
    if (flap.flapping) {
      await markTaskBlocked(cur.taskId, 'blocked_runtime', { reason: 'recovery-flapping', errorCode: 'recovery-flapping', nextAction: '自动恢复反复抖动，已停止自动重试；请检查环境后取消重新下单或等待外部状态变化' }).catch(() => {});
      await updateTask(cur.taskId, { flappingFrom: errCur, autoRecovery: flap.autoRecovery }).catch(() => {});
      return { action: 'flapping' };
    }
    const cls = recoveryClass(errCur);
    if (!cls) return { action: 'none' };
    if (!testProbeMode) {
      const en = await ensureChromeForWork('probe');
      if (!en.ok) return { action: 'none', chrome: en.errorCode || 'chrome-unavailable' };
    }
    const ev = hasSentEvidence(cur);
    if (ev.state === 'uncertain') {
      const dU = await writeTaskDiagnostic(cur, 'runtime-recovered-uncertain', { errorCode: 'resume-uncertain', decision: 'blocked', recoveryAction: 'blocked-probe', detail: 'evidence=uncertain' }).catch(() => '');
      await markResumeUncertainAtomic(cur.taskId, { reason: 'runtime-recovered-uncertain', diagId: dU }).catch(() => {});
      return { action: 'blocked-uncertain' };
    }
    const ok = (ev.state === 'sent' && taskCid(cur)) ? await requeueAsCollector('runtime-recovered') : await requeueAsWorker('runtime-recovered');
    PROBE_MEM_LAST.checked++;
    return ok ? { action: 'requeued' } : { action: 'recovery-skipped' };
  }
  if (phase === 'blocked_login' || phase === 'blocked_model') {
    if (!testProbeMode) {
      const en = await ensureChromeForWork('probe');
      if (!en.ok) return { action: 'none', chrome: en.errorCode || 'chrome-unavailable' };
    }
    let page = null;
    if (recoverTestHooks && typeof recoverTestHooks.probeBlockedPage === 'function') {
      try { page = await recoverTestHooks.probeBlockedPage(cur); } catch { page = null; }
    } else {
      // 0.10.1：探测页不依赖 agent 记录；只读 pageStatus，绝不在探测页切模型/发送。
      try { page = await getProbePage(); } catch { page = null; }
    }
    if (!page || !page.webSocketDebuggerUrl) {
      auditLog({ action: 'blocked-probe-result', taskId: cur.taskId, reason: 'no-probe-page' });
      return { action: 'none', reason: 'no-probe-page' };
    }
    let st = null;
    try {
      st = (recoverTestHooks && typeof recoverTestHooks.probeBlockedStatus === 'function')
        ? await recoverTestHooks.probeBlockedStatus(page)
        : await pageStatus({ wsUrl: page.webSocketDebuggerUrl });
    } catch { st = null; }
    if (!st) return { action: 'none' };
    PROBE_MEM_LAST.checked++;
    const logged = st.loginState === 'in' || st.loggedIn === true;
    const modelOk = /GLM-5\.4/.test(String(st.modelButton || '')) && /深度/.test(String(st.modelButton || ''));
    noteChromeLoginState(logged ? 'in' : String(st.loginState || 'out'));
    const wasLoginOk = memo.lastLoginOk;
    memo.lastLoginOk = logged;
    if (!logged) { memo.lastModelOk = false; return { action: 'none' }; }
    // 0.11.4 模型自动降级：三档耗尽后的暂停任务，5 分钟内不自动重排；到期后交给 worker 按当前档位再校验/尝试。
    if (phase === 'blocked_model' && cur.modelPauseUntil) {
      const until = Date.parse(String(cur.modelPauseUntil));
      if (Number.isFinite(until) && Date.now() < until) return { action: 'none', paused: true, pauseUntil: cur.modelPauseUntil };
      const done = await requeueAsWorker('model-pause-elapsed');
      return done ? { action: 'requeued', pauseElapsed: true } : { action: 'recovery-skipped' };
    }
    // 外部状态变化（登录 out→in / 模型恢复）→ 重置该任务 autoRecovery totalCount（P1-2）。
    if (wasLoginOk === false) {
      const re = await rearmTaskRecovery(cur.taskId, { external: true });
      if (re && re.autoRecovery) cur.autoRecovery = re.autoRecovery;
    }
    const wasModelOk = memo.lastModelOk;
    memo.lastModelOk = modelOk;
    if (modelOk && wasModelOk === false) {
      const re = await rearmTaskRecovery(cur.taskId, { external: true });
      if (re && re.autoRecovery) cur.autoRecovery = re.autoRecovery;
    }
    if (phase === 'blocked_model' && !modelOk) return { action: 'none', modelReady: false };
    if (phase === 'blocked_login' && !modelOk) {
      await markTaskBlocked(cur.taskId, 'blocked_model', { reason: 'model-unavailable', errorCode: 'model-unavailable', nextAction: '请确认页面可用 GLM-5.4 深度思考模型；恢复后自动继续' }).catch(() => {});
      return { action: 'blocked-model' };
    }
    // 登录 OK：blocked_login 需模型 OK；blocked_model 直接按发送证据分流回 worker（worker 发送前校验/尝试 ensureDeepModel 一次）。
    const ev = hasSentEvidence(cur);
    if (ev.state === 'sent') {
      if (taskCid(cur)) { await requeueAsCollector('login/model recovered'); return { action: 'requeued' }; }
      const dU = await writeTaskDiagnostic(cur, 'login-model-recovered-uncertain', { errorCode: 'resume-uncertain', decision: 'blocked', recoveryAction: 'blocked-probe', detail: 'sent-no-cid' }).catch(() => '');
      await markResumeUncertainAtomic(cur.taskId, { reason: 'login-model-recovered-uncertain', diagId: dU }).catch(() => {});
      return { action: 'blocked-uncertain' };
    }
    if (ev.state === 'unsent') {
      const done = await requeueAsWorker('login/model recovered');
      return done ? { action: 'requeued' } : { action: 'recovery-skipped' };
    }
    // 无法判断：隔离自评审允许重排并标注 legacy-unsent-inferred；非隔离保持 resume-uncertain。
    const isolated = cur.isolate === true || /^plugin-self-review-/.test(String(cur.agentId || ''));
    if (isolated) {
      const tr = await transitionTask(cur.taskId, {
        from: { status: 'blocked', phase: cur.phase },
        to: {
          status: 'running', phase: 'retrying', reason: 'legacy-unsent-inferred', errorCode: '', error: '', nextAction: '',
          eligibleAt: new Date().toISOString(), lastRecoveryAction: 'legacy-unsent-inferred', retryAttempts: 0,
          autoRecovery: autoRecoveryOnRecovered(cur.autoRecovery, now),
        },
        reason: 'legacy-unsent-inferred',
      });
      if (tr.ok) { launchRecordedTask(getTask(cur.taskId) || tr.task); return { action: 'requeued', inferred: true }; }
      return { action: 'recovery-skipped' };
    }
    const dU = await writeTaskDiagnostic(cur, 'login-model-recovered-uncertain', { errorCode: 'resume-uncertain', decision: 'blocked', recoveryAction: 'blocked-probe', detail: 'evidence=uncertain' }).catch(() => '');
    await markResumeUncertainAtomic(cur.taskId, { reason: 'login-model-recovered-uncertain', diagId: dU }).catch(() => {});
    return { action: 'blocked-uncertain' };
  }
  if (phase === 'blocked_page-interference') {
    let page = null;
    if (recoverTestHooks && typeof recoverTestHooks.probeBlockedPage === 'function') {
      try { page = await recoverTestHooks.probeBlockedPage(cur); } catch { page = null; }
    } else {
      try { page = await ensureAgentPage(cur.agentId, { create: false, readOnly: true }); } catch { page = null; }
    }
    const blockedAt = Date.parse(cur.blockedAt || cur.updatedAt || '') || now;
    let probe = null;
    if (page && page.webSocketDebuggerUrl) {
      const lb = taskBaselineOf(cur);
      probe = await probePageReply(page.webSocketDebuggerUrl, {
        baseline: { beforeUsers: lb.users, beforeAnswers: lb.answers }, expectedCid: taskCid(cur),
        promptText: String(cur.prompt || cur.instruction || ''),
      }).catch(() => null);
    }
    const cls = probe && probe.ok ? String(probe.classification || '') : '';
    if (['normal', 'answer-ready', 'duplicate-send-detected', 'answer-stopped'].includes(cls)) {
      await requeueAsCollector('interference-' + cls);
      return { action: 'recovered', classification: cls };
    }
    if (cls === 'page-user-interference' || !cls) {
      // 默认不自动重发：page-user-interference 的阻塞出口是用户撤销页面额外消息 / glm_cancel；
      // 仅显式配置 pageInterferenceFallbackResend:true 时启用一次性新会话重发，并使用独立审计字段。
      const fallbackEnabled = c.pageInterferenceFallbackResend === true;
      const fallbackMs = Math.max(1000, (Number(c.pageInterferenceFallbackSec) || 600) * 1000);
      const resends = Number(cur.interferenceResendCount || 0);
      if (fallbackEnabled && cls === 'page-user-interference' && now - blockedAt >= fallbackMs && resends < 1) {
        const lb = taskBaselineOf(cur);
        const d = await writeTaskDiagnostic(cur, 'page-user-interference-fallback', { errorCode: 'page-user-interference', decision: 'resend-new-session-once', recoveryAction: 'resend', detail: 'opt-in fallbackSec=' + Math.round((now - blockedAt) / 1000) }).catch(() => '');
        const entry = { at: new Date(now).toISOString(), reason: 'page-interference-fallback-config', confirmedBy: 'config:pageInterferenceFallbackResend', beforeBaseline: { userMsgBaseline: lb.users, assistantMsgBaseline: lb.answers }, afterBaseline: { userMsgBaseline: 0, assistantMsgBaseline: 0 }, diagId: d || '' };
        try { resetAgentForNewChat(cur.agentId, ''); } catch { /* best effort */ }
        try {
          await updateTask(cur.taskId, {
            status: 'running', phase: 'retrying', reason: 'page-interference-fallback', errorCode: 'page-user-interference',
            interferenceResendCount: resends + 1, interferenceResendHistory: [...(Array.isArray(cur.interferenceResendHistory) ? cur.interferenceResendHistory.slice(-49) : []), entry],
            latestBaseline: { userMsgBaseline: 0, assistantMsgBaseline: 0 }, userMsgBaseline: 0, assistantMsgBaseline: 0,
            conversationId: '', cid: '', resumePhase: '', resumeUncertain: false, eligibleAt: new Date(now).toISOString(), nextAction: '',
            lastRecoveryAction: 'resend', diagnostics: { ...(cur.diagnostics || {}), lastDiagId: d || (cur.diagnostics && cur.diagnostics.lastDiagId) || '' },
          });
        } catch { /* ignore */ }
        launchRecordedTask(getTask(cur.taskId) || cur);
        return { action: 'fallback-resend' };
      }
    }
    return { action: 'none', classification: cls };
  }
  return { action: 'none' };
}

export async function resumeOrphanedTasks(opts = {}) {
  const boot = !!(opts && opts.boot);
  if (RESUMING) return { resumed: [], abandoned: [], busy: true };
  RESUMING = true;
  try {
    let expired = [];
    try { expired = (await expireStaleTasks()).expired || []; } catch { /* ignore */ }
    const r = await resumeOrphanedTasksInner({ boot });
    return { ...r, expired };
  } finally {
    RESUMING = false;
  }
}

// 0.11.2（R4 P1）：实现已下沉到 task-store.mjs（调度器 tick 运行期与启动恢复共用）；此处保留导出供既有调用方/测试使用。
export async function expireStaleTasks(opts = {}) {
  return await expireStaleTasksStore(opts);
}

// 0.11.2（并入原 0.11.3 范围）：同 agent+kind+version+title 的 review 未终态任务挂接复用，防止重影任务。
export function pickAttachableReviewTask(tasks = {}, patch = {}) {
  if (String(patch.kind || '') !== 'review') return null;
  const title = String(patch.title || '').trim();
  if (!title) return null;
  const agentId = String(patch.agentId || '');
  const version = String(patch.version || '');
  const ins = String(patch.instruction || '').trim();
  const pr = String(patch.prompt || '').trim();
  const filesSig = (arr) => (Array.isArray(arr)
    ? arr.map((x) => String((x && x.name) || '') + '#' + String((x && x.sha256) || '')).sort().join('|')
    : '');
  const reqSig = filesSig(patch.requestFiles);
  const active = Object.values(tasks || {}).filter((t) => {
    if (!t || t.mergedInto) return false;
    if (String(t.agentId || '') !== agentId) return false;
    if (String(t.kind || '') !== 'review') return false;
    if (String(t.version || '') !== version) return false;
    if (String(t.title || '').trim() !== title) return false;
    // 0.11.2：只有内容（instruction/prompt/请求文件摘要）也一致才视为同一次请求的重影；同标题不同内容不挂接，避免错用他人结果。
    if (String(t.instruction || '').trim() !== ins) return false;
    if (String(t.prompt || '').trim() !== pr) return false;
    if (filesSig(t.requestFiles) !== reqSig) return false;
    const st = normalizeTaskStatus(t.status);
    return st === 'queued' || st === 'running';
  });
  if (!active.length) return null;
  active.sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
  return active[0];
}
