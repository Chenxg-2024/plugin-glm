// 0.11.6 F7/T-10：A23 会话丢失自动重建续跑（rebind-and-resume）测试（沙盘注入，不碰真实 Chrome/运行数据）
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as st from './lib/server-tools.mjs';
import * as store from './lib/task-store.mjs';
import * as as from './lib/agent-sessions.mjs';
import * as cache from './lib/task-result-cache.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let pass = 0, fail = 0;
const ok = (n, c, x = '') => { if (c) { pass++; console.log('PASS ' + n); } else { fail++; console.log('FAIL ' + n + ' :: ' + String(x).slice(0, 600)); } };
const stamp = process.pid + '-' + Date.now();
const relTasks = path.join('output', 'tmp', 'test-a23-tasks-' + stamp + '.json');
const relAgents = path.join('output', 'tmp', 'test-a23-agents-' + stamp + '.json');
const relCache = path.join('output', 'tmp', 'test-a23-cache-' + stamp + '.json');
const T0 = Date.parse('2026-12-26T00:00:00Z');
try {
  store.configureTaskStorage({ file: relTasks, logFile: path.join('output', 'tmp', 'test-a23.log') });
  cache.configureResultCacheStorage({ file: relCache });
  if (typeof as.configureTestStorage === 'function') as.configureTestStorage({ file: relAgents, noLock: true });
} catch { /* ignore */ }

try {
  // 分类：conversation-deleted → action rebind
  {
    const e = Object.assign(new Error('原会话已被删除或不存在'), { code: 'conversation-deleted' });
    const c = st.classifyTaskFailure(e, { status: 'running', phase: 'recover-wait' });
    ok('a23-classify-rebind', c && c.action === 'rebind' && c.errorCode === 'conversation-deleted' && c.recoveryAction === 'rebind', JSON.stringify(c));
  }
  // 不上限：确认删除 → 建新会话/改绑/同 taskId 重发（模板注入）
  {
    st.resetRebindBreaker();
    const calls = { close: 0, begin: 0, commit: 0, launch: 0 };
    st.configureRebindTest({
      harvest: async () => ({ ok: false }),
      closeTab: async () => { calls.close++; },
      beginAllocation: () => { calls.begin++; return { txnId: 'txn-a23-1' }; },
      createPage: async () => ({ id: 'pg-a23-1', webSocketDebuggerUrl: 'ws://stub-a23' }),
      waitProbe: async () => ({ ok: true }),
      commitAllocation: () => { calls.commit++; return { conversationId: 'cid-a23-new' }; },
      abortAllocation: () => {},
      launch: () => { calls.launch++; },
    });
    await store.createTask({ taskId: 't-a23-ok', agentId: 'ag-a23', kind: 'ask', prompt: 'q', status: 'running', phase: 'waiting_answer', cid: 'cid-a23-old', conversationId: 'cid-a23-old', requestHash: 'rh-a23', attempt: 1, sendSubmitAt: new Date(T0).toISOString(), sendBinding: { x: 1 }, lease: { ownerPid: 1 }, userMsgBaseline: 2, assistantMsgBaseline: 2 });
    const before = store.getTask('t-a23-ok');
    const r = await st.rebindTaskAfterConversationLost(store.getTask('t-a23-ok'), { where: 'test', oldCid: 'cid-a23-old', now: T0 });
    const a = store.getTask('t-a23-ok');
    ok('a23-rebind-happy-same-task', r && r.ok && r.rebound && r.taskId === 't-a23-ok' && a.taskId === 't-a23-ok' && a.status === 'queued' && a.phase === 'rebind-requeue' && a.rebindCount === 1 && a.attempt === before.attempt && a.chainId === 't-a23-ok' && a.cid === 'cid-a23-new' && a.conversationId === 'cid-a23-new' && a.requestHash === 'rh-a23' && Array.isArray(a.rebindHistory) && a.rebindHistory.length === 1 && a.rebindHistory[0].oldCid === 'cid-a23-old' && a.rebindHistory[0].newCid === 'cid-a23-new' && a.rebindExempt === true && calls.begin === 1 && calls.commit === 1 && calls.launch === 1, JSON.stringify({ r, a: { st: a.status, ph: a.phase, rc: a.rebindCount, at: a.attempt, cid: a.cid, rh: a.rebindExempt }, calls }));
    ok('a23-rebind-clears-send-evidence-and-baseline', a.sendSubmitAt === '' && a.sendBinding === null && a.lease === null && a.userMsgBaseline === 0 && a.assistantMsgBaseline === 0 && a.latestBaseline && typeof a.latestBaseline === 'object' && a.latestBaseline.userMsgBaseline === 0 && a.progress && a.progress.stage === 'rebind-requeued', JSON.stringify({ ss: a.sendSubmitAt, sb: a.sendBinding, lb: a.latestBaseline, pg: a.progress }));
    ok('a23-rebind-exempt-dedup-flag', a.rebindExempt === true && store.readTasks().tasks['t-a23-ok'].rebindExempt === true);
    // 上限 2：第三次触发 → suspended(rebind-exhausted)
    await store.updateTask('t-a23-ok', { status: 'running', phase: 'waiting_answer', rebindCount: 2, rebindExempt: false });
    const rLim = await st.rebindTaskAfterConversationLost(store.getTask('t-a23-ok'), { where: 'test', oldCid: 'cid-a23-new', now: T0 + 1000 });
    const aLim = store.getTask('t-a23-ok');
    ok('a23-rebind-max-exhausted-suspended', rLim && rLim.suspended === true && rLim.reason === 'rebind-exhausted' && aLim.status === 'suspended' && aLim.suspendReason === 'rebind-exhausted' && aLim.rebindCount === 2, JSON.stringify({ rLim, st: aLim.status, sr: aLim.suspendReason }));
  }
  // 建页失败 → suspended(session-create-failed)，不 failed
  {
    st.resetRebindBreaker();
    st.configureRebindTest({ harvest: async () => ({ ok: false }), createPage: async () => { throw new Error('boom-page'); }, beginAllocation: () => ({ txnId: 'txn-f' }), abortAllocation: () => {}, closeTab: async () => {}, launch: () => {}, commitAllocation: () => ({}) });
    await store.createTask({ taskId: 't-a23-fail', agentId: 'ag-a23', kind: 'ask', prompt: 'q', status: 'running', phase: 'waiting_answer', cid: 'cid-f', conversationId: 'cid-f' });
    const rf = await st.rebindTaskAfterConversationLost(store.getTask('t-a23-fail'), { where: 'test', now: T0 + 2000 });
    const af = store.getTask('t-a23-fail');
    ok('a23-rebind-create-fail-suspended', rf && rf.suspended === true && rf.reason === 'session-create-failed' && af.status === 'suspended' && af.suspendReason === 'session-create-failed', JSON.stringify({ rf, st: af.status, sr: af.suspendReason }));
    // rebind 锁：同 task 进行中再次调用被拒
    await store.createTask({ taskId: 't-a23-lock', agentId: 'ag-a23', kind: 'ask', prompt: 'q', status: 'running', phase: 'waiting_answer', cid: 'cid-l', conversationId: 'cid-l' });
    let releaseFirst; const first = st.rebindTaskAfterConversationLost(store.getTask('t-a23-lock'), { where: 'test-lock', now: T0 });
    const second = await st.rebindTaskAfterConversationLost(store.getTask('t-a23-lock'), { where: 'test-lock2', now: T0 + 1 });
    const firstRes = await first;
    ok('a23-rebuild-lock-single-writer', second && second.skipped === 'rebind-locked' && firstRes && firstRes.suspended === true, JSON.stringify({ second, firstRes }));
  }
  // 先收割：旧会话有完整答案 → done + 写缓存，不重建
  {
    st.resetRebindBreaker();
    const call = { begin: 0 };
    st.configureRebindTest({ harvest: async () => ({ ok: true, mode: 'harvest', answer: 'HARVESTED-ANSWER', pageId: 'pg-h' }), closeTab: async () => {}, beginAllocation: () => { call.begin++; return { txnId: 'x' }; }, createPage: async () => ({ id: 'pg-x', webSocketDebuggerUrl: 'ws://x' }), waitProbe: async () => ({ ok: true }), commitAllocation: () => ({ conversationId: 'cid-x' }), abortAllocation: () => {}, launch: () => {} });
    await store.createTask({ taskId: 't-a23-harvest', agentId: 'ag-a23', kind: 'ask', prompt: 'q', status: 'running', phase: 'recover-wait', cid: 'cid-h', conversationId: 'cid-h', requestHash: 'rh-h' });
    const rh = await st.rebindTaskAfterConversationLost(store.getTask('t-a23-harvest'), { where: 'test', oldCid: 'cid-h', now: T0 + 5000 });
    const ah = store.getTask('t-a23-harvest');
    ok('a23-harvest-first-done-with-cache', rh && rh.harvested === true && ah.status === 'done' && ah.result === 'HARVESTED-ANSWER' && call.begin === 0 && (cache.getResult('t-a23-harvest', { now: T0 + 5000 }) || {}).result === 'HARVESTED-ANSWER', JSON.stringify({ rh, st: ah.status, res: ah.result, begin: call.begin, cache: cache.getResult('t-a23-harvest', { now: T0 + 5000 }) }));
  }
  // 软恢复：会话可重开无完整答案 → 不重建，回原会话继续
  {
    st.resetRebindBreaker();
    let beginCalls = 0;
    st.configureRebindTest({ harvest: async () => ({ ok: true, mode: 'soft', pageId: 'pg-soft' }), closeTab: async () => {}, beginAllocation: () => { beginCalls++; return { txnId: 'x' }; }, createPage: async () => ({ id: 'pg-x', webSocketDebuggerUrl: 'ws://x' }), waitProbe: async () => ({ ok: true }), commitAllocation: () => ({ conversationId: 'cid-x' }), abortAllocation: () => {}, launch: () => {} });
    await store.createTask({ taskId: 't-a23-soft', agentId: 'ag-a23-soft', kind: 'ask', prompt: 'q', status: 'running', phase: 'recover-wait', cid: 'cid-soft', conversationId: 'cid-soft' });
    const rs = await st.rebindTaskAfterConversationLost(store.getTask('t-a23-soft'), { where: 'test', oldCid: 'cid-soft', now: T0 + 6000 });
    const asf = store.getTask('t-a23-soft');
    ok('a23-soft-recover-no-rebuild', rs && rs.soft === true && asf.status === 'running' && asf.phase === 'recover-wait' && asf.cid === 'cid-soft' && asf.reason === 'soft-recover' && beginCalls === 0, JSON.stringify({ rs, st: asf.status, ph: asf.phase, reason: asf.reason, beginCalls }));
  }
  // 熔断：3 次失败 → blocked_rebuild_breaker；到期 sweep → 首个半开回队（rebindProbe），其余保持 blocked；试探失败重新熔断
  {
    st.resetRebindBreaker();
    const failHooks = { harvest: async () => ({ ok: false }), createPage: async () => { throw new Error('boom'); }, beginAllocation: () => ({ txnId: 'tx' }), abortAllocation: () => {}, closeTab: async () => {}, launch: () => {}, commitAllocation: () => ({}) };
    st.configureRebindTest(failHooks);
    for (const id of ['t-a23-b1', 't-a23-b2', 't-a23-b3']) {
      await store.createTask({ taskId: id, agentId: 'ag-b', kind: 'ask', prompt: 'q', status: 'running', phase: 'waiting_answer', cid: 'c-' + id, conversationId: 'c-' + id });
      await st.rebindTaskAfterConversationLost(store.getTask(id), { where: 'test', now: T0 + 10000 });
    }
    const snapOpen = st.rebindBreakerSnapshot(T0 + 10001);
    await store.createTask({ taskId: 't-a23-b4', agentId: 'ag-b', kind: 'ask', prompt: 'q', status: 'running', phase: 'waiting_answer', cid: 'c4', conversationId: 'c4' });
    const rb = await st.rebindTaskAfterConversationLost(store.getTask('t-a23-b4'), { where: 'test', now: T0 + 10002 });
    const b4 = store.getTask('t-a23-b4');
    ok('a23-backoff-breaker-scope-only-rebind', snapOpen.open === true && rb && rb.blocked === true && b4.status === 'blocked' && b4.phase === 'blocked_rebuild_breaker' && b4.errorCode === 'rebuild_breaker_open', JSON.stringify({ snapOpen, rb, st: b4.status, ph: b4.phase }));
    for (const id of ['t-a23-b5', 't-a23-b6']) {
      await store.createTask({ taskId: id, agentId: 'ag-b', kind: 'ask', prompt: 'q', status: 'running', phase: 'waiting_answer', cid: 'c-' + id, conversationId: 'c-' + id });
      await st.rebindTaskAfterConversationLost(store.getTask(id), { where: 'test', now: T0 + 10003 });
    }
    // 普通新任务不受影响：直接 createTask queued 正常
    const normal = await store.createTask({ taskId: 't-a23-normal', agentId: 'ag-b', kind: 'ask', prompt: 'q2', status: 'queued', phase: 'queued' });
    ok('a23-breaker-normal-new-task-unaffected', normal && normal.status === 'queued', JSON.stringify(normal && normal.status));
    // 到期 sweep：首个 blocked → queued probe；其余保持 blocked
    const sw = await st.rebindBreakerSweep({ now: T0 + 10000 + 1800001 });
    const probeId = sw && sw.probe;
    const pT = probeId ? store.getTask(probeId) : null;
    const others = ['t-a23-b4', 't-a23-b5', 't-a23-b6'].filter((x) => x !== probeId).map((x) => store.getTask(x));
    ok('a23-breaker-expire-requeue-half-open', sw && sw.ok && probeId && pT && pT.status === 'queued' && pT.phase === 'rebind-requeue' && pT.rebindProbe === true && others.length === 2 && others.every((t) => t && t.status === 'blocked' && t.phase === 'blocked_rebuild_breaker'), JSON.stringify({ sw, p: pT && { s: pT.status, ph: pT.phase, pr: pT.rebindProbe }, o: others.map((t) => t && t.status) }));
    // 试探失败 → 重新熔断：用 failHooks 调 rebind(probeTask)
    const rProbeFail = await st.rebindTaskAfterConversationLost(pT, { where: 'probe', now: T0 + 10000 + 1800002 });
    const snap2 = st.rebindBreakerSnapshot(T0 + 10000 + 1800003);
    const stillBlocked = ['t-a23-b4', 't-a23-b5', 't-a23-b6'].filter((x) => x !== probeId).every((x) => store.getTask(x).status === 'blocked');
    ok('a23-breaker-probe-fail-reopens', rProbeFail && rProbeFail.suspended === true && snap2.open === true && stillBlocked === true, JSON.stringify({ rProbeFail, snap2, stillBlocked }));
    // 试探成功 → 放行其余：先到期 sweep 再让 probe 成功
    const sw2 = await st.rebindBreakerSweep({ now: T0 + 10000 + 1800002 + 1800001 });
    const probe2 = sw2 && sw2.probe ? store.getTask(sw2.probe) : null;
    st.configureRebindTest({ harvest: async () => ({ ok: false }), createPage: async () => ({ id: 'pg-ok', webSocketDebuggerUrl: 'ws://ok' }), beginAllocation: () => ({ txnId: 'tok' }), commitAllocation: () => ({ conversationId: 'cid-ok' }), abortAllocation: () => {}, closeTab: async () => {}, launch: () => {}, waitProbe: async () => ({ ok: true }) });
    const rProbeOk = probe2 ? await st.rebindTaskAfterConversationLost(probe2, { where: 'probe', now: T0 + 10000 + 1800002 + 1800002 }) : null;
    const restB6 = store.getTask('t-a23-b6');
    const b4After = store.getTask('t-a23-b4');
    ok('a23-breaker-probe-success-releases', rProbeOk && rProbeOk.ok && probe2 && probe2.taskId === 't-a23-b5' && restB6 && restB6.status === 'queued' && restB6.phase === 'rebind-requeue' && b4After && b4After.status === 'suspended', JSON.stringify({ rProbeOk, probe2: probe2 && probe2.taskId, b6: restB6 && { s: restB6.status, ph: restB6.phase }, b4: b4After && b4After.status }));
    st.resetRebindBreaker();
  }
  // chainId 幂等收口 + 来源矩阵纯函数
  {
    const tasks = {
      a: { taskId: 'a', chainId: 'chain-x', status: 'done', result: 'A', finishedAt: '2026-12-26T01:00:00Z' },
      b: { taskId: 'b', chainId: 'chain-x', status: 'running', result: '' },
      c: { taskId: 'c', chainId: 'chain-y', status: 'done', result: 'C' },
    };
    const w = st.chainCompletionWinner(tasks, tasks.b);
    ok('a23-chainid-idempotent-winner', w && w.taskId === 'a', JSON.stringify(w));
    ok('a23-decide-stop-source-matrix',
      st.decideStopSource({ hasAgentCancel: true, hasStopMarker: true }).action === 'canceled'
      && st.decideStopSource({ hasStopMarker: true, hasSelfAction: false, retryCount: 0 }).action === 'suspend' && st.decideStopSource({ hasStopMarker: true }).suspendReason === 'user-cancel'
      && st.decideStopSource({ hasSelfAction: true, hasStopMarker: true }).action === 'recover'
      && st.decideStopSource({ hasStopMarker: false, retryCount: 0, retryMax: 1 }).action === 'retry'
      && st.decideStopSource({ hasStopMarker: false, retryCount: 1, retryMax: 1 }).action === 'suspend' && st.decideStopSource({ hasStopMarker: false, retryCount: 1, retryMax: 1 }).suspendReason === 'unknown-cancel');
  }
  // 0.11.6 补正：defaultHarvestOldSession 三分支（空页→ok:false 走重建；完整答案→harvest；思考中→soft；探测失败→ok:false）
  {
    const closes = [];
    let hvMode = 'empty';
    const mkHooks = (probeOk = true) => ({
      createPage: async () => ({ id: 'pg-hv', webSocketDebuggerUrl: 'ws://hv' }),
      waitProbe: async () => ({ ok: probeOk }),
      evaluate: async () => (hvMode === 'empty' ? '{"u":0,"a":0}' : '{"u":1,"a":1}'),
      pageAnswerState: async () => (hvMode === 'harvest' ? { ok: true, lastAnswer: 'COMPLETE-ANSWER' } : { ok: true, lastAnswer: '正在思考' }),
      closeTab: async (id, reason) => { closes.push(id + ':' + reason); },
    });
    st.configureHarvestTest(mkHooks(true));
    const hEmpty = await st.defaultHarvestOldSession('ag-h', 'cid-h', {});
    hvMode = 'harvest';
    const hHarvest = await st.defaultHarvestOldSession('ag-h', 'cid-h', {});
    hvMode = 'soft';
    const hSoft = await st.defaultHarvestOldSession('ag-h', 'cid-h', {});
    st.configureHarvestTest(mkHooks(false));
    const hProbeFail = await st.defaultHarvestOldSession('ag-h', 'cid-h', {});
    st.configureHarvestTest(null);
    ok('a23-harvest-empty-page-falls-to-rebuild', hEmpty && hEmpty.ok === false && closes.includes('pg-hv:harvest-empty-deleted'), JSON.stringify({ hEmpty, closes }));
    ok('a23-harvest-complete-answer', hHarvest && hHarvest.ok === true && hHarvest.mode === 'harvest' && hHarvest.answer === 'COMPLETE-ANSWER', JSON.stringify(hHarvest));
    ok('a23-harvest-thinking-soft-recover', hSoft && hSoft.ok === true && hSoft.mode === 'soft', JSON.stringify(hSoft));
    ok('a23-harvest-probe-fail-skip', hProbeFail && hProbeFail.ok === false && closes.includes('pg-hv:harvest-not-ready'), JSON.stringify({ hProbeFail, closes }));
  }
} finally {
  try { st.configureRebindTest(null); st.configureHarvestTest(null); st.resetRebindBreaker(); } catch { /* ignore */ }
  for (const r of [relTasks, relAgents, relCache]) { try { fs.rmSync(path.join(ROOT, r), { force: true }); fs.rmSync(path.join(ROOT, r + '.bak'), { force: true }); } catch { /* ignore */ } }
  try { fs.rmSync(path.join(ROOT, 'output', 'tmp', 'test-a23.log'), { force: true }); fs.rmSync(path.join(ROOT, 'output', 'tmp', 'test-a23.log.bak'), { force: true }); } catch { /* ignore */ }
}
console.log(JSON.stringify({ pass, fail }));
process.exit(fail ? 1 : 0);
