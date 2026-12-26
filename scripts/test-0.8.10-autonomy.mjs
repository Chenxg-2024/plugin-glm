// v8 委托任务自治回归：文档边界、无页状态语义、idle 保护、等待恢复、缓存回退、激活与版本。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { noPageStatusFields } from './lib/status-semantics.mjs';
import { isRecoverableWaitError, waitWithPageRecovery } from './lib/wait-recovery.mjs';
import { isIdleCloseProtected } from './lib/idle-watchdog.mjs';
import { markInFlight, unmarkInFlight, isInFlight, markRenamePending, unmarkRenamePending, isRenamePending, configureTabStorage } from './lib/tab-registry.mjs';
import {
  assertPageWritable, configureTitleTest, autoRenameSession, configureBackgroundRenameTest,
  scheduleBackgroundRename, waitPendingRename, pendingRenameInfo, dedupDonePending,
  configureRecoverTest, configureRecoverCollectorTest, recoverTaskPage, canRecoverTask,
  isPlaceholderAnswer, configurePageStateTest, patrolTasksAndSessions, reconcileTaskDelivery,
  resumeOrphanedTasks, recoveryCollectingSnapshot, configureLocalTaskForTest, pageUrlMatchesCid, localTaskIds, startRecoverCollector,
  acquireGateForRecover, taskGateTestAcquire, taskGateTestRelease, taskGateStats,
  prepareRetryTaskInService, pickRegisteredPageForCid,
} from './lib/server-tools.mjs';
import {
  configureTaskStorage, createTask as createTaskTest, recoverInterruptedTasks,
  updateTask as updateTaskTest, getTask as getTaskTest, finalizeTask as finalizeTaskTest,
  mutateTasks as mutateTasksTest,
} from './lib/task-store.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
let pass = 0;
let fail = 0;
const ok = (name, cond, extra = '') => {
  if (cond) { pass++; console.log('PASS', name); }
  else { fail++; console.log('FAIL', name, extra); }
};

const skill = read('programfiles/skills/plugin-glm/SKILL.md');
const readme = read('README.md');
const server = read('scripts/lib/server-tools.mjs');
const watchdog = read('scripts/lib/idle-watchdog.mjs');
const cache = read('scripts/lib/task-result-cache.mjs');
const agentSessions = read('scripts/lib/agent-sessions.mjs');
const cdpSrc = read('scripts/lib/cdp.mjs');
const glmPage = read('scripts/lib/glm-page.mjs');
const mcpServer = read('scripts/glm-mcp-server.mjs');
const taskStore = read('scripts/lib/task-store.mjs');
const pkg = JSON.parse(read('package.json'));

// 1) SKILL/README 边界：agent 只走 MCP，不手工操作页面
ok('skill-agent-boundary',
  !skill.includes('scripts\\start.bat -visible` 登录 chatglm.cn') &&
  !skill.includes('打开 chatglm.cn 页面后重试') &&
  skill.includes('agent 只调用 MCP 工具') &&
  skill.includes('pageReady=false') &&
  skill.includes('loginState=no-page') &&
  skill.includes('禁止执行 `ensure-page.mjs`') &&
  skill.includes('以下为环境准备（**用户/维护者执行**') &&
  skill.includes('用户/维护者操作（非 agent 职责'),
  'old skill instruction still present');
ok('readme-v8-version', readme.includes('0.9.0') && /agent 只提交|自动拉起|pageReady=false/.test(readme) && readme.includes('用户/维护者操作；agent 不执行'), 'readme lacks v8 autonomy note');
ok('skill-v8-version', skill.includes('0.9.0'));
{
  const libFiles = ['server-tools.mjs', 'heal.mjs', 'cdp.mjs', 'glm-page.mjs', 'agent-sessions.mjs', 'task-store.mjs'];
  const badPats = [/请运行 start\.bat/, /请打开 start\.bat/, /请在 Chrome/, /请先在 Chrome/, /请手动关闭该标签页/, /请先在侧栏/, /人工确认/, /OpenChromeMcp2 -Mode 10/];
  const bad = [];
  for (const f of libFiles) {
    const src = read('scripts/lib/' + f);
    if (badPats.some((re) => re.test(src))) bad.push(f);
  }
  ok('lib-no-agent-manual-ops', bad.length === 0, 'agent-directed manual ops in: ' + bad.join(','));
}

// 2) 无页状态语义
{
  const now = Date.now();
  const fresh = noPageStatusFields(true, '', 0, now);
  ok('status-no-page', fresh.pageReady === false && fresh.pageState === 'no-page' && fresh.loginState === 'no-page' && fresh.loggedIn === null && fresh.nextAction === 'submit-task' && /不要运行 ensure-page/.test(fresh.hint), JSON.stringify(fresh));
  const idle = noPageStatusFields(true, '', now - 60000, now);
  ok('status-idle-reclaimed', idle.pageState === 'idle-reclaimed' && idle.loginState === 'no-page' && idle.loggedIn === null, JSON.stringify(idle));
  const stale = noPageStatusFields(true, '', now - 11 * 60 * 1000, now);
  ok('status-stale-reclaim', stale.pageState === 'no-page');
  const down = noPageStatusFields(false, 'cdp-down', 0, now);
  ok('status-chrome-unavailable', down.pageState === 'chrome-unavailable' && down.chromeReady === false && down.chromeError === 'cdp-down' && down.nextAction === 'submit-task');
}

// 3) 等待恢复分类 + mock 恢复
{
  const e1 = Object.assign(new Error('x'), { code: 'cdp-disconnected' });
  const e2 = Object.assign(new Error('drift'), { code: 'conversation-drift-during-wait' });
  ok('recover-classify', isRecoverableWaitError(e1) && isRecoverableWaitError(e2) && isRecoverableWaitError(new Error('cdp-disconnected: x')) && !isRecoverableWaitError(new Error('等待回复超时')) && !isRecoverableWaitError(new Error('login-required')), 'classifier');
  let rec = 0;
  let calls = 0;
  const r = await waitWithPageRecovery({
    waitOnce: async ({ attempt }) => { calls++; if (attempt === 1) throw e1; return { ok: true, attempt }; },
    recoverPage: async () => { rec++; },
  });
  ok('recover-once', r.ok === true && rec === 1 && calls === 2, JSON.stringify({ r, rec, calls }));
  let rec2 = 0;
  let calls2 = 0;
  const r2 = await waitWithPageRecovery({
    waitOnce: async ({ attempt }) => { calls2++; if (attempt <= 2) throw e1; return { ok: true }; },
    recoverPage: async () => { rec2++; },
  });
  ok('recover-max-two', r2.ok === true && rec2 === 2 && calls2 === 3, JSON.stringify({ r2, rec2, calls2 }));
  let rec3 = 0;
  let err3 = null;
  try {
    await waitWithPageRecovery({
      waitOnce: async () => { throw new Error('reply-timeout'); },
      recoverPage: async () => { rec3++; },
    });
  } catch (e) { err3 = e; }
  ok('recover-nonrecoverable', err3 && err3.message === 'reply-timeout' && rec3 === 0, String(err3 && err3.message));
  let rec4 = 0;
  try {
    await waitWithPageRecovery({
      waitOnce: async () => { throw e1; },
      recoverPage: async () => { rec4++; throw new Error('recover-failed'); },
    });
  } catch { /* expected */ }
  ok('recover-failure-throws-original', rec4 === 1, 'rec4=' + rec4);
  let rec5 = 0;
  try {
    await waitWithPageRecovery({
      waitOnce: async () => { throw e1; },
      recoverPage: async () => { rec5++; },
      deadline: Date.now() + 500,
    });
  } catch { /* expected */ }
  ok('recover-deadline', rec5 === 0, 'rec5=' + rec5);
  ok('recover-code-path', cache.includes('getResult') && server.includes('waitForReplyWithRecovery') && !/await waitForReply\(/.test(server), 'direct wait still in server-tools');
  let rec6 = 0;
  let calls6 = 0;
  const r6 = await waitWithPageRecovery({
    waitOnce: async ({ attempt }) => {
      calls6++;
      if (attempt === 1) throw e2;
      return { text: 'existing-answer', elapsedSec: 0 };
    },
    recoverPage: async () => { rec6++; },
  });
  ok('recover-existing-answer', r6.text === 'existing-answer' && rec6 === 1 && calls6 === 2, JSON.stringify({ r6, rec6, calls6 }));
  ok('err-code-present', cdpSrc.includes("err.code = 'cdp-disconnected'") && glmPage.includes("err.code = 'conversation-drift-during-wait'"), 'error code missing');
}

// 4) idle watchdog 保护
{
  const id = 'autonomy-inflight-test-' + process.pid;
  markInFlight(id);
  ok('idle-inflight-protected', isIdleCloseProtected(id, { agentId: '' }, new Set()));
  unmarkInFlight(id);
  ok('idle-busy-agent-protected', isIdleCloseProtected('tab-other', { agentId: 'agent-a' }, new Set(['agent-a'])) === true);
  ok('idle-idle-closable', isIdleCloseProtected('tab-idle', { agentId: 'agent-b' }, new Set(['agent-a'])) === false);
  ok('watchdog-static-guard', watchdog.includes('isIdleCloseProtected') && watchdog.includes('isInFlight(id)') && watchdog.includes('busyAgentsOf(readTasks().tasks || {})') && watchdog.includes('markIdleReclaim'));
  ok('idle-reclaim-lifecycle', (agentSessions.match(/clearIdleReclaim\(agentId\)/g) || []).length >= 4 && server.includes('readAgentReclaimAt(agentId)'), 'idle reclaim marker not cleared on page reuse/create');
}

// 5) 激活、缓存回退与版本
ok('activation-best-effort', server.includes('activateTarget(page.id)') && server.includes('activatePageBestEffort') && server.includes("action: 'task-page-activate'") && server.includes("action: 'task-page-activate-failed'"));
ok('cache-fallback', server.includes('getCachedTaskResult') && cache.includes('export function getResult') && cache.includes('export function markDelivered') && server.includes('markCachedDelivered') && server.includes('putCachedTaskResult'));
ok('cache-delivery-sync', taskStore.includes('markCacheDelivered(taskId') && server.includes('cacheStateSynced') && server.includes("String(cached.deliveryState || '') !== String(t.deliveryState || '')"), 'cache delivery state not synced');
ok('patrol-30s', server.includes('export async function patrolTasksAndSessions') && server.includes('patrol-grab') && mcpServer.includes('patrolTasksAndSessions') && mcpServer.includes('patrolIntervalSec') && mcpServer.includes('lastPatrolAt') && mcpServer.includes('patrolAgeSec'), '30s patrol missing');
ok('patrol-agent-fallback', server.includes('const tid = String(t.targetId || rec.targetId || \'\')') && server.includes("phase: 'sent'") && server.includes('LOCAL_TASKS.add(selfTask.taskId)') && taskStore.includes("t.errorCode = target === 'done' ? '' :"), 'patrol page fallback / done errorCode not fixed');
ok('title-drift-auto-heal', server.includes('retryTitleIsSame') && server.includes('title-drift-healed') && !server.includes('请先 glm_bind_session 重新绑定'), 'title-drift recovery missing');
ok('queued-restart-recover', taskStore.includes("if (st === 'queued')") && taskStore.includes("t.reason = 'interrupted'") && taskStore.includes("t.queuedAt = now; t.eligibleAt = now") && taskStore.includes('BOOT_RECOVERED') && taskStore.includes('t.recoveredAt = now'), 'queued restart recovery missing');
ok('retry-eligible-reset', taskStore.includes("if (next.status === 'queued') { t.queuedAt = now; t.eligibleAt = now; }"), 'retry eligibleAt not reset');
ok('boot-resume-fastpath', server.includes('resumeOrphanedTasks(opts = {})') && server.includes('const boot = !!(opts && opts.boot)') && server.includes('(boot || taskAgeSec(t) > 60)') && mcpServer.includes('resumeOrphanedTasks({ boot: true })'), 'boot fastpath missing');

// 6) 行为测试：title-drift 自愈 / cid/code 守卫 / queued 恢复 / retry eligibleAt
{
  const cid1 = '6b238ec53c400e4ff9ce931c';
  const cid2 = '6b238ec53c400e4ff9ce931d';
  const records = { t1: { conversationId: cid1, title: 'M-0050 0.8.10 评审 1217', createdBy: 'mcp', version: '0.8.10' } };
  let synced = null; const audits = [];
  configureTitleTest({
    records,
    readUrl: async () => 'https://chatglm.cn/chat/general/' + cid1,
    pageStatus: async () => ({ sessionTitle: 'M-0050 0.8.10 复审 1217', conversationId: cid1 }),
    sync: (id, patch, cid) => { synced = { id, patch, cid }; records[id].title = patch.title; },
    audit: (e) => audits.push(e),
  });
  let err = '';
  try {
    const g = await assertPageWritable('t1', { id: 'page1' }, 'ws-test');
    if (!synced || records.t1.title !== 'M-0050 0.8.10 复审 1217' || g.rec.title !== 'M-0050 0.8.10 复审 1217' || !audits.some((a) => a.action === 'title-drift-healed')) err = 'not healed';
  } catch (e) { err = e.message; }
  ok('title-drift-behavior-heal', err === '', err);
  configureTitleTest({ records, readUrl: async () => 'https://chatglm.cn/chat/general/' + cid2, pageStatus: async () => ({ sessionTitle: 'x', conversationId: cid2 }), sync: () => {}, audit: () => {} });
  let cidErr = '';
  try { await assertPageWritable('t1', { id: 'page1' }, 'ws'); } catch (e) { cidErr = e.message; }
  ok('title-drift-behavior-cid-guard', cidErr.includes('页面会话已漂移'), cidErr);
  const records2 = { t2: { conversationId: cid2, title: 'M-0050 0.8.10 评审 1217', createdBy: 'mcp' } };
  configureTitleTest({ records: records2, readUrl: async () => 'https://chatglm.cn/chat/general/' + cid2, pageStatus: async () => ({ sessionTitle: 'M-0051 0.8.10 复审 1217', conversationId: cid2 }), sync: () => {}, audit: () => {} });
  let codeErr = '';
  try { await assertPageWritable('t2', { id: 'page2' }, 'ws'); } catch (e) { codeErr = e.message; }
  ok('title-drift-behavior-code-guard', codeErr.includes('title-drift'), codeErr);
  configureTitleTest(null);
}
{
  const tf = 'output/tmp/autonomy-tasks-' + process.pid + '.json';
  const lf = 'output/tmp/autonomy-tasks-' + process.pid + '.log';
  configureTaskStorage({ file: tf, logFile: lf });
  try {
    const q = await createTaskTest({ taskId: 'task-autonomy-q', agentId: 'a', kind: 'ask', status: 'queued', phase: 'received' });
    const rec = await recoverInterruptedTasks();
    const after = getTaskTest('task-autonomy-q');
    await new Promise((r) => setTimeout(r, 15));
    ok('queued-recover-behavior', rec.includes('task-autonomy-q') && after.reason === 'interrupted' && after.resumePhase === 'received' && !!after.recoveredAt && after.eligibleAt !== q.eligibleAt, JSON.stringify({ reason: after.reason, resumePhase: after.resumePhase, recoveredAt: after.recoveredAt, eligibleAt: after.eligibleAt, oldEligibleAt: q.eligibleAt }));
    const f = await createTaskTest({ taskId: 'task-autonomy-f', agentId: 'a', kind: 'ask', status: 'failed', phase: 'failed' });
    await new Promise((r) => setTimeout(r, 20));
    const u = await updateTaskTest('task-autonomy-f', { status: 'queued', phase: 'queued', reason: 'retry' });
    ok('retry-eligible-behavior', Date.parse(u.eligibleAt) > Date.parse(f.eligibleAt || f.createdAt) && u.queuedAt === u.eligibleAt, JSON.stringify({ eligibleAt: u.eligibleAt, old: f.eligibleAt || f.createdAt }));
  } finally {
    configureTaskStorage({ file: 'output/tasks.json', logFile: 'output/scheduler.log' });
    try { fs.unlinkSync(path.join(ROOT, tf)); } catch { /* ignore */ }
    try { fs.unlinkSync(path.join(ROOT, lf)); } catch { /* ignore */ }
  }
}
// 6b) 0.9.0 P0-0/P1-1/P2 行为与静态回归
const autoSection = server.slice(server.indexOf('export async function autoRenameSession'), server.indexOf('const PENDING_RENAMES'));
ok('no-full-sidebar-scan', autoSection.length > 0 && !autoSection.includes('listSidebarSessions') && autoSection.includes('currentTitle') && server.includes('async function readVisibleSidebarTitles') && glmPage.includes('let fast = false'), 'autoRename still full scans or fast flag missing');
{
  const renameFnSlice = glmPage.slice(glmPage.indexOf('export async function renameSession'), glmPage.indexOf('export async function deleteSessionByCid'));
  ok('rename-owned-flag-reset',
    renameFnSlice.includes('rename-modal-open-user')
    && renameFnSlice.includes('window.__glmRenameOwned = renameVisible();')
    && renameFnSlice.includes('closeOwnedRenameModal')
    && /finally\s*\{[\s\S]*closeOwnedRenameModal[\s\S]*window\.__glmRenameOwned = renameVisible\(\);/.test(renameFnSlice)
    && !renameFnSlice.includes('window.__glmRenameOwned = false'),
    'renameSession owned semantics not visibility-bound');
  ok('rename-selection-and-modal-verification',
    renameFnSlice.includes("error: 'rename-target-mismatch'")
    && renameFnSlice.includes("error: 'save-failed'")
    && renameFnSlice.includes("pending: 'refresh-verify'")
    && renameFnSlice.includes("error: 'scan-timeout'")
    && renameFnSlice.includes("error: 'confirm-unavailable'")
    && renameFnSlice.includes('modalInitial'),
    'renameSession selection/modal/save verification missing');
  ok('fast-rename-static', renameFnSlice.includes('sidebar-recent__row--selected') && renameFnSlice.includes("error: 'cid-not-found'") && renameFnSlice.includes('renameVisible()'));
}
ok('user-count-no-probe',
  glmPage.includes('userMsgCount: document.querySelectorAll(\'.user-message-item\').length')
  && server.includes('const uc = Number(result && result.userMsgCount)')
  && (server.match(/userMsgCount: Number\.isInteger\(Number\(status\.userMsgCount\)\)/g) || []).length >= 3,
  'userMsgCount passthrough / finish fallback missing');
ok('deferred-entry-wait-static',
  /const work = \(async \(\) => enqueue\(agentId, async \(\) => \{\s*LOCAL_TASKS\.add\(task\.taskId\);\s*await waitPendingRename\(agentId\);/.test(server)
  && /const p = enqueue\(agentId, async \(\) => \{\s*await waitPendingRename\(agentId\);\s*if \(!taskGate\.tryAcquire\(\)\)/.test(server)
  && server.includes("await waitPendingRename(agentId);\n  const ctx = normalizeContext(args);")
  && server.includes('await waitPendingRename(agentId, { maxWaitMs: 5000 })')
  && server.includes('dedupDonePending(created.task')
  && server.includes('const rwStatusFields = rwStatus.timedOut ? { renamePending: true, timedOut: true, waitedMs: 5000 }'),
  'entry waits / dedup attached missing');
{
  const bgSlice = server.slice(server.indexOf('export function scheduleBackgroundRename'), server.indexOf('export async function dedupDonePending'));
  ok('background-iife-no-queue', bgSlice.length > 0 && !bgSlice.includes('enqueue(') && !bgSlice.includes('taskGate.acquire') && !bgSlice.includes('tryAcquire') && bgSlice.includes('markRenamePending') && bgSlice.includes('rename-deferred') && bgSlice.includes("action: 'rename-deferred'"), 'background rename IIFE queue/gate or missing audit');
  ok('rename-pending-close-protected',
    agentSessions.includes('isRenamePending') && agentSessions.includes('tabRenamePending') && agentSessions.includes("code = 'rename-pending'") && agentSessions.includes('close-page-rename-pending')
    && tabRegistryIncludes('markRenamePending') && tabRegistryIncludes('isRenamePending'));
  markRenamePending('tab-rp-test');
  const rp1 = isRenamePending('tab-rp-test') && inFlightAndRenameReset();
  unmarkRenamePending('tab-rp-test');
  ok('rename-pending-api', rp1 && !isRenamePending('tab-rp-test'));
}
function tabRegistryIncludes(token) {
  try { return read('scripts/lib/tab-registry.mjs').includes('export function ' + token); } catch { return false; }
}
function inFlightAndRenameReset() {
  markInFlight('tab-rp-test'); const a = isRenamePending('tab-rp-test'); unmarkInFlight('tab-rp-test'); return a;
}
ok('recover-p0-static',
  server.includes('export async function recoverTaskPage') && server.includes('export function canRecoverTask')
  && server.includes('ANSWER_EXTRACT_SOURCE') && server.includes('isPlaceholderAnswer(ans)')
  && server.includes('Number(state.userMsgCount) === lbCur.users + 1')
  && server.includes('patrol-page-recovered') && server.includes('handleRecoverMissing') && server.includes('reconcile-page-missing-recoverable')
  && server.includes("phase: 'recover-wait'") && server.includes('startRecoverCollector') && server.includes("'resume-collect'")
  && server.includes('export function pageUrlMatchesCid') && server.includes('pageUrlMatchesCid(hit.url, cid)')
  && server.includes('pendingAllocation') && server.includes('abortAgentSessionAllocation')
  && taskStore.includes('TERMINAL_STATES.includes(normalizeTaskStatus(t.status))'),
  'P0 recovery primitives missing');
{
  const colSlice = server.slice(server.indexOf('export function startRecoverCollector'), server.indexOf('// 0.8.8：进程重启后'));
  ok('recover-collector-no-resend-static', colSlice.includes('waitForReply(ws, baseline') && (colSlice.includes("finalizeAndDone(tid,") || colSlice.includes("finalizeTask(tid, 'done'")) && !colSlice.includes('startPrompt') && !colSlice.includes('uploadAndAsk') && !colSlice.includes('ensureNotGenerating'), 'collector may resend prompt or missing finalize');
}
ok('page-url-matches-cid', pageUrlMatchesCid('https://chatglm.cn/chat/general/6b238ec53c400e4ff9ce931c', '6b238ec53c400e4ff9ce931c') === true && pageUrlMatchesCid('https://chatglm.cn/chat/general/6b238ec53c400e4ff9ce931d', '6b238ec53c400e4ff9ce931c') === false && pageUrlMatchesCid('https://example.com/chat/general/x', 'x') === false);
ok('page-state-filter-placeholder', isPlaceholderAnswer('正在思考') && isPlaceholderAnswer('思考结束') && isPlaceholderAnswer('正在生成') && !isPlaceholderAnswer('真实答案') && server.includes("PLACEHOLDER_ANSWER_RE"));

{
  const tf = 'output/tmp/autonomy-p0-' + process.pid + '.json';
  const lf = 'output/tmp/autonomy-p0-' + process.pid + '.log';
  const tbf = 'output/tmp/autonomy-p0-tabs-' + process.pid + '.json';
  configureTaskStorage({ file: tf, logFile: lf });
  configureTabStorage({ file: tbf, noLock: true });
  try {
    // deferred rename order / exception / bounded wait
    configureBackgroundRenameTest({ delayMs: 0, renameImpl: async (...args) => { bgCalls.push(args); await new Promise((r) => setTimeout(r, 140)); } });
    var bgCalls = [];
    const bgStart = Date.now();
    const bgP = scheduleBackgroundRename('agent-bg', { ws: 'ws-bg', pageId: 'tab-bg', summary: 'S', cid: 'cid-bg', currentTitle: 'CUR', taskId: 'task-bg' });
    const bgCallMs = Date.now() - bgStart;
    const during = !!pendingRenameInfo('agent-bg') && isInFlight('tab-bg') && isRenamePending('tab-bg');
    await waitPendingRename('agent-bg');
    const afterArgs = bgCalls[0] || [];
    ok('deferred-rename-order',
      bgCallMs < 50 && during && bgCalls.length === 1
      && afterArgs[0] === 'agent-bg' && afterArgs[1] === 'ws-bg' && afterArgs[2] === 'S' && afterArgs[3] === 'cid-bg'
      && afterArgs[4] === false && afterArgs[5] && afterArgs[5].currentTitle === 'CUR'
      && !isInFlight('tab-bg') && !isRenamePending('tab-bg') && !pendingRenameInfo('agent-bg'),
      JSON.stringify({ bgCallMs, during, calls: bgCalls.length, afterArgs: afterArgs.slice(0, 5), pending: pendingRenameInfo('agent-bg') }));
    let exCalls = 0;
    configureBackgroundRenameTest({ delayMs: 0, renameImpl: async () => { exCalls++; throw new Error('boom'); } });
    scheduleBackgroundRename('agent-bg-ex', { ws: 'w', pageId: 'tab-ex', summary: 's', cid: 'c', currentTitle: 'x', taskId: 't-ex' });
    const exRes = await waitPendingRename('agent-bg-ex');
    ok('deferred-rename-exception', exCalls === 1 && exRes.waited === true && !isInFlight('tab-ex') && !isRenamePending('tab-ex') && !pendingRenameInfo('agent-bg-ex'));
    configureBackgroundRenameTest({ delayMs: 0, renameImpl: async () => { await new Promise((r) => setTimeout(r, 180)); } });
    scheduleBackgroundRename('agent-bg-bound', { ws: 'w', pageId: 'tab-bound', summary: 's', cid: 'c', currentTitle: 'x', taskId: 't-b' });
    const bt0 = Date.now();
    const bw = await waitPendingRename('agent-bg-bound', { maxWaitMs: 25 });
    const bwMs = Date.now() - bt0;
    await waitPendingRename('agent-bg-bound');
    ok('pending-wait-blocks', bw.waited === true && bw.timedOut === true && bwMs < 120 && !pendingRenameInfo('agent-bg-bound'), JSON.stringify({ bw, bwMs }));
    configureBackgroundRenameTest({ delayMs: 1200, renameImpl: null });

    // dedup done pending attached
    let hd = 0;
    const att = await dedupDonePending({ taskId: 'x' }, { hasPending: true, handleDone: async () => { hd++; }, attachedResult: () => ({ text: 'ATT', reuseMode: 'attached' }) });
    const attNo = await dedupDonePending({ taskId: 'x' }, { hasPending: false, handleDone: async () => { hd++; }, attachedResult: () => ({ text: 'NO' }) });
    ok('dedup-done-pending-attached', att && att.reuseMode === 'attached' && att.text === 'ATT' && hd === 1 && attNo === null);

    // fast rename behavior (title hooks)
    let trCalls = []; const trAudits = [];
    const recs = { tr1: { createdBy: 'mcp', version: '0.9.0', code: 'M-0100', preferredTitle: '标题', title: '', renamed: false, originalTitle: '' } };
    configureTitleTest({
      records: recs,
      visibleTitles: [],
      readSelectedTitle: async () => '旧标题',
      renameImpl: async (ws, title, cid) => { trCalls.push({ title, cid }); return { ok: true, title }; },
      sync: (id, patch) => { Object.assign(recs[id], patch); },
      audit: (e) => trAudits.push(e),
    });
    const r1 = await autoRenameSession('tr1', 'ws', 'sum', 'cid-tr', false, { currentTitle: '旧标题' });
    const titleAfter = recs.tr1.title;
    const r2 = await autoRenameSession('tr1', 'ws', 'sum', 'cid-tr', false, {});
    ok('fast-title-behavior', r1 && r1.ok && trCalls.length === 1 && titleAfter.includes('M-0100') && trAudits.some((a) => a.action === 'rename-ok') && r2 && r2.skipped === 'same-title' && trCalls.length === 1, JSON.stringify({ r1, titleAfter, r2, calls: trCalls.length }));
    // visible collision suffix + retryTitleIsSame fallback
    let colCalls = [];
    configureTitleTest({
      records: { tr2: { createdBy: 'mcp', version: '0.9.0', code: 'M-0101', preferredTitle: '冲突', title: '', renamed: false, originalTitle: '' } },
      visibleTitles: ['M-0101 0.9.0 冲突 1218'],
      readSelectedTitle: async () => '旧',
      renameImpl: async (ws, title, cid) => { colCalls.push(title); return { ok: true, title }; },
      sync: () => {},
      audit: () => {},
    });
    await autoRenameSession('tr2', 'ws', 'sum', 'cid-tr2', false, { currentTitle: '旧' });
    ok('fast-title-collision', colCalls.length === 1 && colCalls[0] !== 'M-0101 0.9.0 冲突 1218' && /-\d{4}/.test(colCalls[0]), JSON.stringify(colCalls));
    configureTitleTest({
      records: { tr3: { createdBy: 'mcp', version: '0.9.0', code: 'M-0102', preferredTitle: '回读', title: '', renamed: false, originalTitle: '' } },
      visibleTitles: [],
      readSelectedTitle: async () => '旧',
      renameImpl: async () => ({ ok: false, error: 'x' }),
      titleIsSameImpl: async () => true,
      sync: () => {},
      audit: () => {},
    });
    const r3 = await autoRenameSession('tr3', 'ws', 'sum', 'cid-tr3', false, { currentTitle: '旧' });
    ok('fast-title-readback', r3 && r3.ok && r3.sameTitle === true);
    configureTitleTest(null);

    // resume-collect-not-timeout + queued resumePhase + sending/no cid stay timeout
    let collectorRuns = [];
    configureRecoverCollectorTest({ run: async (task) => { collectorRuns.push(task.taskId); } });
    await createTaskTest({ taskId: 'p0-t1', agentId: 'a1', status: 'running', phase: 'generating', conversationId: '6b24aaaaaaaaaaaaaaaaaaaa' });
    await createTaskTest({ taskId: 'p0-t2', agentId: 'a2', status: 'running', phase: 'sending', conversationId: '6b24bbbbbbbbbbbbbbbbbbbb' });
    await createTaskTest({ taskId: 'p0-t3', agentId: 'a3', status: 'running', phase: 'generating', conversationId: '' });
    await createTaskTest({ taskId: 'p0-t4', agentId: 'a4', status: 'queued', phase: 'queue-wait', reason: 'interrupted', conversationId: '6b24cccccccccccccccccccc' });
    await updateTaskTest('p0-t4', { resumePhase: 'sent', reason: 'interrupted' });
    await mutateTasksTest((d) => {
      for (const id of ['p0-t1', 'p0-t2', 'p0-t3', 'p0-t4']) {
        if (d.tasks[id]) {
          d.tasks[id].heartbeatAt = new Date(Date.now() - 180000).toISOString();
          d.tasks[id].createdAt = new Date(Date.now() - 180000).toISOString();
          if (id === 'p0-t4') { d.tasks[id].resumePhase = 'sent'; d.tasks[id].reason = 'interrupted'; }
        }
      }
    });
    await resumeOrphanedTasks({ boot: true });
    await new Promise((r) => setTimeout(r, 30));
    const t1 = getTaskTest('p0-t1'); const t2 = getTaskTest('p0-t2'); const t3 = getTaskTest('p0-t3'); const t4 = getTaskTest('p0-t4');
    // 0.10.2：running+sending 且带 cid（复用页正证据）→ 有 cid 按 collector recover-wait（不再误判不确定）；无 cid 的生成中任务仍保守 resume-uncertain。
    ok('resume-collect-not-timeout',
      t1.status === 'running' && t1.phase === 'recover-wait' && t1.resumePhase === 'generating' && t1.deliveryState === 'pending'
      && t2.status === 'running' && t2.phase === 'recover-wait' && t2.resumePhase === 'sending' && t2.resumeUncertain === false
      && t3.status === 'blocked' && t3.phase === 'blocked_runtime' && t3.errorCode === 'resume-uncertain'
      && t4.status === 'running' && t4.phase === 'recover-wait'
      && collectorRuns.includes('p0-t1') && collectorRuns.includes('p0-t2') && collectorRuns.includes('p0-t4'),
      JSON.stringify({ t1: t1.phase, t2: [t2.status, t2.phase, t2.errorCode], t3: [t3.status, t3.phase], t4: t4.phase, collectorRuns }));
    const runsBefore = collectorRuns.length;
    await resumeOrphanedTasks({ boot: true });
    await new Promise((r) => setTimeout(r, 20));
    ok('resume-collect-idempotent', collectorRuns.length === runsBefore && recoveryCollectingSnapshot().length === 0, JSON.stringify({ runsBefore, now: collectorRuns.length, collecting: recoveryCollectingSnapshot() }));

    // recover collector success via hook
    configureRecoverCollectorTest({ run: async (task) => { await finalizeTaskTest(task.taskId, 'done', 'COLLECTED', 'resume-collect'); } });
    const ct = await createTaskTest({ taskId: 'p0-col', agentId: 'acol', status: 'running', phase: 'recover-wait', conversationId: '6b24dddddddddddddddddddd' });
    const startedCol = startRecoverCollector(ct);
    await new Promise((r) => setTimeout(r, 30));
    const colTask = getTaskTest('p0-col');
    ok('recover-collector-success', startedCol === true && colTask.status === 'done' && colTask.result === 'COLLECTED' && colTask.deliveryState === 'available' && recoveryCollectingSnapshot().length === 0 && !localTaskIds().includes('p0-col'), JSON.stringify({ colTask, collecting: recoveryCollectingSnapshot() }));
    configureRecoverCollectorTest(null);

    // reconcile missing no false page-lost / nonrecoverable still page-lost
    let reopenTry = 0;
    configureRecoverTest({ reopen: async () => { reopenTry++; return null; }, findExisting: async () => null, throttleMs: 0 });
    configurePageStateTest(() => ({ ok: true, generating: false, stopped: false, userMsgCount: 1, assistantCount: 1, lastAnswer: 'A', buttonPresent: true }));
    await createTaskTest({ taskId: 'p0-rec1', agentId: 'r1', status: 'running', phase: 'sent', conversationId: '6b24eeeeeeeeeeeeeeeeeeee' });
    await createTaskTest({ taskId: 'p0-rec2', agentId: 'r2', status: 'running', phase: 'generating', conversationId: '' });
    await mutateTasksTest((d) => {
      for (const id of ['p0-rec1', 'p0-rec2']) d.tasks[id].heartbeatAt = new Date(Date.now() - 180000).toISOString();
    });
    await reconcileTaskDelivery(); await reconcileTaskDelivery(); await reconcileTaskDelivery();
    const rr1 = getTaskTest('p0-rec1'); const rr2 = getTaskTest('p0-rec2');
    ok('reconcile-missing-no-false-fail', rr1.status === 'running' && !rr1.errorCode && Number((rr1.monitor || {}).pageMissingTicks || 0) >= 3 && reopenTry >= 1 && rr2.status === 'blocked' && rr2.phase === 'blocked_runtime' && rr2.errorCode === 'resume-uncertain', JSON.stringify({ rr1: { status: rr1.status, ticks: rr1.monitor && rr1.monitor.pageMissingTicks }, rr2: { status: rr2.status, code: rr2.errorCode, phase: rr2.phase }, reopenTry }));
    configurePageStateTest(null);
    configureRecoverTest(null);
    await finalizeTaskTest('p0-t1', 'done', 'cleanup', '');
    await finalizeTaskTest('p0-t2', 'done', 'cleanup', '');
    await finalizeTaskTest('p0-t4', 'done', 'cleanup', '');
    await finalizeTaskTest('p0-rec1', 'done', 'cleanup', '');

    // patrol gating + placeholder + baseline+2 no grab + recover/grab
    let patrolReopen = 0;
    configureRecoverTest({
      reopen: async (task, cid) => { patrolReopen++; return { id: 'fp-' + cid, webSocketDebuggerUrl: 'ws-fake', url: 'https://chatglm.cn/chat/general/' + cid }; },
      findExisting: async () => null,
      throttleMs: 0,
    });
    const patCid = '6b24ffffffffffffffffffff';
    await createTaskTest({ taskId: 'p0-pat', agentId: 'pat1', status: 'running', phase: 'sent', conversationId: patCid });
    await updateTaskTest('p0-pat', { heartbeatAt: new Date().toISOString(), userMsgBaseline: 0, assistantMsgBaseline: 0 });
    configureLocalTaskForTest('p0-pat', true);
    configurePageStateTest(() => ({ ok: true, generating: false, stopped: false, userMsgCount: 1, assistantCount: 1, lastAnswer: 'OK-ANSWER', buttonPresent: true }));
    const ps1 = await patrolTasksAndSessions();
    const patAfter1 = getTaskTest('p0-pat');
    ok('patrol-no-recover-when-worker-alive', patrolReopen === 0 && ps1.sessionsRecovered === 0 && patAfter1.status === 'running', JSON.stringify({ patrolReopen, ps1, status: patAfter1.status }));
    configureLocalTaskForTest('p0-pat', false);
    await updateTaskTest('p0-pat', { heartbeatAt: new Date().toISOString() });
    const ps2 = await patrolTasksAndSessions();
    const patAfter2 = getTaskTest('p0-pat');
    ok('patrol-page-missing-recover-grab', patrolReopen === 1 && ps2.sessionsRecovered === 1 && patAfter2.status === 'done' && patAfter2.result === 'OK-ANSWER' && patAfter2.deliveryState === 'available', JSON.stringify({ patrolReopen, ps2, patAfter2: { status: patAfter2.status, result: patAfter2.result } }));

    // placeholder + baseline+2 no grab
    configureRecoverTest({ findExisting: async (task, cid) => ({ id: 'fp2', webSocketDebuggerUrl: 'ws-fake', url: 'https://chatglm.cn/chat/general/' + cid }), reopen: async () => null, throttleMs: 0 });
    await createTaskTest({ taskId: 'p0-pat2', agentId: 'pat2', status: 'running', phase: 'sent', conversationId: '6b24gggggggggggggggggggg' });
    await updateTaskTest('p0-pat2', { heartbeatAt: new Date().toISOString(), userMsgBaseline: 0, assistantMsgBaseline: 0 });
    configurePageStateTest(() => ({ ok: true, generating: false, stopped: false, userMsgCount: 1, assistantCount: 1, lastAnswer: '正在思考', buttonPresent: true }));
    await patrolTasksAndSessions();
    const ph1 = getTaskTest('p0-pat2').status;
    configurePageStateTest(() => ({ ok: true, generating: false, stopped: false, userMsgCount: 2, assistantCount: 2, lastAnswer: 'REAL', buttonPresent: true }));
    await patrolTasksAndSessions();
    const ph2 = getTaskTest('p0-pat2').status;
    configurePageStateTest(() => ({ ok: true, generating: false, stopped: false, userMsgCount: 1, assistantCount: 1, lastAnswer: 'REAL', buttonPresent: true }));
    await patrolTasksAndSessions();
    const ph3 = getTaskTest('p0-pat2');
    ok('page-state-placeholder-and-baseline-guard', ph1 === 'running' && ph2 === 'running' && ph3.status === 'done' && ph3.result === 'REAL', JSON.stringify({ ph1, ph2, ph3: ph3.status }));
    configurePageStateTest(null);
    configureRecoverTest(null);

    // recover single-flight
    let sfReopen = 0; let sfResolve = null;
    const sfDeferred = new Promise((resolve) => { sfResolve = resolve; });
    configureRecoverTest({ findExisting: async () => null, reopen: async (task, cid) => { sfReopen++; await sfDeferred; return { id: 'sf-page', webSocketDebuggerUrl: 'ws-sf', url: 'https://chatglm.cn/chat/general/' + cid }; }, throttleMs: 0 });
    const sfTask = await createTaskTest({ taskId: 'p0-sf', agentId: 'sf1', status: 'running', phase: 'sent', conversationId: '6b24hhhhhhhhhhhhhhhhhhhh' });
    const sfP1 = recoverTaskPage(sfTask, { reason: 't' });
    await new Promise((r) => setTimeout(r, 5));
    const sfP2 = recoverTaskPage(sfTask, { reason: 't' });
    await new Promise((r) => setTimeout(r, 15));
    sfResolve();
    const [sa, sb] = await Promise.all([sfP1, sfP2]);
    ok('recover-single-flight', sfReopen === 1 && !!sa && !!sb, JSON.stringify({ sfReopen }));
    configureRecoverTest(null);

    // finalize CAS idempotent + worker failed cannot overwrite done
    await createTaskTest({ taskId: 'p0-fin', agentId: 'f1', status: 'running', phase: 'sent' });
    const [fr1, fr2] = await Promise.all([
      finalizeTaskTest('p0-fin', 'done', 'RESULT-A', 'resume-collect'),
      (async () => { await new Promise((r) => setTimeout(r, 5)); return finalizeTaskTest('p0-fin', 'failed', '', 'boom'); })(),
    ]);
    const finCur = getTaskTest('p0-fin');
    await updateTaskTest('p0-fin', { status: 'failed', phase: 'failed', error: 'zombie' }).catch(() => {});
    const finCur2 = getTaskTest('p0-fin');
    ok('finalize-idempotent', !!((fr1 && fr1.ok) || (fr2 && fr2.ok)) && !(fr1 && fr1.ok && fr2 && fr2.ok) && finCur.status === 'done' && finCur.result === 'RESULT-A' && finCur2.status === 'done' && finCur2.result === 'RESULT-A', JSON.stringify({ fr1: !!(fr1 && fr1.ok), fr2: !!(fr2 && fr2.ok), finCur: { status: finCur.status, result: finCur.result }, finCur2: { status: finCur2.status, result: finCur2.result } }));

    // P0-1 gate acquire timeout late release / no waiter leak
    {
      const preStats = taskGateStats();
      const okPre = preStats.active === 0 && preStats.waiting === 0;
      let held = 0;
      for (let i = 0; i < 4; i++) { if (taskGateTestAcquire()) held++; }
      const timedOut1 = await acquireGateForRecover(20);
      for (let i = 0; i < 4; i++) taskGateTestRelease();
      await new Promise((r) => setTimeout(r, 40));
      const midStats = taskGateStats();
      let extraOk = true;
      for (let i = 0; i < 5; i++) {
        for (let j = 0; j < 4; j++) if (!taskGateTestAcquire()) extraOk = false;
        const to = await acquireGateForRecover(10);
        for (let j = 0; j < 4; j++) taskGateTestRelease();
        if (to !== false) extraOk = false;
        await new Promise((r) => setTimeout(r, 15));
      }
      const endStats = taskGateStats();
      const canAcquireAgain = taskGateTestAcquire();
      if (canAcquireAgain) taskGateTestRelease();
      ok('gate-leak-p0-1', okPre && held === 4 && timedOut1 === false && midStats.active === 0 && midStats.waiting === 0 && extraOk && endStats.active === 0 && endStats.waiting === 0 && canAcquireAgain, JSON.stringify({ preStats, held, timedOut1, midStats, extraOk, endStats, canAcquireAgain }));
    }

    // P2-1 retry clears stale resume/cid/baseline/monitor
    {
      await createTaskTest({ taskId: 'p2-retry', agentId: 'retry-agent', status: 'failed', phase: 'failed', reason: 'recover-timeout' });
      await updateTaskTest('p2-retry', { resumePhase: 'sent', conversationId: '6b24rrrrrrrrrrrrrrrrrrrr', cid: '6b24rrrrrrrrrrrrrrrrrrrr', userMsgBaseline: 3, assistantMsgBaseline: 2, attempt: 2, monitor: { lastCheckAt: '2026-12-18T00:00:00Z', pageState: 'missing', answerState: 'none', unknownSince: '2026-12-18T00:00:00Z', pageMissingTicks: 4, resumeAttempts: 2, lastError: 'old' } });
      await prepareRetryTaskInService({ retryTaskId: 'p2-retry', reason: 'retry' });
      const r = getTaskTest('p2-retry');
      ok('retry-clears-stale-recovery', r.status === 'queued' && r.phase === 'queued' && r.reason === 'retry' && r.attempt === 3 && r.resumePhase === '' && r.conversationId === '' && (r.cid || '') === '' && r.userMsgBaseline === 0 && r.assistantMsgBaseline === 0 && Number(r.monitor && r.monitor.pageMissingTicks) === 0 && !r.monitor.unknownSince, JSON.stringify({ status: r.status, phase: r.phase, attempt: r.attempt, resumePhase: r.resumePhase, cid: r.conversationId, ub: r.userMsgBaseline, ab: r.assistantMsgBaseline, monitor: r.monitor }));
    }

    // P2-2 registered page strict URL cid (meta.cid no fallback)
    {
      const tabs = { t1: { reclaimPolicy: 'always', cid: '6b24strictcid0000000000' }, t2: { reclaimPolicy: 'never', cid: '6b24strictcid0000000000' } };
      const targets = [{ id: 't1', type: 'page', url: 'https://chatglm.cn/' }, { id: 't2', type: 'page', url: 'https://chatglm.cn/chat/general/6b24strictcid0000000000' }];
      const blankHit = pickRegisteredPageForCid(tabs, targets, '6b24strictcid0000000000');
      const tabs2 = { t1: { reclaimPolicy: 'always', cid: 'other' } };
      const targets2 = [{ id: 't1', type: 'page', url: 'https://chatglm.cn/chat/general/6b24strictcid0000000000' }];
      const strictHit = pickRegisteredPageForCid(tabs2, targets2, '6b24strictcid0000000000');
      ok('registered-page-strict-url-cid', blankHit === null && strictHit && strictHit.target && strictHit.target.id === 't1');
    }

    // P2-3 finalize done doneRequested compensation (static + server periodic)
    {
      const doneCalls = (server.match(/finalizeAndDone\(/g) || []).length;
      ok('finalize-done-applies', server.includes('async function finalizeAndDone') && doneCalls >= 4 && server.includes('out.ok && out.doneRequested') && server.includes('claimAndApplyDone(out)') && mcpServer.includes('resumeDoneApplies()'));
    }

    // P2-4 queue timeout not killing queued task behind same-agent running task
    {
      await createTaskTest({ taskId: 'p2-q-run', agentId: 'queue-agent', status: 'running', phase: 'sent' });
      await createTaskTest({ taskId: 'p2-q-wait', agentId: 'queue-agent', status: 'queued', phase: 'received' });
      await createTaskTest({ taskId: 'p2-q-other', agentId: 'queue-other', status: 'queued', phase: 'received' });
      await mutateTasksTest((d) => {
        for (const id of ['p2-q-wait', 'p2-q-other']) d.tasks[id].eligibleAt = new Date(Date.now() - 400000).toISOString();
        d.tasks['p2-q-run'].heartbeatAt = new Date().toISOString();
        d.tasks['p2-q-run'].createdAt = new Date().toISOString();
      });
      await reconcileTaskDelivery();
      const qw = getTaskTest('p2-q-wait'); const qo = getTaskTest('p2-q-other');
      ok('queue-timeout-not-behind-running', qw.status === 'queued' && qo.status === 'queued' && qo.errorCode !== 'queue-timeout' && qo.reason === 'queue-timeout' && qo.deliveryState !== 'expired', JSON.stringify({ qw: qw.status, qo: qo.status, qoCode: qo.errorCode, qoReason: qo.reason }));
      await finalizeTaskTest('p2-q-run', 'done', 'ok', '');
    }
  } finally {
    configureTitleTest(null);
    configureBackgroundRenameTest({ delayMs: 1200, renameImpl: null });
    configureRecoverTest(null);
    configureRecoverCollectorTest(null);
    configurePageStateTest(null);
    configureLocalTaskForTest('p0-pat', false);
    configureTaskStorage({ file: 'output/tasks.json', logFile: 'output/scheduler.log' });
    try { configureTabStorage({ file: 'output/tabs.json', noLock: false }); } catch { /* ignore */ }
    for (const f of [tf, lf, tbf]) { try { fs.unlinkSync(path.join(ROOT, f)); } catch { /* ignore */ } }
  }
}

ok('sse-capacity', mcpServer.includes('function sseMaxClients') && mcpServer.includes('sseClients: sseClients.size') && !mcpServer.includes('const SSE_MAX') && mcpServer.includes('Number(c.sseMaxClients)'), 'sse capacity not configurable');
ok('status-cache-readonly', (server.match(/markCachedDelivered\(/g) || []).length === 1 && !server.includes("markTaskDelivered(task.taskId, 'poll')"), 'glm_status(taskId) must not mark delivered');
ok('version-0.11.3', pkg.version === '0.11.6-fixed-r1', String(pkg.version));

console.log(JSON.stringify({ pass, fail }));
process.exitCode = fail ? 1 : 0;
