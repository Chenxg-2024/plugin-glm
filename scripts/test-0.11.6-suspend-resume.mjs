// 0.11.6 F7/T-10：A24/A25 挂起 / 恢复 / 取消两源 / 自动关联 测试（沙盘注入）
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as st from './lib/server-tools.mjs';
import * as store from './lib/task-store.mjs';
import * as as from './lib/agent-sessions.mjs';
import * as cache from './lib/task-result-cache.mjs';
import * as sal from './lib/self-action-log.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let pass = 0, fail = 0;
const ok = (n, c, x = '') => { if (c) { pass++; console.log('PASS ' + n); } else { fail++; console.log('FAIL ' + n + ' :: ' + String(x).slice(0, 600)); } };
const stamp = process.pid + '-' + Date.now();
const relTasks = path.join('output', 'tmp', 'test-a24-tasks-' + stamp + '.json');
const relAgents = path.join('output', 'tmp', 'test-a24-agents-' + stamp + '.json');
const relCache = path.join('output', 'tmp', 'test-a24-cache-' + stamp + '.json');
const relSal = path.join('output', 'tmp', 'test-a24-sal-' + stamp + '.json');
const T0 = Date.parse('2026-12-26T00:00:00Z');
let salNow = T0;
try {
  store.configureTaskStorage({ file: relTasks, logFile: path.join('output', 'tmp', 'test-a24.log') });
  cache.configureResultCacheStorage({ file: relCache });
  sal.configureSelfActionLog({ file: relSal, now: () => salNow });
  if (typeof as.configureTestStorage === 'function') as.configureTestStorage({ file: relAgents, noLock: true });
} catch { /* ignore */ }

try {
  // 1) glm_wait 挂起摘要（不干等）；resume:true 触发恢复
  await store.createTask({ taskId: 't-a24-w', agentId: 'a1', kind: 'ask', prompt: 'hi', status: 'running', phase: 'waiting_answer', requestHash: 'rh-w' });
  await store.suspendTask('t-a24-w', { reason: 'user-cancel', now: T0, cancelSource: 'user', cancelEvidence: 'confirmed' });
  const w1 = await st.callTool('glm_wait', { agentId: 'a1', taskId: 't-a24-w', timeoutSec: 0.2 });
  ok('a24-wait-suspended-summary-no-hang', w1 && w1.ok === true && w1.status === 'suspended' && w1.suspended === true && w1.pending === false && w1.terminal === false && w1.suspendReason === 'user-cancel' && w1.suspendExpiresAt && /resume/.test(String(w1.resumeHint || '')), JSON.stringify(w1 && { s: w1.status, sus: w1.suspended, p: w1.pending, sr: w1.suspendReason, ex: w1.suspendExpiresAt }));
  const w2 = await st.callTool('glm_wait', { agentId: 'a1', taskId: 't-a24-w', timeoutSec: 0.15, resume: true });
  const t1 = store.getTask('t-a24-w');
  ok('a24-wait-resume-triggers-resume', t1 && t1.resumeCount === 1 && t1.resumedFromSuspend === true && t1.regenCount === 0 && (t1.status === 'queued' || t1.status === 'running'), JSON.stringify({ st: t1 && t1.status, rc: t1 && t1.resumeCount, rf: t1 && t1.resumedFromSuspend }));
  await store.createTask({ taskId: 't-a24-nc', agentId: 'a1', kind: 'ask', prompt: 'nc', status: 'running', phase: 'waiting_answer' });
  await store.suspendTask('t-a24-nc', { reason: 'user-cancel', now: T0 });
  ok('a24-suspended-not-claimable', (await store.claimTask('t-a24-nc', { ownerPid: process.pid, now: T0 })) === null && store.getTask('t-a24-nc').status === 'suspended');
  // 2) suspended 到期 → timeout(suspended-expired)（24h）
  await store.createTask({ taskId: 't-a24-exp', agentId: 'a1', kind: 'ask', prompt: 'hi', status: 'running', phase: 'waiting_answer' });
  await store.suspendTask('t-a24-exp', { reason: 'user-cancel', now: T0 });
  const exEarly = await store.expireStaleTasks({ now: T0 + 23 * 3600 * 1000, cfg: { taskMaxTtlSec: 60, suspendMaxAgeSec: 86400 } });
  ok('a24-not-expired-within-24h', store.getTask('t-a24-exp').status === 'suspended' && !exEarly.expired.some((e) => e.taskId === 't-a24-exp'));
  const exLate = await store.expireStaleTasks({ now: T0 + 25 * 3600 * 1000, cfg: { taskMaxTtlSec: 60, suspendMaxAgeSec: 86400 } });
  const texp = store.getTask('t-a24-exp');
  ok('a24-expired-after-24h-timeout', exLate.expired.some((e) => e.taskId === 't-a24-exp' && e.errorCode === 'suspended-expired') && texp.status === 'timeout' && texp.errorCode === 'suspended-expired' && texp.deliveryState === 'expired', JSON.stringify({ st: texp.status, ec: texp.errorCode, ds: texp.deliveryState }));
  // 3) 同原因二次挂起不续期（B-01）
  await store.createTask({ taskId: 't-a24-resus', agentId: 'a1', kind: 'ask', prompt: 'hi', status: 'running', phase: 'waiting_answer' });
  const s1 = await store.suspendTask('t-a24-resus', { reason: 'user-cancel', now: T0 });
  const s2 = await store.suspendTask('t-a24-resus', { reason: 'user-cancel', now: T0 + 6 * 3600 * 1000 });
  ok('a24-resuspend-keeps-expiry', s1.task.suspendExpiresAt === s2.task.suspendExpiresAt && s2.task.suspendExpiresAt === '2026-12-27T00:00:00.000Z', JSON.stringify({ a: s1.task.suspendExpiresAt, b: s2.task.suspendExpiresAt }));
  // 4) 取消两源：agent glm_cancel → canceled 终态；用户停止（answer-stopped）→ action suspend(user-cancel/user-stopped)
  await store.createTask({ taskId: 't-a24-cancel', agentId: 'a1', kind: 'ask', prompt: 'hi', status: 'running', phase: 'waiting_answer' });
  const cc = await st.callTool('glm_cancel', { agentId: 'a1', taskId: 't-a24-cancel' });
  const ac = store.getTask('t-a24-cancel');
  ok('a24-agent-cancel-terminal', cc && cc.ok && ac.status === 'canceled' && ac.phase === 'canceled' && ac.finishedAt && ac.canceledBy === 'glm_cancel', JSON.stringify({ st: ac.status, ph: ac.phase, by: ac.canceledBy }));
  await store.createTask({ taskId: 't-a24-suspend-cancel', agentId: 'a1', kind: 'ask', prompt: 'hi', status: 'running', phase: 'waiting_answer' });
  await store.suspendTask('t-a24-suspend-cancel', { reason: 'user-cancel', now: T0 });
  const ccs = await st.callTool('glm_cancel', { agentId: 'a1', taskId: 't-a24-suspend-cancel' });
  const acs = store.getTask('t-a24-suspend-cancel');
  ok('a24-suspended-can-be-agent-canceled', ccs && ccs.ok && acs.status === 'canceled', JSON.stringify({ st: acs.status, cc: ccs && ccs.status }));
  const cStop = st.classifyTaskFailure(Object.assign(new Error('回复已停止 answer-stopped'), { code: 'answer-stopped-real' }), { status: 'running', phase: 'waiting_answer' });
  const cLimit = st.classifyTaskFailure(Object.assign(new Error('answer-stopped-limit'), { code: 'answer-stopped-limit' }), { status: 'running', phase: 'generating' });
  ok('a24-user-stop-suspends', cStop && cStop.action === 'suspend' && cStop.suspendReason === 'user-cancel' && cStop.errorCode === 'user-stopped' && cLimit.action === 'suspend' && cLimit.suspendReason === 'user-cancel', JSON.stringify({ cStop, cLimit }));
  // 5) A25 关联判定纯函数（pickSuspendedForRequest）
  const fx = {
    s1: { taskId: 'ts1', status: 'suspended', agentId: 'aa', kind: 'ask', requestHash: 'H1', suspendedAt: '2026-12-26T00:01:00Z' },
    s2: { taskId: 'ts2', status: 'suspended', agentId: 'aa', kind: 'ask', requestHash: 'H1', suspendedAt: '2026-12-26T00:02:00Z' },
    done: { taskId: 'td', status: 'done', agentId: 'aa', kind: 'ask', requestHash: 'H1' },
    oa: { taskId: 'toa', status: 'suspended', agentId: 'bb', kind: 'ask', requestHash: 'H1' },
    okind: { taskId: 'tok', status: 'suspended', agentId: 'aa', kind: 'review', requestHash: 'H1' },
    ohash: { taskId: 'toh', status: 'suspended', agentId: 'aa', kind: 'ask', requestHash: 'H2' },
    merged: { taskId: 'tm', status: 'suspended', agentId: 'aa', kind: 'ask', requestHash: 'H1', mergedInto: 'x' },
  };
  const pick = st.pickSuspendedForRequest;
  ok('a25-pick-same-hash-latest', (pick(fx, { agentId: 'aa', kind: 'ask', requestHash: 'H1' }) || {}).taskId === 'ts2');
  ok('a25-force-or-new-skip', pick(fx, { agentId: 'aa', kind: 'ask', requestHash: 'H1', forceNew: true }) === null && pick(fx, { agentId: 'aa', kind: 'ask', requestHash: 'H1', dupPolicyRaw: 'new' }) === null);
  ok('a25-ask-policy-not-auto', pick(fx, { agentId: 'aa', kind: 'ask', requestHash: 'H1', dupPolicyRaw: 'ask' }) === null);
  ok('a25-agent-kind-hash-scope', (pick(fx, { agentId: 'bb', kind: 'ask', requestHash: 'H1' }) || {}).taskId === 'toa' && (pick(fx, { agentId: 'aa', kind: 'review', requestHash: 'H1' }) || {}).taskId === 'tok' && (pick(fx, { agentId: 'aa', kind: 'ask', requestHash: 'H2' }) || {}).taskId === 'toh' && pick(fx, { agentId: 'aa', kind: 'ask', requestHash: 'HX' }) === null);
  // B-01（T-13）：漂移判删除前必须经 A21 同口径有界复核
  const srcB01 = fs.readFileSync(path.join(ROOT, 'scripts', 'lib', 'server-tools.mjs'), 'utf8');
  ok('a21-drift-delete-bounded-recheck', /confirmPageEmptiedForDeleted\(wsNow\)/.test(srcB01) && /isConfirmedPageEmptied/.test(srcB01) && st.isConfirmedPageEmptied([{ sameHost: true, users: 0, answers: 0 }, { sameHost: true, users: 0, answers: 0 }, { sameHost: true, users: 0, answers: 0 }]) === true && st.isConfirmedPageEmptied([{ sameHost: true, users: 0, answers: 0 }, { sameHost: true, users: 1, answers: 0 }, { sameHost: true, users: 0, answers: 0 }]) === false && st.isConfirmedPageEmptied([{ sameHost: false, users: 0, answers: 0 }, { sameHost: true, users: 0, answers: 0 }, { sameHost: true, users: 0, answers: 0 }]) === false, 'drift-delete bounded recheck missing');
  // B-01 失败注入：曾看到自己的消息 → 页面瞬时清空（会话仍存活，复核未确认）→ 不判删除/不 rebind，回落普通 drift 恢复
  const ddUnconf = await st.decideDriftDeleteAfterRecheck('page-emptied-session-deleted', async () => false);
  const ddConf = await st.decideDriftDeleteAfterRecheck('page-emptied-session-deleted', async () => true);
  const ddPageGone = await st.decideDriftDeleteAfterRecheck('page-lost-empty-cid', async () => false);
  const ddOther = await st.decideDriftDeleteAfterRecheck('some-other-binding', async () => true);
  const ddThrow = await st.decideDriftDeleteAfterRecheck('own-user-message-missing', async () => { throw new Error('probe-fail'); });
  const ddSrcOk = /decideDriftDeleteAfterRecheck\(e\.adoptBinding/.test(srcB01) && /conversation-deleted-unconfirmed/.test(srcB01);
  ok('a21-drift-delete-failure-injection-no-rebind', ddUnconf === 'drift-recover' && ddConf === 'conversation-deleted' && ddPageGone === 'drift-recover' && ddOther === 'drift-recover' && ddThrow === 'drift-recover' && ddSrcOk, JSON.stringify({ ddUnconf, ddConf, ddPageGone, ddOther, ddThrow, ddSrcOk }));
  // 6) 缓存优先 + supersede 挂起（源码顺序 + 行为：findResultByRequestHash + supersede 逻辑标记）
  const src = fs.readFileSync(path.join(ROOT, 'scripts', 'lib', 'server-tools.mjs'), 'utf8');
  ok('a25-cache-before-suspended-order', src.indexOf('findResultByRequestHash(requestHash') > 0 && src.indexOf('findResultByRequestHash(requestHash') < src.indexOf('pickSuspendedForRequest(readTasks().tasks'), 'cache lookup must precede suspended association');
  ok('a25-supersede-suspended-by-cache-wired', /superseded-by-cached-result/.test(src) && /mergedInto: String\(hitC\.taskId\)/.test(src) && /supersededTaskId/.test(src));
  ok('a25-resume-has-no-user-pause-and-wait-resume-schema', !/user-pause/.test(src) && /resume: \{ type: 'boolean'/.test(src));
  // 7) 停止来源矩阵 + selfActionLog（5min）
  ok('a24-source-matrix', st.decideStopSource({ hasAgentCancel: true }).action === 'canceled' && st.decideStopSource({ hasStopMarker: true }).action === 'suspend' && st.decideStopSource({ hasSelfAction: true, hasStopMarker: true }).action === 'recover' && st.decideStopSource({ retryCount: 0, retryMax: 1 }).action === 'retry' && st.decideStopSource({ retryCount: 1, retryMax: 1 }).action === 'suspend');
  sal.resetSelfActionLog();
  sal.recordSelfAction({ tabId: 'tab-1', action: 'close', reason: 'rebind' });
  const hitNow = sal.hasRecentSelfAction({ tabId: 'tab-1', now: T0 + 1000 });
  salNow = T0 + 6 * 60 * 1000;
  const hitLater = sal.hasRecentSelfAction({ tabId: 'tab-1', now: salNow });
  sal.resetSelfActionLog();
  sal.recordSelfAction({ tabId: 'tab-self', action: 'close', reason: 'test' });
  const dlSelf = st.resolveStopDecision({ taskId: 'ts', targetId: 'tab-self', retryAttempts: 0 }, { now: salNow });
  const dlUser = st.resolveStopDecision({ taskId: 'tu', targetId: 'tab-other', retryAttempts: 0 }, { now: salNow });
  ok('a24-self-action-log-5min-and-resolve', hitNow === true && hitLater === false && dlSelf.action === 'recover' && dlSelf.selfHit === true && dlUser.action === 'suspend' && dlUser.suspendReason === 'user-cancel' && dlUser.selfHit === false, JSON.stringify({ hitNow, hitLater, dlSelf, dlUser }));
  // 0.11.6 补正：selfActionLog 并发写 + 环形上限 200 + 导航/删除动作接线
  sal.configureSelfActionLog({ file: relSal, now: () => salNow });
  sal.resetSelfActionLog();
  for (let k = 0; k < 25; k++) sal.recordSelfAction({ tabId: 'tab-c-' + (k % 3), action: k % 2 ? 'navigate' : 'delete', reason: 'concurrent-' + k });
  const conc = sal.readSelfActions(salNow);
  ok('a24-self-action-log-concurrent-25', conc.length === 25 && conc.every((x) => x && x.source === 'plugin') && sal.SELF_ACTION_MAX === 200, JSON.stringify({ len: conc.length }));
  sal.resetSelfActionLog();
  for (let k = 0; k < 205; k++) sal.recordSelfAction({ tabId: 'tab-ring', action: 'navigate', reason: 'ring-' + k });
  const ring = sal.readSelfActions(salNow);
  ok('a24-self-action-log-ring-200', ring.length === 200 && ring[0].reason === 'ring-5' && ring[199].reason === 'ring-204', JSON.stringify({ len: ring.length, first: ring[0] && ring[0].reason, last: ring[199] && ring[199].reason }));
  const gpSrc = fs.readFileSync(path.join(ROOT, 'scripts', 'lib', 'glm-page.mjs'), 'utf8');
  const asSrc = fs.readFileSync(path.join(ROOT, 'scripts', 'lib', 'agent-sessions.mjs'), 'utf8');
  ok('a24-self-action-nav-delete-wired', /recordSelfAction\(\{ action: 'delete'/.test(gpSrc) && /recordSelfAction\(\{ tabId: page\.id, targetId: page\.id, action: 'navigate'/.test(asSrc), 'navigate/delete self action not wired');
  // 0.11.6 补正：resolveStopDecision 在 targetId 为空时不得广匹配任意近期自身动作（仅 targetId 非空才查）
  sal.resetSelfActionLog();
  sal.recordSelfAction({ tabId: 'tab-other-only', action: 'close', reason: 'guard-test' });
  const emptyTgt = st.resolveStopDecision({ taskId: 't-empty-tgt', targetId: '', retryAttempts: 0 }, { now: salNow });
  const hitOther = st.resolveStopDecision({ taskId: 't-hit', targetId: 'tab-other-only', retryAttempts: 0 }, { now: salNow });
  ok('a24-resolve-stop-empty-target-no-broad-match', emptyTgt.selfHit === false && emptyTgt.action === 'suspend' && hitOther.selfHit === true && hitOther.action === 'recover', JSON.stringify({ emptyTgt, hitOther }));
  sal.resetSelfActionLog();
  // B-01 行为：同 chainId 已有 done winner 时 completeTaskWithChainGuard 拒绝完成并记审计 duplicate_completion
  await store.createTask({ taskId: 't-a24-chain-w', agentId: 'a1', kind: 'ask', prompt: 'w', status: 'running', phase: 'waiting_answer', chainId: 'chain-z', conversationId: 'c-w' });
  await store.completeTask('t-a24-chain-w', { result: 'WIN-ANS' });
  await store.createTask({ taskId: 't-a24-chain-l', agentId: 'a1', kind: 'ask', prompt: 'l', status: 'running', phase: 'waiting_answer', chainId: 'chain-z', conversationId: 'c-l' });
  const guard = await st.completeTaskWithChainGuard('t-a24-chain-l', { result: 'LOSE-ANS' });
  const loser = store.getTask('t-a24-chain-l');
  const auditTxt = (() => { try { return fs.readFileSync(path.join(ROOT, 'output', 'tmp', 'test-a24.log'), 'utf8'); } catch { return ''; } })();
  ok('a24-chain-guard-rejects-duplicate-completion', guard && guard.duplicateCompletion === true && guard.winnerTaskId === 't-a24-chain-w' && loser.status === 'canceled' && loser.mergedInto === 't-a24-chain-w' && /duplicate_completion/.test(auditTxt), JSON.stringify({ guard: guard && { dup: guard.duplicateCompletion, w: guard.winnerTaskId }, st: loser.status, mi: loser.mergedInto, auditHas: /duplicate_completion/.test(auditTxt) }));
  // 8) collector 恢复后重生成分支存在
  ok('a24-collector-resume-regen-branch', /resumedFromSuspend === true && prevRegen0 < maxRegen/.test(src) && /updateTask\(tid, \{ resumedFromSuspend: false \}\)/.test(src));
} finally {
  for (const r of [relTasks, relAgents, relCache, relSal]) { try { fs.rmSync(path.join(ROOT, r), { force: true }); fs.rmSync(path.join(ROOT, r + '.bak'), { force: true }); } catch { /* ignore */ } }
  try { fs.rmSync(path.join(ROOT, 'output', 'tmp', 'test-a24.log'), { force: true }); fs.rmSync(path.join(ROOT, 'output', 'tmp', 'test-a24.log.bak'), { force: true }); } catch { /* ignore */ }
  try { sal.resetSelfActionLog(); } catch { /* ignore */ }
}
console.log(JSON.stringify({ pass, fail }));
process.exit(fail ? 1 : 0);
