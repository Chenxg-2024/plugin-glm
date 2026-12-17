// v8 委托任务自治回归：文档边界、无页状态语义、idle 保护、等待恢复、缓存回退、激活与版本。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { noPageStatusFields } from './lib/status-semantics.mjs';
import { isRecoverableWaitError, waitWithPageRecovery } from './lib/wait-recovery.mjs';
import { isIdleCloseProtected } from './lib/idle-watchdog.mjs';
import { markInFlight, unmarkInFlight } from './lib/tab-registry.mjs';
import { assertPageWritable, configureTitleTest } from './lib/server-tools.mjs';
import { configureTaskStorage, createTask as createTaskTest, recoverInterruptedTasks, updateTask as updateTaskTest, getTask as getTaskTest } from './lib/task-store.mjs';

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
ok('readme-v8-version', readme.includes('0.8.11') && /agent 只提交|自动拉起|pageReady=false/.test(readme) && readme.includes('用户/维护者操作；agent 不执行'), 'readme lacks v8 autonomy note');
ok('skill-v8-version', skill.includes('0.8.11'));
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
ok('patrol-agent-fallback', server.includes('const tid = String(t.targetId || rec.targetId || \'\')') && server.includes("phase: 'sent'") && server.includes('LOCAL_TASKS.add(selfTask.taskId)') && taskStore.includes("t.errorCode = target === 'done' ? '' : String(reason || '')"), 'patrol page fallback / done errorCode not fixed');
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
    const u = await updateTaskTest('task-autonomy-f', { status: 'queued', phase: 'queue-wait', reason: 'retry' });
    ok('retry-eligible-behavior', Date.parse(u.eligibleAt) > Date.parse(f.eligibleAt || f.createdAt) && u.queuedAt === u.eligibleAt, JSON.stringify({ eligibleAt: u.eligibleAt, old: f.eligibleAt || f.createdAt }));
  } finally {
    configureTaskStorage({ file: 'output/tasks.json', logFile: 'output/scheduler.log' });
    try { fs.unlinkSync(path.join(ROOT, tf)); } catch { /* ignore */ }
    try { fs.unlinkSync(path.join(ROOT, lf)); } catch { /* ignore */ }
  }
}
ok('sse-capacity', mcpServer.includes('function sseMaxClients') && mcpServer.includes('sseClients: sseClients.size') && !mcpServer.includes('const SSE_MAX') && mcpServer.includes('Number(c.sseMaxClients)'), 'sse capacity not configurable');
ok('status-cache-readonly', (server.match(/markCachedDelivered\(/g) || []).length === 1 && !server.includes("markTaskDelivered(task.taskId, 'poll')"), 'glm_status(taskId) must not mark delivered');
ok('version-0811', pkg.version === '0.8.11', String(pkg.version));

console.log(JSON.stringify({ pass, fail }));
process.exitCode = fail ? 1 : 0;
