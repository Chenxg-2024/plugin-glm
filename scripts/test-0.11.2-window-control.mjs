// 0.11.2 窗口管控 P0 热修回归：活跃任务页不被 idle 回收 / 登记表完整性 / 实页上限口径 / 同 cid 安全复用 / retrying 接管与终态。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { configureTaskStorage, createTask, updateTask, getTask, mutateTasks, finalizeTask } from './lib/task-store.mjs';
import { configureDiagnosticsStorage } from './lib/task-diagnostics.mjs';
import { configureSchedulerTest, runSchedulerTick } from './lib/task-scheduler.mjs';
import { configureTabStorage, registerTab, touchTab, tabsHealth } from './lib/tab-registry.mjs';
import {
  decideReclaim, countLiveManagedChatPages, pickRegisteredRecoveryTarget, chooseCalibratedWindow,
} from './lib/agent-sessions.mjs';
import { reconcileTaskDelivery, expireStaleTasks, pickAttachableReviewTask } from './lib/server-tools.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-0112-window-'));
let pass = 0;
let fail = 0;
const ok = (name, cond, extra = '') => {
  if (cond) { pass++; console.log('PASS ' + name); } else { fail++; console.log('FAIL ' + name + (extra ? ' :: ' + String(extra).slice(0, 700) : '')); }
};
const isoAgo = (ms) => new Date(Date.now() - ms).toISOString();

configureTaskStorage({ file: path.join(TMP, 'tasks.json'), logFile: path.join(TMP, 'scheduler.log') });
configureDiagnosticsStorage({ dir: path.join(TMP, 'diagnostics'), lockFile: path.join(TMP, 'diagnostics.lock'), logFile: path.join(TMP, 'scheduler.log') });
configureTabStorage({ file: path.join(TMP, 'tabs.json'), noLock: true });

try {
  // ---------- 1) decideReclaim：queued/running 任务的 agent/cid 页不被 idle 回收 ----------
  const now = Date.now();
  const old = isoAgo(10 * 60000);
  const mkTab = (agentId, cid, extra = {}) => ({
    agentId, purpose: 'recover', source: 'recover', reclaimPolicy: 'always', createdBy: 'plugin',
    createdAt: old, lastActiveAt: old, windowId: 1, cid, url: 'https://chatglm.cn/chat/general/' + cid, ...extra,
  });
  const targets = [
    { id: 'tA', url: 'https://chatglm.cn/chat/general/cA' },
    { id: 'tB', url: 'https://chatglm.cn/chat/general/cB' },
  ];
  const cfg = { maxChatTabs: 6, idleCloseMinutes: 3, doneGraceMinutes: 1, minTabAgeSeconds: 60 };
  const r1 = decideReclaim({
    tabs: { tA: mkTab('a1', 'cA'), tB: mkTab('a2', 'cB') },
    agents: {}, targets, inFlight: [], now, cfg, busyAgents: ['a1'],
  });
  ok('reclaim-protect-busy-agent', !r1.toClose.some((x) => x.id === 'tA') && r1.toClose.some((x) => x.id === 'tB')
    && r1.decisions.some((d) => d.id === 'tA' && d.action === 'skip' && d.reason === 'agent-active'), JSON.stringify(r1));
  const r1b = decideReclaim({
    tabs: { tA: mkTab('a1', 'cA'), tB: mkTab('a2', 'cB') },
    agents: {}, targets, inFlight: [], now, cfg, busyCids: ['cB'],
  });
  ok('reclaim-protect-busy-cid', !r1b.toClose.some((x) => x.id === 'tB') && r1b.toClose.some((x) => x.id === 'tA'), JSON.stringify(r1b));

  // 上限回收不得挑中活跃任务页
  const capTargets = [
    { id: 't1', url: 'https://chatglm.cn/chat/general/c1' },
    { id: 't2', url: 'https://chatglm.cn/chat/general/c2' },
    { id: 't3', url: 'https://chatglm.cn/chat/general/c3' },
  ];
  const capTabsFresh = {
    t1: mkTab('a1', 'c1', { lastActiveAt: new Date(now).toISOString(), createdAt: isoAgo(20 * 60000) }),
    t2: mkTab('a2', 'c2', { lastActiveAt: new Date(now).toISOString(), createdAt: isoAgo(12 * 60000) }),
    t3: mkTab('a3', 'c3', { lastActiveAt: new Date(now).toISOString(), createdAt: isoAgo(11 * 60000) }),
  };
  const r2 = decideReclaim({ tabs: capTabsFresh, agents: {}, targets: capTargets, inFlight: [], now, cfg: { ...cfg, maxChatTabs: 2 }, busyAgents: ['a1'] });
  ok('reclaim-cap-skips-busy-agent', !r2.toClose.some((x) => x.id === 't1') && r2.toClose.some((x) => x.reason === 'cap'), JSON.stringify(r2));

  // ---------- 2) 外域页（评审 P1-2）----------
  // 2a 刚建/年轻的插件页瞬时非 chatglm：不关、不注销（young 判定在 foreign 之前）
  const youngForeignTabs = { tY: mkTab('a9', '', { url: 'https://about.blank/', cid: '', createdAt: isoAgo(5000), lastActiveAt: isoAgo(5000) }) };
  const rYoung = decideReclaim({ tabs: youngForeignTabs, agents: {}, targets: [{ id: 'tY', url: 'about:blank' }], inFlight: [], now, cfg });
  ok('reclaim-foreign-young-keep', !rYoung.toClose.some((x) => x.id === 'tY') && !rYoung.decisions.some((d) => d.id === 'tY' && d.action === 'unregister'), JSON.stringify(rYoung));
  // 2b 插件创建的外域空闲页：进入 toClose（按普通回收关闭），不 unregister、不置 never
  const oldForeignTabs = { tF: mkTab('a9', '', { url: 'https://example.com/keep', cid: '' }) };
  const rOld = decideReclaim({ tabs: oldForeignTabs, agents: {}, targets: [{ id: 'tF', url: 'https://example.com/keep' }], inFlight: [], now, cfg });
  ok('reclaim-foreign-plugin-idle-close', rOld.toClose.some((x) => x.id === 'tF' && x.reason === 'foreign-url')
    && !rOld.decisions.some((d) => d.id === 'tF' && d.action === 'unregister'), JSON.stringify(rOld));
  // 2c 外部用户页（createdBy=external）：保留、不关、不注销
  const extForeignTabs = { tE: mkTab('', '', { url: 'https://example.com/user', cid: '', createdBy: 'external', source: 'external' }) };
  const rExt = decideReclaim({ tabs: extForeignTabs, agents: {}, targets: [{ id: 'tE', url: 'https://example.com/user' }], inFlight: [], now, cfg });
  ok('reclaim-foreign-external-keep', !rExt.toClose.some((x) => x.id === 'tE')
    && rExt.decisions.some((d) => d.id === 'tE' && d.action === 'keep' && (d.reason === 'external-user-page' || d.reason === 'foreign-external')), JSON.stringify(rExt));
  // 2d 外部用户 chatglm 会话页（createdBy=external，即使 reclaimPolicy=always）：保留、不回收
  const extChatTabs = { tC: mkTab('', 'cid-ext-12345', { createdBy: 'external', source: 'external', reclaimPolicy: 'always' }) };
  const rExtChat = decideReclaim({ tabs: extChatTabs, agents: {}, targets: [{ id: 'tC', url: 'https://chatglm.cn/chat/general/cid-ext-12345' }], inFlight: [], now, cfg });
  ok('reclaim-external-chatglm-keep', !rExtChat.toClose.some((x) => x.id === 'tC')
    && rExtChat.decisions.some((d) => d.id === 'tC' && d.action === 'keep' && d.reason === 'external-user-page'), JSON.stringify(rExtChat));

  // ---------- 3) 实页上限口径（评审 P1-1）：只数受管+孤儿，排除已登记 never / anchor ----------
  const liveTargets = [
    { id: 'm1', type: 'page', url: 'https://chatglm.cn/chat/general/c1' },
    { id: 'x1', type: 'page', url: 'https://chatglm.cn/chat/general/external' },
    { id: 'o1', type: 'page', url: 'https://chatglm.cn/chat/general/orphan' },
    { id: 'a1', type: 'page', url: 'https://chatglm.cn/' },
    { id: 'other', type: 'page', url: 'https://example.com/x' },
  ];
  const regTabs = {
    m1: { reclaimPolicy: 'always', purpose: 'recover' },
    x1: { reclaimPolicy: 'never', purpose: 'new' },
    a1: { reclaimPolicy: 'always', purpose: 'anchor' },
  };
  const liveCount = countLiveManagedChatPages(liveTargets, regTabs);
  ok('live-managed-count-excludes-never-anchor', liveCount === 2, 'count=' + liveCount);
  // P1-A：8 张页面场景——登记 6 条（5 受管+1 never+1 anchor）加 1 张未登记孤儿，共 8 张（5 受管+1 never+1 anchor+1 孤儿）
  const liveCapSet = [
    ...['c1', 'c2', 'c3', 'c4', 'c5'].map((c, i) => ({ id: 'mm' + i, type: 'page', url: 'https://chatglm.cn/chat/general/' + c })),
    { id: 'xx', type: 'page', url: 'https://chatglm.cn/chat/general/ext' },
    { id: 'aa', type: 'page', url: 'https://chatglm.cn/' },
    { id: 'oo', type: 'page', url: 'https://chatglm.cn/chat/general/orphan2' },
  ];
  const liveCapRegs = {
    mm0: { reclaimPolicy: 'always', purpose: 'recover' }, mm1: { reclaimPolicy: 'always', purpose: 'recover' },
    mm2: { reclaimPolicy: 'always', purpose: 'recover' }, mm3: { reclaimPolicy: 'always', purpose: 'recover' },
    mm4: { reclaimPolicy: 'always', purpose: 'recover' }, xx: { reclaimPolicy: 'never', purpose: 'new' },
    aa: { reclaimPolicy: 'always', purpose: 'anchor' },
  };
  const capLive = countLiveManagedChatPages(liveCapSet, liveCapRegs);
  const regManaged = Object.values(liveCapRegs).filter((x) => x.purpose !== 'anchor' && x.reclaimPolicy !== 'never').length;
  ok('live-managed-count-cap-blocks-with-orphan', capLive === 6 && Math.max(regManaged, capLive) >= 6, JSON.stringify({ capLive, regManaged }));

  // ---------- 4) 同 cid 恢复复用过滤（评审 P1-3）：排除外部/never/anchor/他 agent ----------
  const liveCidTests = [
    { id: 'p-own', type: 'page', url: 'https://chatglm.cn/chat/general/cid12345abcde' },
    { id: 'p-ext', type: 'page', url: 'https://chatglm.cn/chat/general/cid12345abcde' },
    { id: 'p-other', type: 'page', url: 'https://chatglm.cn/chat/general/cid12345abcde' },
  ];
  const tabsCid = {
    'p-ext': { cid: 'cid12345abcde', agentId: '', createdBy: 'plugin', source: 'external', reclaimPolicy: 'never', purpose: 'new' },
    'p-other': { cid: 'cid12345abcde', agentId: 'someone-else', createdBy: 'plugin', source: 'recover', reclaimPolicy: 'always', purpose: 'recover' },
    'p-own': { cid: 'cid12345abcde', agentId: 'me', createdBy: 'plugin', source: 'recover', reclaimPolicy: 'always', purpose: 'recover' },
  };
  const pickOwn = pickRegisteredRecoveryTarget({ tabs: tabsCid, live: liveCidTests, targetCid: 'cid12345abcde', agentId: 'me' });
  ok('recovery-pick-prefers-own-plugin', pickOwn && pickOwn.id === 'p-own', JSON.stringify(pickOwn));
  const tabsOnlyExternal = {
    'p-ext': { cid: 'cid12345abcde', agentId: '', createdBy: 'plugin', source: 'external', reclaimPolicy: 'never', purpose: 'new' },
    'p-ext2': { cid: 'cid12345abcde', agentId: '', createdBy: 'external', source: 'external', reclaimPolicy: 'always', purpose: 'recover' },
  };
  const pickExt = pickRegisteredRecoveryTarget({ tabs: tabsOnlyExternal, live: liveCidTests, targetCid: 'cid12345abcde', agentId: 'me' });
  ok('recovery-pick-excludes-external-never', pickExt === null, JSON.stringify(pickExt));
  const tabsOnlyOther = {
    'p-other': { cid: 'cid12345abcde', agentId: 'someone-else', createdBy: 'plugin', source: 'recover', reclaimPolicy: 'always', purpose: 'recover' },
  };
  const pickOther = pickRegisteredRecoveryTarget({ tabs: tabsOnlyOther, live: liveCidTests, targetCid: 'cid12345abcde', agentId: 'me' });
  ok('recovery-pick-other-agent-not-stolen', pickOther === null, JSON.stringify(pickOther));

  // ---------- 5) touchTab 支持 reclaimPolicy/purpose ----------
  registerTab('touch-1', { agentId: 'a1', purpose: 'recover', source: 'recover', reclaimPolicy: 'always', url: 'https://chatglm.cn/x', cid: 'cx', windowId: 1 });
  touchTab('touch-1', { reclaimPolicy: 'never', purpose: 'orphan' });
  const tt = (tabsHealth().tabs || {})['touch-1'] || {};
  ok('touch-tab-reclaim-fields', tt.reclaimPolicy === 'never' && tt.purpose === 'orphan', JSON.stringify(tt));

  // ---------- 6) reconcileTaskDelivery 不把 running+retrying 退避任务当 running-hung 反复重排 ----------
  await createTask({ taskId: 'rc-retrying', agentId: 'ra-retry', kind: 'ask', prompt: 'x', status: 'queued' });
  const futureEligible = new Date(Date.now() + 30000).toISOString();
  await updateTask('rc-retrying', {
    status: 'running', phase: 'retrying', reason: 'page-lost', errorCode: 'page-recovery-required',
    retryAttempts: 7, eligibleAt: futureEligible, targetId: 'missing-target', cid: '',
  });
  await mutateTasks((d) => { d.tasks['rc-retrying'].heartbeatAt = isoAgo(120000); });
  const before = getTask('rc-retrying');
  for (let i = 0; i < 3; i++) await reconcileTaskDelivery();
  const after = getTask('rc-retrying');
  ok('reconcile-skips-retrying', after.status === 'running' && after.phase === 'retrying' && Number(after.retryAttempts) === Number(before.retryAttempts)
    && after.errorCode === before.errorCode && after.eligibleAt === before.eligibleAt, JSON.stringify({ before: { r: before.retryAttempts, e: before.eligibleAt, p: before.phase }, after: { r: after.retryAttempts, e: after.eligibleAt, p: after.phase, ec: after.errorCode, st: after.status } }));

  // 仍处于真正执行态（phase=sending）且心跳超时的缺页任务，继续走 page-lost 处理（不被误跳过）
  await createTask({ taskId: 'rc-active', agentId: 'ra-active', kind: 'ask', prompt: 'x', status: 'queued' });
  await updateTask('rc-active', { status: 'running', phase: 'sending', targetId: 'missing-target-2', cid: '' });
  await mutateTasks((d) => { d.tasks['rc-active'].heartbeatAt = isoAgo(120000); });
  for (let i = 0; i < 3; i++) await reconcileTaskDelivery();
  const act = getTask('rc-active');
  ok('reconcile-active-still-handled', act.status === 'running' && act.phase === 'retrying' && act.errorCode === 'page-recovery-required', JSON.stringify({ st: act.status, ph: act.phase, ec: act.errorCode }));

  // ---------- 7) 调度器接管 retrying 与终态兜底（评审 P2-2） ----------
  configureTaskStorage({ file: path.join(TMP, 'sched-tasks.json'), logFile: path.join(TMP, 'scheduler.log') });
  configureSchedulerTest({ resetState: true });
  await createTask({ taskId: 'sch-retry', agentId: 'sa-retry', kind: 'ask', prompt: 'x', status: 'running', phase: 'retrying', retryAttempts: 2, eligibleAt: isoAgo(1000) });
  const ran = [];
  const tick = await runSchedulerTick({
    now: Date.now(), skipPrune: true,
    runner: async (task) => { ran.push(task.taskId); await finalizeTask(task.taskId, 'done', 'SCH-OK', ''); },
  });
  await new Promise((r) => setTimeout(r, 120));
  const schDone = getTask('sch-retry');
  ok('scheduler-takeover-retrying-eligible', tick.started.includes('sch-retry') && ran.includes('sch-retry')
    && schDone.status === 'done' && schDone.result === 'SCH-OK', JSON.stringify({ started: tick.started, ran, st: schDone.status, res: schDone.result }));

  await createTask({ taskId: 'sch-hard', agentId: 'sa-hard', kind: 'ask', prompt: 'x', status: 'running', phase: 'retrying', hardTimeoutSec: 5, eligibleAt: new Date(Date.now() + 60000).toISOString() });
  await mutateTasks((d) => { d.tasks['sch-hard'].createdAt = isoAgo(600000); d.tasks['sch-hard'].heartbeatAt = isoAgo(600000); });
  const tick2 = await runSchedulerTick({ now: Date.now(), noClaim: true, skipPrune: true });
  const schHard = getTask('sch-hard');
  ok('scheduler-hard-timeout-retrying-terminal', tick2.timedOut.includes('sch-hard') && schHard.status === 'timeout'
    && schHard.errorCode === 'hard-timeout' && schHard.phase === 'timeout', JSON.stringify({ timedOut: tick2.timedOut, st: schHard.status, ec: schHard.errorCode, ph: schHard.phase }));

  // ---------- 8) 任务生命周期过期收尾 + 同 agent review 挂接（并入 0.11.2 的 0.11.3 范围） ----------
  configureTaskStorage({ file: path.join(TMP, 'lifecycle-tasks.json'), logFile: path.join(TMP, 'scheduler.log') });
  const seedLife = async (id, patch) => {
    await createTask({ taskId: id, agentId: 'la-' + id, kind: 'review', version: '0.11.2', batch: 'life', title: 'T-' + id, prompt: 'x', status: 'queued' });
    await mutateTasks((d) => {
      Object.assign(d.tasks[id], patch);
      if (!patch.heartbeatAt) d.tasks[id].heartbeatAt = patch.updatedAt || patch.createdAt || isoAgo(2 * 3600000);
    });
  };
  await seedLife('lc-rw-old', { status: 'running', phase: 'recover-wait', createdAt: isoAgo(2 * 3600000), updatedAt: isoAgo(40 * 60000), recoverWaitSince: isoAgo(40 * 60000), retryAttempts: 1 });
  await seedLife('lc-rw-new', { status: 'running', phase: 'recover-wait', createdAt: isoAgo(10 * 60000), updatedAt: isoAgo(5 * 60000), recoverWaitSince: isoAgo(5 * 60000) });
  await seedLife('lc-sent-old', { status: 'running', phase: 'sent', createdAt: isoAgo(2 * 3600000), updatedAt: isoAgo(2 * 3600000) });
  await seedLife('lc-sent-new', { status: 'running', phase: 'sent', createdAt: isoAgo(10 * 60000), updatedAt: isoAgo(10 * 60000) });
  await seedLife('lc-block-old', { status: 'blocked', phase: 'blocked_runtime', errorCode: 'platform-waf-blocked', createdAt: isoAgo(30 * 3600000), updatedAt: isoAgo(30 * 3600000) });
  await seedLife('lc-block-new', { status: 'blocked', phase: 'blocked_runtime', errorCode: 'page-user-interference', createdAt: isoAgo(2 * 3600000), updatedAt: isoAgo(2 * 3600000) });
  await seedLife('lc-q-old', { status: 'queued', phase: 'received', createdAt: isoAgo(2 * 3600000), queuedAt: isoAgo(2 * 3600000) });
  await seedLife('lc-hard', { status: 'running', phase: 'recover-wait', createdAt: isoAgo(20 * 60000), updatedAt: isoAgo(20 * 60000), recoverWaitSince: isoAgo(20 * 60000), hardTimeoutSec: 600 });
  await seedLife('lc-hard-long', { status: 'running', phase: 'recover-wait', createdAt: isoAgo(2 * 3600000), updatedAt: isoAgo(40 * 60000), recoverWaitSince: isoAgo(40 * 60000), hardTimeoutSec: 7200 });
  await seedLife('lc-hard-blocked', { status: 'blocked', phase: 'blocked_runtime', errorCode: 'platform-waf-blocked', createdAt: isoAgo(30 * 3600000), updatedAt: isoAgo(30 * 3600000), hardTimeoutSec: 172800 });
  const lifeCfg = { taskMaxTtlSec: 3600, recoverWaitMaxSec: 1800, staleBlockedMaxAgeSec: 86400 };
  const exp1 = await expireStaleTasks({ now: Date.now(), cfg: lifeCfg });
  const lrow = (id) => getTask(id) || {};
  ok('expire-recover-wait-old', lrow('lc-rw-old').status === 'timeout' && lrow('lc-rw-old').errorCode === 'recover-wait-expired' && /重新提交/.test(String(lrow('lc-rw-old').nextAction || '')), JSON.stringify({ s: lrow('lc-rw-old').status, e: lrow('lc-rw-old').errorCode, n: lrow('lc-rw-old').nextAction }));
  ok('expire-keeps-fresh-recover-wait', lrow('lc-rw-new').status === 'running' && lrow('lc-rw-new').phase === 'recover-wait', JSON.stringify({ s: lrow('lc-rw-new').status, p: lrow('lc-rw-new').phase }));
  ok('expire-running-ttl', lrow('lc-sent-old').status === 'timeout' && lrow('lc-sent-old').errorCode === 'task-ttl-expired' && lrow('lc-sent-new').status === 'running', JSON.stringify({ old: lrow('lc-sent-old').errorCode, neu: lrow('lc-sent-new').status }));
  ok('expire-blocked-stale', lrow('lc-block-old').status === 'timeout' && lrow('lc-block-old').errorCode === 'blocked-stale-expired' && lrow('lc-block-new').status === 'blocked', JSON.stringify({ old: lrow('lc-block-old').errorCode, neu: lrow('lc-block-new').status }));
  ok('expire-queued-ttl', lrow('lc-q-old').status === 'timeout' && lrow('lc-q-old').errorCode === 'task-ttl-expired', JSON.stringify({ s: lrow('lc-q-old').status, e: lrow('lc-q-old').errorCode }));
  ok('expire-skips-hard-timeout-task', lrow('lc-hard').status === 'running' && lrow('lc-hard-long').status === 'running' && lrow('lc-hard-blocked').status === 'blocked' && !exp1.expired.some((x) => ['lc-hard', 'lc-hard-long', 'lc-hard-blocked'].includes(x.taskId)) && exp1.expired.length === 4, JSON.stringify({ hard: lrow('lc-hard').status, long: lrow('lc-hard-long').status, blk: lrow('lc-hard-blocked').status, expired: exp1.expired.map((x) => x.taskId) }));

  // 运行期（调度器 tick 60s 节流）：超期任务落终态；心跳新鲜 running 不误杀；blocked 超硬超时由调度器落 hard-timeout（R4 P1）
  configureSchedulerTest({ resetState: true });
  await seedLife('lc-rt-old', { status: 'running', phase: 'sent', createdAt: isoAgo(2 * 3600000), updatedAt: isoAgo(2 * 3600000), heartbeatAt: isoAgo(2 * 3600000) });
  await seedLife('lc-rt-fresh-hb', { status: 'running', phase: 'sent', createdAt: isoAgo(2 * 3600000), updatedAt: isoAgo(2 * 3600000), heartbeatAt: isoAgo(10 * 1000) });
  await seedLife('lc-rt-blocked-hard', { status: 'blocked', phase: 'blocked_runtime', errorCode: 'platform-waf-blocked', createdAt: isoAgo(30 * 3600000), updatedAt: isoAgo(30 * 3600000), hardTimeoutSec: 60 });
  const rtTick = await runSchedulerTick({ now: Date.now(), noClaim: true, skipPrune: true });
  const rtOld = getTask('lc-rt-old') || {};
  const rtFresh = getTask('lc-rt-fresh-hb') || {};
  const rtHard = getTask('lc-rt-blocked-hard') || {};
  ok('runtime-tick-expires-stale-task', rtOld.status === 'timeout' && rtOld.errorCode === 'task-ttl-expired' && rtTick.expired.some((x) => x.taskId === 'lc-rt-old'), JSON.stringify({ st: rtOld.status, ec: rtOld.errorCode, expired: rtTick.expired }));
  ok('runtime-tick-keeps-fresh-heartbeat', rtFresh.status === 'running' && rtFresh.errorCode !== 'task-ttl-expired', JSON.stringify({ st: rtFresh.status, ec: rtFresh.errorCode }));
  ok('scheduler-hard-timeout-blocked-terminal', rtHard.status === 'timeout' && rtHard.errorCode === 'hard-timeout' && rtTick.timedOut.includes('lc-rt-blocked-hard'), JSON.stringify({ st: rtHard.status, ec: rtHard.errorCode, timedOut: rtTick.timedOut }));

  // 窗口校准排序：池窗口优先（即使非池窗口页更多/更新）→ 页数 → 最近活跃（R4 P2-A）
  const tCal = Date.now();
  const calPoolA = chooseCalibratedWindow([
    { windowId: 202, pages: 1, latest: tCal },
    { windowId: 101, pages: 1, latest: tCal - 60000 },
  ], [101]);
  const calPoolMore = chooseCalibratedWindow([
    { windowId: 302, pages: 5, latest: tCal },
    { windowId: 101, pages: 1, latest: tCal - 3600000 },
  ], [101]);
  const calNoPool = chooseCalibratedWindow([
    { windowId: 301, pages: 1, latest: tCal },
    { windowId: 402, pages: 2, latest: tCal - 1000 },
  ], [999]);
  ok('calibrate-window-prefers-pool', calPoolA === 101 && calPoolMore === 101 && calNoPool === 402, JSON.stringify({ calPoolA, calPoolMore, calNoPool }));
  const tnow = Date.now();
  const atk = {
    a1: { taskId: 'a1', agentId: 'ag1', kind: 'review', version: '0.11.2', title: '同名评审', status: 'queued', createdAt: new Date(tnow - 60000).toISOString() },
    a2: { taskId: 'a2', agentId: 'ag1', kind: 'review', version: '0.11.2', title: '同名评审', status: 'running', createdAt: new Date(tnow - 30000).toISOString() },
    a3: { taskId: 'a3', agentId: 'ag1', kind: 'review', version: '0.11.2', title: '同名评审', status: 'done', createdAt: new Date(tnow - 10000).toISOString() },
    a4: { taskId: 'a4', agentId: 'ag1', kind: 'ask', version: '0.11.2', title: '同名评审', status: 'running', createdAt: new Date(tnow - 5000).toISOString() },
  };
  const attach = pickAttachableReviewTask(atk, { agentId: 'ag1', kind: 'review', version: '0.11.2', title: '同名评审' });
  ok('attach-review-active-reused', attach && attach.taskId === 'a2', JSON.stringify(attach));
  const attachNone = pickAttachableReviewTask({ a3: atk.a3 }, { agentId: 'ag1', kind: 'review', version: '0.11.2', title: '同名评审' });
  const attachAsk = pickAttachableReviewTask(atk, { agentId: 'ag1', kind: 'ask', version: '0.11.2', title: '同名评审' });
  ok('attach-review-only-nonterminal-review', attachNone === null && attachAsk === null, JSON.stringify({ attachNone, attachAsk }));
  const attachDiffIns = pickAttachableReviewTask(
    { a5: { ...atk.a2, taskId: 'a5', instruction: '评审 B' } },
    { agentId: 'ag1', kind: 'review', version: '0.11.2', title: '同名评审', instruction: '评审 A' },
  );
  const attachDiffFiles = pickAttachableReviewTask(
    { a6: { ...atk.a2, taskId: 'a6', requestFiles: [{ name: 'x.txt', sha256: 'aaa' }] } },
    { agentId: 'ag1', kind: 'review', version: '0.11.2', title: '同名评审', requestFiles: [{ name: 'x.txt', sha256: 'bbb' }] },
  );
  const attachSameIns = pickAttachableReviewTask(
    { a7: { ...atk.a2, taskId: 'a7', instruction: '评审 A', requestFiles: [{ name: 'x.txt', sha256: 'aaa' }] } },
    { agentId: 'ag1', kind: 'review', version: '0.11.2', title: '同名评审', instruction: '评审 A', requestFiles: [{ name: 'x.txt', sha256: 'aaa' }] },
  );
  ok('attach-review-requires-same-content', attachDiffIns === null && attachDiffFiles === null && attachSameIns && attachSameIns.taskId === 'a7', JSON.stringify({ ins: attachDiffIns && attachDiffIns.taskId, files: attachDiffFiles && attachDiffFiles.taskId, same: attachSameIns && attachSameIns.taskId }));
  const idleSrc = fs.readFileSync(path.join(ROOT, 'scripts', 'lib', 'idle-watchdog.mjs'), 'utf8');
  const srvSrc = fs.readFileSync(path.join(ROOT, 'scripts', 'lib', 'server-tools.mjs'), 'utf8');
  const winSrc = fs.readFileSync(path.join(ROOT, 'scripts', 'lib', 'agent-sessions.mjs'), 'utf8');
  const schedSrc = fs.readFileSync(path.join(ROOT, 'scripts', 'lib', 'task-scheduler.mjs'), 'utf8');
  const storeSrc = fs.readFileSync(path.join(ROOT, 'scripts', 'lib', 'task-store.mjs'), 'utf8');
  const iCons = idleSrc.indexOf('await consolidateRegisteredWindows(now, targets, tasks)');
  const iActive = idleSrc.indexOf('if (active) {', idleSrc.indexOf('let adopted = 0;'));
  ok('src-lifecycle-window-wiring', /await expireStaleTasks\(\)/.test(srvSrc) && /pickAttachableReviewTask\(readTasks\(\)\.tasks/.test(srvSrc)
    && /duplicateDecision !== 'new'/.test(srvSrc) && /=== 'external'/.test(idleSrc)
    && /await expireStaleTasks\(\{ now \}\)/.test(schedSrc) && /lastExpireSweepAt/.test(schedSrc) && /export async function expireStaleTasks/.test(storeSrc)
    && /const picked = chooseCalibratedWindow\(/.test(winSrc) && /heartbeatAt \|\| t\.updatedAt/.test(storeSrc)
    && /cleanupReleasedLockArtifacts\(/.test(schedSrc)
    && iCons > 0 && iActive > iCons && /windowPool: \[canonical\]/.test(idleSrc) && /busyCids\.has/.test(idleSrc),
    JSON.stringify({ expire: /await expireStaleTasks\(\)/.test(srvSrc), attach: /pickAttachableReviewTask\(readTasks\(\)\.tasks/.test(srvSrc), runtimeSweep: /await expireStaleTasks\(\{ now \}\)/.test(schedSrc), iCons, iActive, pool: /const picked = chooseCalibratedWindow\(/.test(winSrc) }));

  // ---------- 9) 源码约束：禁止“注销不关页”与吞掉登记失败 ----------
  const src = fs.readFileSync(path.join(ROOT, 'scripts', 'lib', 'agent-sessions.mjs'), 'utf8');
  ok('src-no-unregister-old-without-close', !/unregisterTab\(oldTargetId\)/.test(src), 'oldTargetId still unregistered without closing');
  ok('src-no-unregister-draft-without-close', !/markTabIdle\(item\.id\);\s*unregisterTab\(item\.id\)/.test(src), 'reclaim draft branch still unregisters without closing');
  ok('src-register-failure-audited', /register-failed/.test(src), 'register failure not audited/closed');
  ok('src-live-cap-helper-used', /return countLiveManagedChatPages\(inWindow/.test(src), 'create path does not use countLiveManagedChatPages(inWindow)');
  ok('src-imports-window-helper-and-probe-audit', /import \{[^}]*getWindowForTarget[^}]*\} from '\.\/cdp\.mjs'/.test(src)
    && /import \{[^}]*readMeta[^}]*\} from '\.\/tab-registry\.mjs'/.test(src)
    && /live-chat-pages-probe-failed/.test(src) && /preferredWindowId/.test(src)
    && /visibilityState/.test(src) && /hasFocus/.test(src), 'missing imports or probe audit/windowId/visibility evidence');
} finally {
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ }
}
console.log(JSON.stringify({ pass, fail }));
process.exitCode = fail ? 1 : 0;
