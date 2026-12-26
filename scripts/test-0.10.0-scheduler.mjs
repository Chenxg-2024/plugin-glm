// 0.10.1 调度器/生命周期/去重/诊断/响应语义离线测试（不依赖真实 Chrome/CDP/登录）。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  configureTaskStorage, createTask, updateTask, getTask, readTasks, completeTask, finalizeTask, cancelTask,
  claimTask, renewTaskLease, takeoverExpiredLeases, markTaskRetry, markTaskBlocked, recoverInterruptedTasks,
  pruneTasks, validateStatePhase, normalizeTaskStatus, taskStoragePath, migrateLegacyDeliveryFields, newTaskId,
  canTransition, validateTaskTransition, scanOrphansPeriodic, markDoneWarning, healTaskStorageLockOnStartup, mutateTasks,
} from './lib/task-store.mjs';
import {
  computeRequestHash, candidateSummary, findSimilarCandidates, similarityRatio, dedupAgentScope, normalizeRootDir,
} from './lib/request-dedup.mjs';
import {
  computeEffectivePriority, computeQueueMetrics, selectNextTasks, sortDuplicateCandidates, chooseReuseCandidate,
  runSchedulerTick, schedulerHealth, configureSchedulerTest, readSchedulerConfig, notifyScheduler, startSchedulerLoop, stopSchedulerLoop,
} from './lib/task-scheduler.mjs';
import {
  configureDiagnosticsStorage, writeDiagnostic, waitDiagnosticsIdle, cleanupDiagnostics, buildDiagnosticEvent, sanitizePage,
  diagnosticsBytes, getDiagnosticsStats, resetDiagnosticsStats, diagnosticsDir, newDiagId, textFingerprint, cleanupDiagnosticsUnlocked, healDiagnosticsLockOnStartup,
} from './lib/task-diagnostics.mjs';
import {
  runTool, callTool, localTaskIds, selfReviewAgentId, configureRecoverCollectorTest, startRecoverCollector,
  recoveryCollectingSnapshot, probeBlockedTasksForScheduler, buildRunArgsFromTask, classifyTaskFailure, taskGateStats, configureRecoverTest,
  resumeOrphanedTasks, startTaskHeartbeat, configureHeartbeatTest, configureLaunchTest,
} from './lib/server-tools.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-010-'));
let pass = 0;
let fail = 0;
const ok = (name, cond, extra = '') => {
  if (cond) { pass++; console.log('PASS ' + name); }
  else { fail++; console.log('FAIL ' + name + (extra ? ' :: ' + String(extra).slice(0, 1200) : '')); }
};
const TIMEOUT = (p, ms, label) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error('timeout:' + label)), ms))]);
const waitUntil = async (fn, ms = 5000) => {
  const t0 = Date.now();
  for (;;) {
    if (fn()) return true;
    if (Date.now() - t0 > ms) return false;
    await new Promise((r) => setTimeout(r, 20));
  }
};

configureTaskStorage({ file: path.join(TMP, 'tasks.json'), logFile: path.join(TMP, 'scheduler.log') });
configureDiagnosticsStorage({ dir: path.join(TMP, 'diagnostics'), lockFile: path.join(TMP, 'diagnostics.lock'), logFile: path.join(TMP, 'scheduler.log') });
configureSchedulerTest({ resetState: true, schedulerIntervalMs: 200, pruneIntervalSec: 60 });

try {
  // ---------- A. 状态机与 schemaVersion 2 ----------
  const t1 = await createTask({ taskId: 't-state-1', agentId: 'ag-state', kind: 'ask', version: '1.0.0', batch: 'b1', prompt: 'p', status: 'queued', phase: 'received', priority: 3 });
  ok('schema-v2-written', (() => { const d = JSON.parse(fs.readFileSync(taskStoragePath(), 'utf8')); return d.schemaVersion === 2 && d.tasks['t-state-1'] && d.tasks['t-state-1'].priority === 3; })(), 'schema not 2');
  const claimed = await claimTask('t-state-1', { ownerPid: process.pid, ttlMs: 30000, now: Date.now() });
  ok('claim-queued-to-running-claimed', !!claimed && claimed.status === 'running' && claimed.phase === 'claimed' && claimed.lease && claimed.lease.ownerPid === process.pid, JSON.stringify(claimed));
  const claimAgain = await claimTask('t-state-1', { ownerPid: process.pid, now: Date.now() });
  ok('claim-twice-rejected', claimAgain === null);
  ok('lease-renew-owner', await renewTaskLease('t-state-1', { ownerPid: process.pid, attempt: 1, ttlMs: 30000 }) === true);
  ok('lease-renew-wrong-owner', await renewTaskLease('t-state-1', { ownerPid: process.pid + 1 }) === false);
  await updateTask('t-state-1', { phase: 'sending' });
  await updateTask('t-state-1', { phase: 'sent' });
  await updateTask('t-state-1', { phase: 'waiting_answer' });
  await updateTask('t-state-1', { phase: 'generating' });
  await updateTask('t-state-1', { phase: 'waiting_answer' });
  let badRejected = false;
  try { await updateTask('t-state-1', { status: 'done', phase: 'replied' }); } catch (e) { badRejected = /invalid-state-phase/.test(String(e.message)); }
  ok('illegal-state-phase-rejected', badRejected && getTask('t-state-1').status === 'running');
  const emptyDone = await completeTask('t-state-1', { result: '' });
  ok('empty-result-cannot-done', !!emptyDone.error && getTask('t-state-1').status === 'running' && emptyDone.task.status === 'running', JSON.stringify(emptyDone));
  const doneRes = await completeTask('t-state-1', { result: 'FINAL', conversationId: 'cid-1', conversationUserCount: 2, contextUnverified: false });
  ok('complete-done-result', doneRes.task && doneRes.task.status === 'done' && doneRes.task.phase === 'completed' && doneRes.task.deliveryState === 'available' && getTask('t-state-1').result === 'FINAL', JSON.stringify(doneRes.task));

  const tBlocked = await createTask({ taskId: 't-blocked', agentId: 'ag-b', kind: 'ask', prompt: 'x', status: 'queued' });
  await markTaskBlocked('t-blocked', 'blocked_page-interference', { reason: 'page-user-interference', errorCode: 'page-user-interference', nextAction: '撤销额外消息或 glm_cancel' });
  ok('blocked-page-interference', getTask('t-blocked').status === 'blocked' && getTask('t-blocked').phase === 'blocked_page-interference' && getTask('t-blocked').nextAction.includes('撤销'));
  let badBlocked = false;
  try { await markTaskBlocked('t-blocked', 'blocked_unknown'); } catch { badBlocked = true; }
  ok('blocked-invalid-phase-rejected', badBlocked);
  const retried = await markTaskRetry('t-blocked', { reason: 'interference-resolved', errorCode: 'page-recovered', backoffMs: 0 });
  ok('blocked-to-retrying', retried && retried.status === 'running' && retried.phase === 'retrying' && retried.retryAttempts === 1, JSON.stringify(retried));
  const claimedRetry = await claimTask('t-blocked', { ownerPid: process.pid, now: Date.now() + 5000 });
  ok('claim-retrying-eligible', !!claimedRetry && claimedRetry.phase === 'claimed');

  const tHard = await createTask({ taskId: 't-hard', agentId: 'ag-h', kind: 'ask', prompt: 'h', status: 'queued', hardTimeoutSec: 60 });
  await markTaskBlocked('t-hard', 'blocked_page-interference', { reason: 'page-user-interference', errorCode: 'page-user-interference' });
  ok('hardtimeout-setup-blocked', getTask('t-hard').status === 'blocked');

  const tCancel = await createTask({ taskId: 't-cancel', agentId: 'ag-c', kind: 'ask', prompt: 'c', status: 'running', phase: 'claimed' });
  const can = await cancelTask('t-cancel', { reason: 'user-cancel' });
  ok('cancel-to-canceled-not-failed', can.canceled && getTask('t-cancel').status === 'canceled' && getTask('t-cancel').phase === 'canceled' && getTask('t-cancel').result === '');
  const canAgain = await cancelTask('t-cancel', { reason: 'user-cancel' });
  ok('cancel-idempotent', canAgain.alreadyTerminal === true && canAgain.canceled === false);

  const tTimeout = await createTask({ taskId: 't-timeout', agentId: 'ag-to', kind: 'ask', prompt: 'x', status: 'queued' });
  const finTo = await finalizeTask('t-timeout', 'timeout', '', 'hard-timeout', { errorCode: 'hard-timeout' });
  ok('finalize-timeout-errorcode', finTo.ok && getTask('t-timeout').status === 'timeout' && getTask('t-timeout').errorCode === 'hard-timeout' && getTask('t-timeout').result === '');
  ok('phase-table-validate', validateStatePhase('blocked', 'blocked_login') && !validateStatePhase('queued', 'completed') && !validateStatePhase('running', 'completed'));
  ok('transition-blocked-done-and-canceled-no-revive', canTransition('blocked', 'done') === true && canTransition('canceled', 'queued', 'retry') === false && validateTaskTransition('canceled', 'queued', 'retry') === 'illegal' && normalizeTaskStatus('mystery') === 'queued' && normalizeTaskStatus('completed') === 'done');

  const tEmpty = await createTask({ taskId: 't-empty-update', agentId: 'ag-e', kind: 'ask', prompt: 'e', status: 'running', phase: 'claimed' });
  let emptyUpdErr = '';
  try { await updateTask('t-empty-update', { status: 'done', result: '   ' }); } catch (e) { emptyUpdErr = String(e && e.message || e); }
  let emptyUpdErr2 = '';
  try { await updateTask('t-empty-update', { status: 'done' }); } catch (e) { emptyUpdErr2 = String(e && e.message || e); }
  ok('update-done-empty-result-rejected', /empty-result/.test(emptyUpdErr) && /empty-result/.test(emptyUpdErr2) && getTask('t-empty-update').status === 'running' && getTask('t-empty-update').phase === 'claimed', JSON.stringify({ emptyUpdErr, emptyUpdErr2 }));

  const tLate = await createTask({ taskId: 't-late', agentId: 'ag-late', kind: 'ask', prompt: 'l', status: 'running', phase: 'claimed' });
  await cancelTask('t-late', { reason: 'user-cancel' });
  const lateUpd = await updateTask('t-late', { status: 'done', result: 'LATE-TEXT' });
  const lateNow = getTask('t-late');
  ok('update-late-reply-keeps-valid-phase', !!lateUpd && lateNow.status === 'canceled' && lateNow.phase === 'canceled' && lateNow.lateResult === 'LATE-TEXT' && !!lateNow.lateReplyAt && validateStatePhase(lateNow.status, lateNow.phase), JSON.stringify(lateNow));
  let lateQueueErr = '';
  try { await updateTask('t-late', { status: 'queued', reason: 'retry' }); } catch (e) { lateQueueErr = String(e && e.message || e); }
  ok('canceled-cannot-revive-via-update', /illegal-transition/.test(lateQueueErr) && getTask('t-late').status === 'canceled', lateQueueErr);

  const tBlockDone = await createTask({ taskId: 't-blocked-done', agentId: 'ag-bd', kind: 'ask', prompt: 'bd', status: 'running', phase: 'claimed' });
  await markTaskBlocked('t-blocked-done', 'blocked_runtime', { reason: 'x', errorCode: 'x' });
  const bd = await updateTask('t-blocked-done', { status: 'done', result: 'BD-OK' });
  ok('blocked-to-done-via-update', !!bd && bd.status === 'done' && bd.phase === 'completed' && bd.result === 'BD-OK' && bd.deliveryState === 'available' && !!bd.availableAt, JSON.stringify(bd));

  const tRedact = await createTask({ taskId: 't-redact-bounds', agentId: 'ag-r', kind: 'ask', prompt: 'r', status: 'running', phase: 'claimed' });
  await markTaskRetry('t-redact-bounds', { reason: 'r', errorCode: 'e', error: 'E'.repeat(900), backoffMs: 0 });
  await markTaskBlocked('t-redact-bounds', 'blocked_runtime', { reason: 'r', errorCode: 'e', error: 'F'.repeat(900), nextAction: 'N'.repeat(900) });
  await markDoneWarning('t-redact-bounds', 'W'.repeat(900));
  const rt = getTask('t-redact-bounds');
  ok('store-long-fields-truncated', rt.error.length <= 520 && rt.nextAction.length <= 320 && rt.doneApplyWarning.length <= 320, JSON.stringify({ e: rt.error.length, n: rt.nextAction.length, w: rt.doneApplyWarning.length }));

  const tBase = await createTask({ taskId: 't-baseline-sync', agentId: 'ag-base', kind: 'ask', prompt: 'b', status: 'running', phase: 'claimed' });
  await updateTask('t-baseline-sync', { phase: 'sending', userMsgBaseline: 2, assistantMsgBaseline: 1 });
  const bs = getTask('t-baseline-sync');
  ok('latest-baseline-synced-with-top-level', bs.phase === 'sending' && bs.userMsgBaseline === 2 && bs.assistantMsgBaseline === 1 && bs.latestBaseline.userMsgBaseline === 2 && bs.latestBaseline.assistantMsgBaseline === 1, JSON.stringify(bs.latestBaseline));

  // 旧 phase 迁移
  await createTask({ taskId: 't-legacy', agentId: 'ag-old', kind: 'ask', prompt: 'old', status: 'queued' });
  {
    const f = taskStoragePath();
    const d = JSON.parse(fs.readFileSync(f, 'utf8'));
    d.tasks['t-legacy'].status = 'done';
    d.tasks['t-legacy'].phase = 'replied';
    d.tasks['t-legacy'].result = 'OLD';
    delete d.tasks['t-legacy'].priority;
    fs.writeFileSync(f, JSON.stringify(d));
  }
  await migrateLegacyDeliveryFields();
  const leg = getTask('t-legacy');
  ok('legacy-migration-phase-and-defaults', leg.status === 'done' && leg.phase === 'completed' && leg.priority === 0 && leg.retryAttempts === 0 && leg.latestBaseline && Array.isArray(leg.resendHistory), JSON.stringify(leg));

  // ---------- B. 租约接管 ----------
  const deadPid = 999999;
  const tDead = await createTask({ taskId: 't-lease-dead', agentId: 'ag-l', kind: 'ask', prompt: 'l', status: 'queued' });
  const nowL = Date.now();
  await claimTask('t-lease-dead', { ownerPid: deadPid, ttlMs: 30000, now: nowL - 40000 });
  {
    const f = taskStoragePath();
    const d = JSON.parse(fs.readFileSync(f, 'utf8'));
    const tt = d.tasks['t-lease-dead'];
    tt.lease = { ownerPid: deadPid, claimedAt: new Date(nowL - 40000).toISOString(), heartbeatAt: new Date(nowL - 40000).toISOString(), expiresAt: new Date(nowL - 10000).toISOString() };
    tt.heartbeatAt = new Date(nowL - 40000).toISOString();
    fs.writeFileSync(f, JSON.stringify(d));
  }
  const takenDead = await takeoverExpiredLeases({ now: nowL, deadMs: 30000, silentMs: 120000 });
  ok('lease-dead-owner-takeover-30s', takenDead.includes('t-lease-dead') && getTask('t-lease-dead').phase === 'retrying' && getTask('t-lease-dead').lease === null, JSON.stringify(takenDead));

  const alivePid = process.ppid || 4;
  const tAlive = await createTask({ taskId: 't-lease-alive', agentId: 'ag-l2', kind: 'ask', prompt: 'l2', status: 'queued' });
  await claimTask('t-lease-alive', { ownerPid: alivePid, ttlMs: 30000, now: nowL - 30000 });
  {
    const f = taskStoragePath();
    const d = JSON.parse(fs.readFileSync(f, 'utf8'));
    const tt = d.tasks['t-lease-alive'];
    tt.lease = { ownerPid: alivePid, claimedAt: new Date(nowL - 30000).toISOString(), heartbeatAt: new Date(nowL - 30000).toISOString(), expiresAt: new Date(nowL).toISOString() };
    tt.heartbeatAt = new Date(nowL - 30000).toISOString();
    tt.updatedAt = new Date(nowL - 30000).toISOString();
    fs.writeFileSync(f, JSON.stringify(d));
  }
  const takenAliveEarly = await takeoverExpiredLeases({ now: nowL, deadMs: 30000, silentMs: 120000 });
  ok('lease-alive-slow-30s-not-taken', !takenAliveEarly.includes('t-lease-alive') && getTask('t-lease-alive').status === 'running', JSON.stringify(takenAliveEarly));
  const takenAliveLate = await takeoverExpiredLeases({ now: nowL + 121000, deadMs: 30000, silentMs: 120000 });
  ok('lease-alive-silent-120s-taken', takenAliveLate.includes('t-lease-alive') && getTask('t-lease-alive').takeoverFrom && /silent/.test(getTask('t-lease-alive').takeoverFrom.why), JSON.stringify(takenAliveLate));

  // 租约接管按阶段分流：已发送有 cid→recover-wait；sending/无 cid→blocked_runtime/resume-uncertain；发送前→retrying
  const tkPhases = [
    ['tk-sent-cid', 'sent', 'cid-tk-sent'],
    ['tk-gen-cid', 'generating', 'cid-tk-gen'],
    ['tk-wait-cid', 'waiting_answer', 'cid-tk-wait'],
    ['tk-rec-cid', 'recovering_page', 'cid-tk-rec'],
    ['tk-rec-nocid', 'recovering_page', ''],
    ['tk-sending', 'sending', ''],
    ['tk-gen-nocid', 'generating', ''],
    ['tk-prep', 'preparing', ''],
  ];
  for (const [id, ph, cid] of tkPhases) {
    await createTask({ taskId: id, agentId: 'ag-tk', kind: 'ask', prompt: 'tk', status: 'running', phase: ph, conversationId: cid });
  }
  const nowTk = Date.now();
  // 0.10.2：sending 无提交标记 = 上传/发送前窗口可重排；此处给 tk-sending 写 sendSubmitAt 以继续验证“可能已发送”的保守 blocked 分支。
  await updateTask('tk-sending', { sendSubmitAt: new Date(nowTk - 39000).toISOString() });
  {
    const f = taskStoragePath();
    const d = JSON.parse(fs.readFileSync(f, 'utf8'));
    for (const [id] of tkPhases) {
      const oldIso = new Date(nowTk - 40000).toISOString();
      d.tasks[id].lease = { ownerPid: deadPid, claimedAt: oldIso, heartbeatAt: oldIso, expiresAt: new Date(nowTk - 10000).toISOString() };
      d.tasks[id].heartbeatAt = oldIso;
      d.tasks[id].updatedAt = oldIso;
    }
    fs.writeFileSync(f, JSON.stringify(d));
  }
  const takenPhases = await takeoverExpiredLeases({ now: nowTk, deadMs: 30000, silentMs: 120000 });
  const tkOk = ['tk-sent-cid', 'tk-gen-cid', 'tk-wait-cid', 'tk-rec-cid'].every((id) => {
    const t = getTask(id); return t.status === 'running' && t.phase === 'recover-wait' && t.errorCode === 'page-recovery-required' && t.takeoverFrom && /lease-takeover-recover-wait/.test(t.takeoverFrom.why);
  });
  ok('lease-takeover-sent-cid-recover-wait', tkOk && takenPhases.includes('tk-sent-cid') && takenPhases.includes('tk-rec-cid'));
  const tkBlockedOk = ['tk-rec-nocid', 'tk-sending', 'tk-gen-nocid'].every((id) => {
    const t = getTask(id); return t.status === 'blocked' && t.phase === 'blocked_runtime' && t.errorCode === 'resume-uncertain' && t.resumeUncertain === true && t.takeoverFrom && /lease-takeover-resume-uncertain/.test(t.takeoverFrom.why);
  });
  const tkFn = getTask('tk-sending');
  ok('lease-takeover-sending-or-nocid-blocked', tkBlockedOk && tkFn.resumePhase === 'sending' && !!tkFn.blockedAt && getTask('tk-gen-nocid').resumePhase === 'generating' && !!getTask('tk-gen-nocid').blockedAt && getTask('tk-rec-nocid').resumePhase === 'recovering_page' && (await claimTask('tk-sending', { ownerPid: process.pid, now: nowTk + 1000 })) === null && (await claimTask('tk-gen-nocid', { ownerPid: process.pid, now: nowTk + 1000 })) === null);
  ok('lease-takeover-presend-requeued', getTask('tk-prep').status === 'running' && getTask('tk-prep').phase === 'retrying' && getTask('tk-prep').resumePhase === 'preparing' && getTask('tk-prep').resumeUncertain === false && !!getTask('tk-prep').takeoverFrom && /lease-takeover-requeue/.test(getTask('tk-prep').takeoverFrom.why) && !!(await claimTask('tk-prep', { ownerPid: process.pid, now: nowTk + 1000 })));

  // ---------- C. 启动恢复：不判死 ----------
  configureTaskStorage({ file: path.join(TMP, 'recover-tasks.json'), logFile: path.join(TMP, 'scheduler.log') });
  await createTask({ taskId: 'r-queued', agentId: 'rg', kind: 'ask', prompt: 'q', status: 'queued', phase: 'received' });
  await createTask({ taskId: 'r-sent', agentId: 'rg', kind: 'ask', prompt: 's', status: 'running', phase: 'generating', conversationId: 'cid-r1', userMsgBaseline: 0, assistantMsgBaseline: 0 });
  await createTask({ taskId: 'r-sending', agentId: 'rg2', kind: 'ask', prompt: 's2', status: 'running', phase: 'sending', sendSubmitAt: '2026-12-19T00:00:00.000Z' });
  await createTask({ taskId: 'r-retrying', agentId: 'rg3', kind: 'ask', prompt: 'r', status: 'running', phase: 'retrying', retryAttempts: 2 });
  await createTask({ taskId: 'r-blocked', agentId: 'rg4', kind: 'ask', prompt: 'b', status: 'blocked', phase: 'blocked_login', errorCode: 'login-required' });
  await createTask({ taskId: 'r-await', agentId: 'rg5', kind: 'ask', prompt: 'a', status: 'queued', phase: 'awaiting-duplicate-decision' });
  await createTask({ taskId: 'r-queued-reason', agentId: 'rgq', kind: 'ask', prompt: 'qr', status: 'queued', phase: 'received', reason: 'queue-wait' });
  await createTask({ taskId: 'r-answer-stopped', agentId: 'rg6', kind: 'ask', prompt: 'st', status: 'running', phase: 'answer_stopped', conversationId: 'cid-as', errorCode: 'answer-stopped-real' });
  const recovered = await recoverInterruptedTasks();
  ok('recover-not-terminal', !['failed', 'timeout', 'canceled'].includes(getTask('r-sending').status) && !['failed', 'timeout', 'canceled'].includes(getTask('r-sent').status) && recovered.includes('r-sending') && recovered.includes('r-sent'), JSON.stringify({ recovered, sent: getTask('r-sent'), sending: getTask('r-sending') }));
  ok('recover-sent-cid-to-recover-wait', getTask('r-sent').status === 'running' && getTask('r-sent').phase === 'recover-wait');
  ok('recover-sending-uncertain-blocked', getTask('r-sending').status === 'blocked' && getTask('r-sending').phase === 'blocked_runtime' && getTask('r-sending').errorCode === 'resume-uncertain' && !!getTask('r-sending').blockedAt);
  ok('recover-queued-retrying-blocked-retained', getTask('r-queued').status === 'queued' && getTask('r-queued').resumePhase === 'received' && getTask('r-queued-reason').status === 'queued' && getTask('r-queued-reason').resumePhase === 'received' && getTask('r-retrying').phase === 'retrying' && getTask('r-blocked').status === 'blocked' && getTask('r-await').phase === 'awaiting-duplicate-decision', JSON.stringify({ q: getTask('r-queued').status, qr: getTask('r-queued-reason').resumePhase, r: getTask('r-retrying').phase, b: getTask('r-blocked').status, a: getTask('r-await').phase }));
  const recStopped = await recoverInterruptedTasks({ force: true });
  ok('recover-answer-stopped-kept', recStopped.includes('r-answer-stopped') && getTask('r-answer-stopped').status === 'running' && getTask('r-answer-stopped').phase === 'answer_stopped' && getTask('r-answer-stopped').lastRecoveryAction === 'restart-answer-stopped-kept', JSON.stringify(getTask('r-answer-stopped')));
  {
    configureTaskStorage({ file: path.join(TMP, 'recover-retry.json'), logFile: path.join(TMP, 'scheduler.log') });
    await createTask({ taskId: 'rr-1', agentId: 'rr', kind: 'ask', prompt: 'q', status: 'queued', phase: 'received' });
    const rrLock = taskStoragePath() + '.lock';
    fs.writeFileSync(rrLock, JSON.stringify({ pid: process.ppid || 4, at: Date.now() }));
    let rrFirstFailed = false;
    try { await recoverInterruptedTasks(); } catch { rrFirstFailed = true; }
    try { fs.unlinkSync(rrLock); } catch { /* ignore */ }
    const rrRecovered = await recoverInterruptedTasks();
    ok('recover-boot-flag-reset-on-failure', rrFirstFailed && rrRecovered.includes('rr-1'), JSON.stringify({ rrFirstFailed, rrRecovered }));
    configureTaskStorage({ file: path.join(TMP, 'recover-tasks.json'), logFile: path.join(TMP, 'scheduler.log') });
  }

  // ---------- D. prune 保护 ----------
  configureTaskStorage({ file: path.join(TMP, 'prune-tasks.json'), logFile: path.join(TMP, 'scheduler.log') });
  const oldIso = new Date(Date.now() - 10 * 86400000).toISOString();
  const keepActive = await createTask({ taskId: 'pr-active', agentId: 'pg', kind: 'ask', prompt: 'a', status: 'running', phase: 'waiting_answer' });
  const oldDone = await createTask({ taskId: 'pr-old-done', agentId: 'pg', kind: 'ask', prompt: 'd', status: 'done', phase: 'completed', result: 'old', finishedAt: oldIso, deliveryState: 'delivered' });
  const undelivDone = await createTask({ taskId: 'pr-undeliv', agentId: 'pg', kind: 'ask', prompt: 'u', status: 'done', phase: 'completed', result: 'undeliv', finishedAt: oldIso, deliveryState: 'available' });
  const pendDelivDone = await createTask({ taskId: 'pr-undeliv-pending', agentId: 'pg', kind: 'ask', prompt: 'up', status: 'done', phase: 'completed', result: 'undeliv-pending', finishedAt: oldIso, deliveryState: 'pending' });
  const oldIso40 = new Date(Date.now() - 40 * 86400000).toISOString();
  const oldIso20 = new Date(Date.now() - 20 * 86400000).toISOString();
  const oldUndeliv = await createTask({ taskId: 'pr-old-undeliv', agentId: 'pg', kind: 'ask', prompt: 'ou', status: 'done', phase: 'completed', result: 'old-undeliv', finishedAt: oldIso40, deliveryState: 'available' });
  const recentUndeliv = await createTask({ taskId: 'pr-recent-undeliv', agentId: 'pg', kind: 'ask', prompt: 'ru', status: 'done', phase: 'completed', result: 'recent-undeliv', finishedAt: oldIso20, deliveryState: 'available' });
  const refDone = await createTask({ taskId: 'pr-ref-done', agentId: 'pg', kind: 'ask', prompt: 'r', status: 'done', phase: 'completed', result: 'ref', finishedAt: oldIso });
  const pendingAsk = await createTask({ taskId: 'pr-ask', agentId: 'pg', kind: 'ask', prompt: 'x', status: 'queued', phase: 'awaiting-duplicate-decision', targetTaskId: 'pr-ref-done', duplicateCandidates: [{ taskId: 'pr-ref-done', relation: 'exact' }] });
  const blockedOld = await createTask({ taskId: 'pr-blocked', agentId: 'pg', kind: 'ask', prompt: 'b', status: 'blocked', phase: 'blocked_login' });
  {
    const f = taskStoragePath();
    const d = JSON.parse(fs.readFileSync(f, 'utf8'));
    for (const id of ['pr-active', 'pr-old-done', 'pr-undeliv', 'pr-undeliv-pending', 'pr-ref-done', 'pr-ask', 'pr-blocked']) d.tasks[id].updatedAt = oldIso;
    d.tasks['pr-old-undeliv'].updatedAt = oldIso40;
    d.tasks['pr-recent-undeliv'].updatedAt = oldIso20;
    fs.writeFileSync(f, JSON.stringify(d));
  }
  const prResult = await pruneTasks(7);
  ok('prune-terminal-only-protect-active-referenced', prResult.removed === 2 && prResult.removedIds.includes('pr-old-done') && prResult.removedIds.includes('pr-old-undeliv') && getTask('pr-active') && getTask('pr-ref-done') && getTask('pr-ask') && getTask('pr-blocked') && getTask('pr-undeliv') && getTask('pr-undeliv-pending') && getTask('pr-recent-undeliv'), JSON.stringify(prResult));

  // ---------- E. 优先级 aging / 防饥饿 / 指标 ----------
  configureTaskStorage({ file: path.join(TMP, 'scheduler-tasks.json'), logFile: path.join(TMP, 'scheduler.log') });
  const nowS = Date.now();
  const oldLow = { taskId: 's-low', agentId: 'sa', status: 'queued', phase: 'received', priority: 0, createdAt: new Date(nowS - 1000000).toISOString(), queuedAt: new Date(nowS - 900000).toISOString(), updatedAt: new Date(nowS - 900000).toISOString() };
  const highNew = { taskId: 's-high', agentId: 'sb', status: 'queued', phase: 'received', priority: 9, createdAt: new Date(nowS - 1000).toISOString(), queuedAt: new Date(nowS - 1000).toISOString(), updatedAt: new Date(nowS - 1000).toISOString() };
  const midAged = { taskId: 's-mid', agentId: 'sc', status: 'queued', phase: 'received', priority: 0, createdAt: new Date(nowS - 400000).toISOString(), queuedAt: new Date(nowS - 300000).toISOString(), updatedAt: new Date(nowS - 300000).toISOString() };
  const sameAgentSecond = { taskId: 's-same2', agentId: 'sb', status: 'queued', phase: 'received', priority: 9, createdAt: new Date(nowS - 500).toISOString(), queuedAt: new Date(nowS - 500).toISOString(), updatedAt: new Date(nowS - 500).toISOString() };
  const awaitTask = { taskId: 's-await', agentId: 'sd', status: 'queued', phase: 'awaiting-duplicate-decision', priority: 9, createdAt: new Date(nowS - 999999999).toISOString(), queuedAt: new Date(nowS - 999999999).toISOString(), updatedAt: new Date(nowS - 999999999).toISOString() };
  const busyTask = { taskId: 's-busy', agentId: 'se', status: 'running', phase: 'waiting_answer', priority: 0, createdAt: new Date(nowS - 1000).toISOString(), queuedAt: new Date(nowS - 1000).toISOString(), updatedAt: new Date(nowS - 1000).toISOString() };
  const busyQueued = { taskId: 's-busyq', agentId: 'se', status: 'queued', phase: 'received', priority: 9, createdAt: new Date(nowS - 1000).toISOString(), queuedAt: new Date(nowS - 1000).toISOString(), updatedAt: new Date(nowS - 1000).toISOString() };
  const cfgS = { ...readSchedulerConfig(), priorityAgingSec: 300, starvationGuardSec: 900 };
  ok('aging-formula', computeEffectivePriority(oldLow, nowS, cfgS) === 3 && computeEffectivePriority(highNew, nowS, cfgS) === 9 && computeEffectivePriority(midAged, nowS, cfgS) === 1 && computeEffectivePriority(awaitTask, nowS, cfgS) === 9, JSON.stringify({ low: computeEffectivePriority(oldLow, nowS, cfgS), mid: computeEffectivePriority(midAged, nowS, cfgS) }));
  const blockedWait = { ...midAged, status: 'blocked', phase: 'blocked_login' };
  ok('blocked-no-aging', computeEffectivePriority(blockedWait, nowS, cfgS) === 0);
  const sel = selectNextTasks({ 's-low': oldLow, 's-high': highNew, 's-mid': midAged, 's-same2': sameAgentSecond, 's-await': awaitTask, 's-busy': busyTask, 's-busyq': busyQueued }, { now: nowS, cfg: cfgS });
  const pickedIds = sel.picked.map((r) => r.taskId);
  ok('starvation-force-and-per-agent', pickedIds.includes('s-low') && pickedIds.includes('s-mid') && !pickedIds.includes('s-await') && !pickedIds.includes('s-busyq') && sel.starvationForced >= 1 && sel.agedPromoted >= 2, JSON.stringify({ picked: pickedIds, forced: sel.starvationForced, aged: sel.agedPromoted, rows: sel.eligible.map((r) => [r.taskId, r.eff, r.forced]) }));
  const lowRow = sel.eligible.find((r) => r.taskId === 's-low');
  const sameHighRow = sel.eligible.find((r) => r.taskId === 's-high');
  ok('starved-low-before-same-eff-later', lowRow && lowRow.eff === 9 && lowRow.forced === true && sel.picked.findIndex((r) => r.taskId === 's-low') <= sel.picked.findIndex((r) => r.taskId === 's-high'));
  const metrics = computeQueueMetrics({ 's-low': oldLow, 's-high': highNew, 's-mid': midAged, 's-await': awaitTask, 's-busy': busyTask, retryOne: { taskId: 'r1', agentId: 'z', status: 'running', phase: 'retrying', eligibleAt: new Date(nowS - 1000).toISOString() }, blockedOne: { taskId: 'b1', agentId: 'z2', status: 'blocked', phase: 'blocked_login' } }, nowS, cfgS);
  ok('queue-metrics', metrics.queueDepth === 4 && metrics.retryingTasks === 1 && metrics.retryQueued === 1 && metrics.blockedTasks === 1 && metrics.activeTasks === 1 && metrics.oldestQueuedSec >= 900 && metrics.agedPromoted >= 2, JSON.stringify(metrics));
  const rawProbeNew = readSchedulerConfig({ pageInterferenceProbeSec: 7, pageInterferenceFallbackSec: 11 });
  const rawProbeAlias = readSchedulerConfig({ interferenceProbeSec: 9 });
  ok('scheduler-config-page-interference-key', rawProbeNew.pageInterferenceProbeSec === 7 && rawProbeNew.pageInterferenceFallbackSec === 11 && rawProbeAlias.pageInterferenceProbeSec === 9, JSON.stringify({ a: rawProbeNew.pageInterferenceProbeSec, b: rawProbeAlias.pageInterferenceProbeSec }));
  const manyActive = {};
  for (let i = 0; i < 4; i++) manyActive['ma' + i] = { taskId: 'ma' + i, agentId: 'ma' + i, status: 'running', phase: 'waiting_answer', createdAt: new Date(nowS - 1000).toISOString() };
  const manyQueued = { mq1: { taskId: 'mq1', agentId: 'q1', status: 'queued', phase: 'received', createdAt: new Date(nowS - 2000).toISOString() }, mq2: { taskId: 'mq2', agentId: 'q2', status: 'queued', phase: 'received', createdAt: new Date(nowS - 2000).toISOString() } };
  const selFull = selectNextTasks({ ...manyActive, ...manyQueued }, { now: nowS, cfg: { ...cfgS, maxConcurrent: 4 } });
  const selThree = selectNextTasks({ ...manyActive, ...manyQueued }, { now: nowS, cfg: { ...cfgS, maxConcurrent: 5 } });
  ok('max-concurrent-counts-active-running', selFull.picked.length === 0 && selThree.picked.length === 1, JSON.stringify({ full: selFull.picked.length, plusOne: selThree.picked.length }));
  const oldRetry = { taskId: 'r-old', agentId: 'ra', status: 'running', phase: 'retrying', priority: 0, eligibleAt: new Date(nowS - 950000).toISOString(), createdAt: new Date(nowS - 1000000).toISOString(), updatedAt: new Date(nowS - 950000).toISOString() };
  const highQ = { taskId: 'h-q', agentId: 'hb', status: 'queued', phase: 'received', priority: 9, createdAt: new Date(nowS - 1000).toISOString(), queuedAt: new Date(nowS - 1000).toISOString(), updatedAt: new Date(nowS - 1000).toISOString() };
  const retryEff = computeEffectivePriority(oldRetry, nowS, cfgS);
  const selRetryStarve = selectNextTasks({ 'r-old': oldRetry, 'h-q': highQ }, { now: nowS, cfg: { ...cfgS, maxConcurrent: 1 } });
  const metRetry = computeQueueMetrics({ 'r-old': oldRetry }, nowS, cfgS);
  ok('retrying-aging-and-starvation', retryEff === 3 && selRetryStarve.picked.length === 1 && selRetryStarve.picked[0].taskId === 'r-old' && selRetryStarve.picked[0].eff === 9 && selRetryStarve.picked[0].forced === true && selRetryStarve.starvationForced >= 1 && metRetry.retryingTasks === 1 && metRetry.agedPromoted >= 1, JSON.stringify({ retryEff, picked: selRetryStarve.picked.map((x) => [x.taskId, x.eff, x.forced]), metRetry }));

  // ---------- F. 去重键 / 候选排序 / targetTaskId ----------
  const fA = path.join(TMP, 'doc-a.txt');
  const fB = path.join(TMP, 'doc-b.txt');
  fs.writeFileSync(fA, 'version-A');
  fs.writeFileSync(fB, 'version-B');
  const baseReq = { tool: 'glm_review', agentId: 'agent-r', kind: 'review', root: TMP, version: '2.0.0', batch: 'b1', title: 't1', instruction: 'review this', files: [fA], model: 'm1', allowExternal: false, done: false };
  const h1 = await computeRequestHash(baseReq);
  const h2 = await computeRequestHash({ ...baseReq, instruction: 'review this' });
  const hPath = await computeRequestHash({ ...baseReq, files: [path.relative(ROOT, fA)] });
  const hFileChanged = await computeRequestHash({ ...baseReq, files: [fB] });
  const hTitle = await computeRequestHash({ ...baseReq, title: 't2' });
  const hAgent = await computeRequestHash({ ...baseReq, agentId: 'agent-other' });
  const hDone = await computeRequestHash({ ...baseReq, done: true });
  const hModel = await computeRequestHash({ ...baseReq, model: 'm2' });
  const hAllow = await computeRequestHash({ ...baseReq, allowExternal: true });
  ok('hash-stable-normalized', h1 === h2);
  const hAbs = await computeRequestHash({ ...baseReq, files: [fA.replace(/\\/g, '/')] });
  ok('hash-file-content-path-change-new', hAbs === h1 && hPath === h1 && hFileChanged !== h1 && hTitle !== h1 && hAgent !== h1 && hDone !== h1 && hModel !== h1 && hAllow !== h1, JSON.stringify({ h1, hAbs, hPath, hFileChanged, hTitle, hAgent }));
  const hs1 = await computeRequestHash({ ...baseReq, tool: 'glm_self_review', kind: 'self-review', agentId: 'plugin-self-review-abcd-123' });
  const hs2 = await computeRequestHash({ ...baseReq, tool: 'glm_self_review', kind: 'self-review', agentId: 'plugin-self-review-abcd-123-9f2e' });
  ok('self-review-isolate-canonical-hash', hs1 === hs2 && dedupAgentScope('plugin-self-review-abcd-123-9f2e', 'self-review') === 'plugin-self-review-abcd-123');
  ok('similar-similarity', similarityRatio('同一段评审要求文本', '同一段评审要求文本！') > 0.7 && Array.isArray(findSimilarCandidates([], {})));
  const simNow = normalizeRootDir(ROOT);
  const simPool = [
    { taskId: 'sim-mine', agentId: 'agent-sim', kind: 'ask', root: simNow, version: '2.0.0', batch: 'b1', prompt: 'similar prompt for filter test' },
    { taskId: 'sim-other-agent', agentId: 'agent-x', kind: 'ask', root: simNow, version: '2.0.0', batch: 'b1', prompt: 'similar prompt for filter test' },
    { taskId: 'sim-other-root', agentId: 'agent-sim', kind: 'ask', root: 'D:/other/root', version: '2.0.0', batch: 'b1', prompt: 'similar prompt for filter test' },
    { taskId: 'sim-noroot', agentId: 'agent-sim', kind: 'ask', version: '2.0.0', batch: 'b1', prompt: 'similar prompt for filter test' },
  ];
  const simFiltered = findSimilarCandidates(simPool, { kind: 'ask', version: '2.0.0', batch: 'b1', prompt: 'similar prompt for filter test!', agentId: 'agent-sim', root: ROOT, threshold: 0.5 });
  ok('similar-filter-agent-root', simFiltered.length === 1 && simFiltered[0].taskId === 'sim-mine', JSON.stringify(simFiltered.map((x) => x.taskId)));

  const mkCand = (taskId, status, phase, createdAt, updatedAt, extra = {}) => ({ taskId, agentId: 'a', kind: 'ask', requestHash: 'h', relation: 'exact', status, phase, createdAt, updatedAt, result: extra.result || '', ...extra });
  const candsRaw = [
    mkCand('c-queued2', 'queued', 'queued', '2026-01-02T00:00:00Z', '2026-01-02T00:00:00Z'),
    mkCand('c-queued1', 'queued', 'queued', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z'),
    mkCand('c-running', 'running', 'waiting_answer', '2026-01-03T00:00:00Z', '2026-01-03T00:00:00Z'),
    mkCand('c-done-old', 'done', 'completed', '2026-01-04T00:00:00Z', '2026-01-05T00:00:00Z', { result: 'R-old' }),
    mkCand('c-done-new', 'done', 'completed', '2026-01-01T00:00:00Z', '2026-01-09T00:00:00Z', { result: 'R-new' }),
    mkCand('c-fail', 'failed', 'failed', '2026-01-08T00:00:00Z', '2026-01-08T00:00:00Z'),
    mkCand('c-await', 'queued', 'awaiting-duplicate-decision', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z'),
    mkCand('c-sim', 'done', 'completed', '2026-01-10T00:00:00Z', '2026-01-10T00:00:00Z', { result: 'SIM', relation: 'similar' }),
  ];
  const sorted = sortDuplicateCandidates(candsRaw);
  const sortedIds = sorted.map((t) => t.taskId);
  ok('candidates-sort-exact-groups', JSON.stringify(sortedIds) === JSON.stringify(['c-running', 'c-queued1', 'c-queued2', 'c-done-new', 'c-done-old', 'c-fail', 'c-await', 'c-sim']), JSON.stringify(sortedIds));
  const chosenDefault = chooseReuseCandidate(candsRaw, {});
  ok('choose-reuse-default', chosenDefault && chosenDefault.taskId === 'c-running', JSON.stringify(chosenDefault && chosenDefault.taskId));
  const onlyDone = candsRaw.filter((t) => ['c-done-old', 'c-done-new', 'c-fail', 'c-await'].includes(t.taskId));
  ok('choose-reuse-done-latest', chooseReuseCandidate(onlyDone, {})?.taskId === 'c-done-new');
  let inv1 = '';
  try { chooseReuseCandidate(onlyDone, { targetTaskId: 'c-fail' }); } catch (e) { inv1 = e.code || e.message; }
  let inv2 = '';
  try { chooseReuseCandidate(onlyDone, { targetTaskId: 'c-missing' }); } catch (e) { inv2 = e.code || e.message; }
  let inv3 = '';
  try { chooseReuseCandidate(candsRaw, { targetTaskId: 'c-sim' }); } catch (e) { inv3 = e.code || e.message; }
  let inv4 = '';
  try { chooseReuseCandidate(candsRaw, { targetTaskId: 'c-await' }); } catch (e) { inv4 = e.code || e.message; }
  ok('target-task-validation', inv1 === 'invalid-target-task' && inv2 === 'invalid-target-task' && inv3 === 'invalid-target-task' && inv4 === 'invalid-target-task', JSON.stringify({ inv1, inv2, inv3, inv4 }));
  ok('candidate-summary-safe', (() => { const s = candidateSummary({ taskId: 'x', status: 'done', phase: 'completed', result: 'hello world', instruction: 'i'.repeat(500), requestFiles: [{ name: 'f', size: 1, sha256: 'abc' }] }, { requestHash: 'h' }); return s.taskId === 'x' && s.resultPreview.length < 230 && s.instructionSummary.length < 140 && s.files.length === 1; })());

  // ---------- G. 诊断快照脱敏/容量/并发 ----------
  const page = sanitizePage({
    url: 'https://chatglm.cn/chat/general/abc?token=SECRET&x=1#frag', loggedIn: true, modelText: 'GLM-5.4 深度思考', deepModel: true,
    userMsgCount: 3, assistantCount: 2, baseline: { user: 1, assistant: 1 }, generating: false, stopped: false,
    buttonTexts: ['重新回答', '复制'], lastAnswer: '这是完整回答正文-不应写入', thinking: '完整思考过程-不应写入', uploadCards: [{ name: 'a.txt' }],
  });
  const pageJson = JSON.stringify(page);
  const ansLen = '这是完整回答正文-不应写入'.length;
  const thinkLen = '完整思考过程-不应写入'.length;
  ok('diagnostic-page-sanitized', page.url === 'https://chatglm.cn/chat/general/abc' && !pageJson.includes('SECRET') && !pageJson.includes('完整回答正文') && !pageJson.includes('完整思考过程') && page.lastAnswerLen === ansLen && page.lastAnswerFingerprint.includes(':') && page.thinkingLen === thinkLen, pageJson);
  const ev = buildDiagnosticEvent({ taskId: 'diag-task', event: 'reply-stopped-detected', errorCode: 'answer-stopped-real', decision: 'confirmed-stopped', recoveryAction: 'regenerate', page: { url: 'https://chatglm.cn/x?a=1', lastAnswer: '正文不能入库', generating: false, stopped: true, baseline: { userMsgBaseline: 2, assistantMsgBaseline: 1 } }, detail: 'safe-detail-only' });
  const evJson = JSON.stringify(ev);
  const expectedSnap = path.join(TMP, 'diagnostics', ev.diagId + '.json');
  ok('diagnostic-event-no-raw-body', !evJson.includes('正文不能入库') && evJson.includes('safe-detail-only') && !evJson.includes('?a=1') && ev.diagId.startsWith('diag-') && ev.page.baseline.user === 2 && path.resolve(ROOT, ev.snapshotFile).toLowerCase() === path.resolve(expectedSnap).toLowerCase(), evJson.slice(0, 600));
  resetDiagnosticsStats();
  const w1 = await writeDiagnostic({ taskId: 'diag-task', event: 'test-write', errorCode: 'x', page: { url: 'https://chatglm.cn/x', lastAnswer: '秘密正文', generating: false, stopped: false } });
  ok('diagnostic-write-file', w1.ok && fs.existsSync(w1.file) && !fs.readFileSync(w1.file, 'utf8').includes('秘密正文') && w1.bytes <= 256 * 1024 && path.resolve(ROOT, w1.event.snapshotFile).toLowerCase() === path.resolve(w1.file).toLowerCase(), JSON.stringify(w1));
  ok('diagnostic-bytes-count', diagnosticsBytes() === fs.statSync(w1.file).size && diagnosticsBytes() > 0);
  // 每任务 ≤5 且目录 ≤20MiB，保留最新
  for (let i = 0; i < 9; i++) await writeDiagnostic({ taskId: 'diag-keep', event: 'many-' + i, page: { generating: false }, detail: 'n=' + i });
  const keepFiles = fs.readdirSync(path.join(TMP, 'diagnostics')).filter((n) => n.endsWith('.json')).map((n) => ({ n, j: JSON.parse(fs.readFileSync(path.join(TMP, 'diagnostics', n), 'utf8')) })).filter((x) => x.j.taskId === 'diag-keep');
  ok('diagnostic-per-task-5', keepFiles.length === 5, 'count=' + keepFiles.length);
  // 8 并发写入者各 50 份
  resetDiagnosticsStats();
  const writers = [];
  for (let w = 0; w < 8; w++) {
    writers.push((async () => {
      for (let i = 0; i < 50; i++) {
        await writeDiagnostic({ taskId: 'diag-w' + w, event: 'batch-' + i, errorCode: 'e', page: { generating: false, stopped: false }, detail: 'w=' + w + ' i=' + i });
      }
    })());
  }
  await TIMEOUT(Promise.all(writers), 120000, 'diag-concurrent');
  await waitDiagnosticsIdle();
  const dirNow = path.join(TMP, 'diagnostics');
  const allNow = fs.readdirSync(dirNow).filter((n) => n.endsWith('.json'));
  let totalBytes = 0; const perTask = new Map(); let maxFile = 0; let newestW = '';
  for (const n of allNow) {
    const full = path.join(dirNow, n); const j = JSON.parse(fs.readFileSync(full, 'utf8')); const sz = fs.statSync(full).size;
    totalBytes += sz; maxFile = Math.max(maxFile, sz); perTask.set(j.taskId, (perTask.get(j.taskId) || 0) + 1);
    if (j.taskId === 'diag-w0') { if (!newestW || j.ts > newestW) newestW = j.ts; }
  }
  ok('diagnostic-capacity-3-conditions', totalBytes <= 20 * 1024 * 1024 && maxFile <= 256 * 1024 && [...perTask.values()].every((c) => c <= 5) && perTask.get('diag-w0') === 5 && allNow.length >= 40, JSON.stringify({ totalBytes, maxFile, perTask: [...perTask.entries()], count: allNow.length }));
  // 临时半写文件不当作有效快照
  fs.writeFileSync(path.join(dirNow, '.tmp-999-1-abc'), '{bad json');
  const cleanupRes = await cleanupDiagnostics({ dir: dirNow });
  ok('diagnostic-cleanup-ignores-temp', cleanupRes.ok && fs.readdirSync(dirNow).filter((n) => n.endsWith('.json')).every((n) => !n.startsWith('.tmp-')) && fs.existsSync(path.join(dirNow, '.tmp-999-1-abc')));
  const bytesWithTmp = diagnosticsBytes();
  const expectedSnapBytes = fs.readdirSync(dirNow).filter((n) => n.endsWith('.json')).reduce((a, n) => a + fs.statSync(path.join(dirNow, n)).size, 0);
  ok('diagnostic-bytes-includes-tmp', bytesWithTmp === expectedSnapBytes + fs.statSync(path.join(dirNow, '.tmp-999-1-abc')).size, JSON.stringify({ bytesWithTmp, expectedSnapBytes }));
  const oldTmpT = new Date(Date.now() - 20 * 60 * 1000);
  fs.utimesSync(path.join(dirNow, '.tmp-999-1-abc'), oldTmpT, oldTmpT);
  const cleanupStale = await cleanupDiagnostics({ dir: dirNow });
  ok('diagnostic-stale-tmp-cleaned', cleanupStale.ok && !fs.existsSync(path.join(dirNow, '.tmp-999-1-abc')) && cleanupStale.removed.some((r) => r.reason === 'stale-tmp'));
  {
    const bdir = path.join(TMP, 'diag-budget');
    fs.mkdirSync(bdir, { recursive: true });
    const mkB = (id, taskId, ts, size) => fs.writeFileSync(path.join(bdir, id), JSON.stringify({ taskId, ts, pad: 'p'.repeat(size) }));
    mkB('diag-b1-old.json', 'tb1', '2026-01-01T00:00:00Z', 300); mkB('diag-b1-new.json', 'tb1', '2026-01-03T00:00:00Z', 300);
    mkB('diag-b2-old.json', 'tb2', '2026-01-01T01:00:00Z', 300); mkB('diag-b2-new.json', 'tb2', '2026-01-03T01:00:00Z', 300);
    mkB('diag-b3-old.json', 'tb3', '2026-01-01T02:00:00Z', 300); mkB('diag-b3-new.json', 'tb3', '2026-01-03T02:00:00Z', 300);
    const newestSizes = ['diag-b1-new.json', 'diag-b2-new.json', 'diag-b3-new.json'].map((n) => fs.statSync(path.join(bdir, n)).size);
    const budget = newestSizes.reduce((a, b) => a + b, 0) + 10;
    const rr = cleanupDiagnosticsUnlocked({ dir: bdir, maxDirBytes: budget });
    const left = fs.readdirSync(bdir);
    ok('diagnostic-dir-budget-keeps-newest-per-task', left.length === 3 && ['diag-b1-new.json', 'diag-b2-new.json', 'diag-b3-new.json'].every((n) => left.includes(n)) && rr.removed.length === 3 && rr.bytes <= budget, JSON.stringify({ left, removed: rr.removed, budget, bytes: rr.bytes }));
    const hard = cleanupDiagnosticsUnlocked({ dir: bdir, maxDirBytes: newestSizes[0] });
    const leftHard = fs.readdirSync(bdir);
    const bytesHard = leftHard.reduce((a, n) => a + fs.statSync(path.join(bdir, n)).size, 0);
    ok('diagnostic-dir-budget-hard-cap', bytesHard <= newestSizes[0] && hard.removed.some((r) => r.reason === 'dir-budget-hard'), JSON.stringify({ leftHard, bytesHard, removed: hard.removed }));
  }
  resetDiagnosticsStats();
  const badDirFile = path.join(TMP, 'diag-not-a-dir');
  fs.writeFileSync(badDirFile, 'x');
  configureDiagnosticsStorage({ dir: badDirFile, lockFile: path.join(TMP, 'bad-diag.lock'), logFile: path.join(TMP, 'scheduler.log') });
  const wBad = await writeDiagnostic({ taskId: 'diag-bad-dir', event: 'bad-dir' });
  const stBad = getDiagnosticsStats();
  ok('diagnostic-write-rejected-metric-separated', wBad.ok === false && stBad.diagWriteRejected === 1 && stBad.diagCleanupSkipped === 0, JSON.stringify({ wBad, stBad }));
  configureDiagnosticsStorage({ dir: path.join(TMP, 'diagnostics'), lockFile: path.join(TMP, 'diagnostics.lock'), logFile: path.join(TMP, 'scheduler.log') });
  // 陈旧锁（死 pid）可接管
  fs.writeFileSync(path.join(TMP, 'diagnostics.lock'), JSON.stringify({ pid: 999998, at: 1 }));
  const wStale = await writeDiagnostic({ taskId: 'diag-stale-lock', event: 'stale-lock', page: { generating: false } });
  ok('diagnostic-stale-lock-takeover', wStale.ok && fs.existsSync(wStale.file));
  const lockHealPath = path.join(TMP, 'heal-diagnostics.lock');
  fs.writeFileSync(lockHealPath, JSON.stringify({ pid: 999998, at: 1 }));
  const healedDead = healDiagnosticsLockOnStartup(lockHealPath);
  const healedGone = !fs.existsSync(lockHealPath);
  fs.writeFileSync(lockHealPath, JSON.stringify({ pid: process.ppid || 4, at: Date.now() }));
  const healedAlive = healDiagnosticsLockOnStartup(lockHealPath);
  ok('diag-lock-startup-heal-dead-keeps-alive', healedDead.healed === true && healedGone && healedAlive.healed === false && healedAlive.alive === true && fs.existsSync(lockHealPath), JSON.stringify({ healedDead, healedAlive }));
  try { fs.unlinkSync(lockHealPath); } catch { /* ignore */ }
  ok('diag-id-includes-pid', newDiagId('t').includes('-' + process.pid.toString(36) + '-'));
  const taskLockHealPath = path.join(TMP, 'heal-tasks.lock');
  fs.writeFileSync(taskLockHealPath, JSON.stringify({ pid: 999998, at: 1 }));
  const healedTaskDead = healTaskStorageLockOnStartup(taskLockHealPath);
  const healedTaskGone = !fs.existsSync(taskLockHealPath);
  fs.writeFileSync(taskLockHealPath, JSON.stringify({ pid: process.ppid || 4, at: Date.now() }));
  const healedTaskAlive = healTaskStorageLockOnStartup(taskLockHealPath);
  ok('task-lock-startup-heal-dead-keeps-alive', healedTaskDead.healed === true && healedTaskGone && healedTaskAlive.healed === false && healedTaskAlive.alive === true && fs.existsSync(taskLockHealPath), JSON.stringify({ healedTaskDead, healedTaskAlive }));
  try { fs.unlinkSync(taskLockHealPath); } catch { /* ignore */ }

  // ---------- H. 调度器 tick（硬超时/诊断/health） ----------
  configureTaskStorage({ file: path.join(TMP, 'tick-tasks.json'), logFile: path.join(TMP, 'scheduler.log') });
  await createTask({ taskId: 'tick-hard', agentId: 'tg', kind: 'ask', prompt: 'h', status: 'queued', hardTimeoutSec: 30 });
  await markTaskBlocked('tick-hard', 'blocked_page-interference', { reason: 'page-user-interference', errorCode: 'page-user-interference' });
  await createTask({ taskId: 'tick-await-hard', agentId: 'tg2', kind: 'ask', prompt: 'ah', status: 'queued', phase: 'awaiting-duplicate-decision', hardTimeoutSec: 10 });
  const tickRes = await runSchedulerTick({ now: Date.now() + 60000, noClaim: true, skipPrune: true });
  const hardNow = getTask('tick-hard');
  const hardAwait = getTask('tick-await-hard');
  ok('scheduler-tick-hard-timeout-blocked-and-awaiting', tickRes.timedOut.includes('tick-hard') && tickRes.timedOut.includes('tick-await-hard') && hardNow.status === 'timeout' && hardNow.errorCode === 'hard-timeout' && hardNow.phase === 'timeout' && hardNow.result === '' && hardAwait.status === 'timeout' && hardAwait.errorCode === 'hard-timeout' && hardAwait.phase === 'timeout', JSON.stringify({ tickRes: tickRes.timedOut, hardNow: hardNow.status, hardAwait: hardAwait.status }));
  const hl = await schedulerHealth();
  ok('scheduler-health-fields', typeof hl.running === 'boolean' && typeof hl.intervalMs === 'number' && typeof hl.oldestQueuedSec === 'number' && typeof hl.retryingTasks === 'number' && typeof hl.blockedTasks === 'number' && typeof hl.diagLockFailures === 'number' && typeof hl.diagCleanupSkipped === 'number' && typeof hl.diagWriteRejected === 'number' && typeof hl.lastRecoveryAction === 'string' && typeof hl.lastDiagId === 'string' && hl.lastRecoveryAction === 'hard-timeout' && !!hl.lastDiagId, JSON.stringify(hl));

  // ---------- I. runTool/callTool 响应语义（不触发 Chrome 的路径） ----------
  configureTaskStorage({ file: path.join(TMP, 'api-tasks.json'), logFile: path.join(TMP, 'scheduler.log') });
  configureDiagnosticsStorage({ dir: path.join(TMP, 'api-diagnostics'), lockFile: path.join(TMP, 'api-diagnostics.lock'), logFile: path.join(TMP, 'scheduler.log') });
  const cfgModel = (() => { try { return String(JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8')).model || ''); } catch { return ''; } })();
  const badPriority = await runTool('agent-api', 'glm_ask', { prompt: 'hello', priority: 99, version: '2.0.0', batch: 'bl' });
  ok('invalid-priority-response', badPriority.ok === false && badPriority.accepted === false && badPriority.pending === false && badPriority.errorCode === 'invalid-priority' && badPriority.result === null && !('taskId' in badPriority), JSON.stringify(badPriority));
  const badHard = await runTool('agent-api', 'glm_ask', { prompt: 'hello', hardTimeoutSec: -5, version: '2.0.0', batch: 'bl' });
  ok('invalid-hard-timeout-response', badHard.ok === false && badHard.accepted === false && badHard.errorCode === 'invalid-hard-timeout');
  const noContent = await runTool('agent-api', 'glm_ask', { version: '2.0.0', batch: 'bl' });
  ok('no-content-param-rejected-no-task', noContent.ok === false && noContent.accepted === false && readTasks().tasks && Object.keys(readTasks().tasks).length === 0, JSON.stringify(noContent));
  const notFoundWait = await callTool('glm_wait', { taskId: 'task-does-not-exist', timeoutSec: 0 });
  ok('wait-task-not-found-shape', notFoundWait.ok === false && notFoundWait.accepted === true && notFoundWait.pending === false && notFoundWait.errorCode === 'task-not-found' && notFoundWait.status === 'not-found' && notFoundWait.result === null && !('taskId' in notFoundWait) && !!notFoundWait.diagId, JSON.stringify(notFoundWait));
  const notFoundStatus = await callTool('glm_status', { taskId: 'task-does-not-exist-2' });
  ok('status-task-not-found-shape', notFoundStatus.ok === false && notFoundStatus.pending === false && notFoundStatus.errorCode === 'task-not-found' && notFoundStatus.result === null && !('taskId' in notFoundStatus) && !!notFoundStatus.diagId, JSON.stringify(notFoundStatus));
  const notFoundCancel = await callTool('glm_cancel', { taskId: 'task-does-not-exist-3' });
  ok('cancel-task-not-found-shape', notFoundCancel.ok === false && notFoundCancel.pending === false && notFoundCancel.errorCode === 'task-not-found' && !('taskId' in notFoundCancel), JSON.stringify(notFoundCancel));

  // 手动创建同键 done 任务 → runTool 默认 reuse（不触发 Chrome、不新建）
  const reqArgs = { prompt: 'dedup-question-uniq-1', version: '2.0.0', batch: 'b-dup', timeoutSec: 5 };
  const hAsk = await computeRequestHash({ tool: 'glm_ask', agentId: 'agent-api', kind: 'ask', root: ROOT, version: '2.0.0', batch: 'b-dup', title: '', prompt: reqArgs.prompt, instruction: '', files: [], done: false, model: cfgModel, allowExternal: false });
  const doneSeed = await createTask({ taskId: 'seed-done', agentId: 'agent-api', requestedAgentId: 'agent-api', kind: 'ask', version: '2.0.0', batch: 'b-dup', prompt: reqArgs.prompt, requestHash: hAsk, status: 'done', phase: 'completed', result: 'DONE-ANSWER', deliveryState: 'available' });
  const reuseRes = await TIMEOUT(runTool('agent-api', 'glm_ask', reqArgs), 30000, 'dedup-reuse');
  const reuse2 = await TIMEOUT(runTool('agent-api', 'glm_ask', reqArgs), 30000, 'dedup-reuse2');
  ok('runTool-default-reuse-done', reuseRes.ok === true && reuseRes.pending === false && reuseRes.result === 'DONE-ANSWER' && reuseRes.reused === true && reuseRes.reusedTaskId === 'seed-done' && Array.isArray(reuseRes.candidates) && reuseRes.candidates.length >= 1 && reuse2.taskId === 'seed-done' && Object.keys(readTasks().tasks).length === 1, JSON.stringify({ reuseRes, count: Object.keys(readTasks().tasks).length }));
  // 指纹任一变化 → 新任务（不误复用旧结论）：用不同 title（同 prompt）触发新建；验证 hash 不同且新任务已在队列（不等待完成）
  const diffHash = await computeRequestHash({ tool: 'glm_ask', agentId: 'agent-api', kind: 'ask', root: ROOT, version: '2.0.0', batch: 'b-dup', title: 'another', prompt: reqArgs.prompt, instruction: '', files: [], done: false, model: cfgModel, allowExternal: false });
  ok('changed-parameter-changes-hash', diffHash !== hAsk);
  // 显式 invalid-target-task：不创建任务、不带 taskId
  const beforeCnt = Object.keys(readTasks().tasks).length;
  const invTarget = await runTool('agent-api', 'glm_ask', { ...reqArgs, duplicateDecision: 'reuse', targetTaskId: 'seed-nope' });
  ok('runTool-invalid-target-task', invTarget.ok === false && invTarget.accepted === false && invTarget.errorCode === 'invalid-target-task' && invTarget.result === null && !('taskId' in invTarget) && Object.keys(readTasks().tasks).length === beforeCnt, JSON.stringify(invTarget));

  // duplicatePolicy:ask → 待决策持久化任务（不执行）→ glm_decide_duplicate reuse 返回 done 候选结果
  const askRes = await TIMEOUT(runTool('agent-api', 'glm_ask', { ...reqArgs, duplicatePolicy: 'ask' }), 30000, 'dedup-ask');
  const pendingTask = getTask(askRes.taskId);
  ok('duplicate-ask-persists-pending-task', askRes.ok === true && askRes.pending === true && askRes.decisionRequired === true && askRes.taskId && pendingTask && pendingTask.status === 'queued' && pendingTask.phase === 'awaiting-duplicate-decision' && askRes.result === null && Array.isArray(askRes.candidates), JSON.stringify(askRes));
  const decReuseInv = await callTool('glm_decide_duplicate', { taskId: askRes.taskId, duplicateDecision: 'reuse', targetTaskId: 'seed-nope' });
  ok('decide-reuse-invalid-target', decReuseInv.ok === false && decReuseInv.accepted === false && decReuseInv.pending === false && decReuseInv.errorCode === 'invalid-target-task' && ReadKeepPending(askRes.taskId), JSON.stringify(decReuseInv));
  function ReadKeepPending(id) { const t = getTask(id); return !!(t && t.phase === 'awaiting-duplicate-decision'); }
  await updateTask('seed-done', { deliveryState: 'available', deliveredAt: '', deliverySource: '' });
  const decReuse = await callTool('glm_decide_duplicate', { taskId: askRes.taskId, duplicateDecision: 'reuse' });
  const afterPending = getTask(askRes.taskId);
  const seedAfterReuse = getTask('seed-done');
  ok('decide-reuse-returns-done-candidate', decReuse.ok === true && decReuse.pending === false && decReuse.reused === true && decReuse.reusedTaskId === 'seed-done' && decReuse.result === 'DONE-ANSWER' && decReuse.taskId === 'seed-done' && afterPending.status === 'canceled' && afterPending.mergedInto === 'seed-done' && seedAfterReuse.deliveryState === 'delivered' && seedAfterReuse.deliverySource === 'reuse', JSON.stringify({ decReuse, afterPending: { status: afterPending && afterPending.status, mergedInto: afterPending && afterPending.mergedInto }, seedDelivery: { state: seedAfterReuse && seedAfterReuse.deliveryState, source: seedAfterReuse && seedAfterReuse.deliverySource } }));
  // candidate-unavailable：待决策任务 + 无任何可复用候选（原候选已不存在）；v0.5 拒绝固定 ok:false,pending:false,result:null，任务待处理另以 taskPending 表达
  const pend2 = await createTask({ taskId: 'pend-unavailable', agentId: 'agent-api', kind: 'ask', version: '2.0.0', batch: 'b-dup', prompt: 'p-unavail', requestHash: 'sha256:no-such-candidate-hash', status: 'queued', phase: 'awaiting-duplicate-decision', targetTaskId: 'gone-id', duplicateCandidates: [{ taskId: 'gone-id', relation: 'exact' }] });
  const decUnavail = await callTool('glm_decide_duplicate', { taskId: 'pend-unavailable', duplicateDecision: 'reuse', targetTaskId: 'gone-id' });
  ok('decide-reuse-candidate-unavailable', decUnavail.ok === false && decUnavail.accepted === true && decUnavail.pending === false && decUnavail.taskPending === true && decUnavail.errorCode === 'candidate-unavailable' && decUnavail.taskId === 'pend-unavailable' && decUnavail.result === null && getTask('pend-unavailable').phase === 'awaiting-duplicate-decision', JSON.stringify(decUnavail));
  // not-awaiting-decision：拒绝语义固定 pending:false；非终态任务以 taskPending:true 表达，终态任务 taskPending:false
  await createTask({ taskId: 'q-notawait', agentId: 'agent-api', kind: 'ask', prompt: 'na', status: 'queued', phase: 'received' });
  const decNotAwaitPend = await callTool('glm_decide_duplicate', { taskId: 'q-notawait', duplicateDecision: 'new' });
  const decNotAwaitDone = await callTool('glm_decide_duplicate', { taskId: 'seed-done', duplicateDecision: 'reuse' });
  ok('decide-not-awaiting-decision-shape', decNotAwaitPend.ok === false && decNotAwaitPend.pending === false && decNotAwaitPend.taskPending === true && decNotAwaitPend.errorCode === 'not-awaiting-decision' && decNotAwaitPend.result === null && decNotAwaitDone.ok === false && decNotAwaitDone.pending === false && decNotAwaitDone.taskPending === false && decNotAwaitDone.errorCode === 'not-awaiting-decision', JSON.stringify({ pend: decNotAwaitPend, done: decNotAwaitDone }));

  // glm_wait/status/cancel 响应语义（不触发页面）
  const queuedWait = await createTask({ taskId: 'api-queued', agentId: 'agent-w', kind: 'ask', prompt: 'q', status: 'queued', phase: 'received' });
  const waitPend = await callTool('glm_wait', { taskId: 'api-queued', timeoutSec: 0 });
  ok('wait-pending-ok-true-pending-true-null-result', waitPend.ok === true && waitPend.pending === true && waitPend.timedOut === true && waitPend.result === null && waitPend.taskId === 'api-queued', JSON.stringify(waitPend));
  const statusPend = await callTool('glm_status', { taskId: 'api-queued' });
  ok('status-pending-ok-true-pending-true', statusPend.ok === true && statusPend.pending === true && statusPend.result === null && statusPend.task && statusPend.task.taskId === 'api-queued', JSON.stringify(statusPend));
  const cancelRes = await callTool('glm_cancel', { taskId: 'api-queued' });
  ok('cancel-tool-response', cancelRes.ok === true && cancelRes.accepted === true && cancelRes.pending === false && cancelRes.status === 'canceled' && cancelRes.canceled === true && cancelRes.result === null && getTask('api-queued').status === 'canceled', JSON.stringify(cancelRes));
  const cancelAgain = await callTool('glm_cancel', { taskId: 'api-queued' });
  ok('cancel-tool-idempotent', cancelAgain.ok === true && cancelAgain.alreadyTerminal === true && cancelAgain.status === 'canceled');
  const waitCanceled = await callTool('glm_wait', { taskId: 'api-queued', timeoutSec: 0 });
  ok('wait-canceled-ok-false-pending-false', waitCanceled.ok === false && waitCanceled.pending === false && waitCanceled.status === 'canceled' && waitCanceled.result === null && !!waitCanceled.errorCode, JSON.stringify(waitCanceled));
  const statusCanceled = await callTool('glm_status', { taskId: 'api-queued' });
  ok('status-query-ok-true-pending-false', statusCanceled.ok === true && statusCanceled.pending === false && statusCanceled.status === 'canceled' && statusCanceled.result === null, JSON.stringify(statusCanceled));
  const doneWaitTask = await createTask({ taskId: 'api-done', agentId: 'agent-w', kind: 'ask', prompt: 'd', status: 'done', phase: 'completed', result: 'RESULT-DONE', deliveryState: 'available' });
  const waitDone = await callTool('glm_wait', { taskId: 'api-done', timeoutSec: 0 });
  ok('wait-done-ok-true-result', waitDone.ok === true && waitDone.pending === false && waitDone.status === 'done' && waitDone.phase === 'completed' && waitDone.result === 'RESULT-DONE' && waitDone.taskId === 'api-done', JSON.stringify(waitDone));
  const statusDone = await callTool('glm_status', { taskId: 'api-done' });
  ok('status-done-ok-true-result', statusDone.ok === true && statusDone.pending === false && statusDone.result === 'RESULT-DONE', JSON.stringify(statusDone));
  const failedWaitTask = await createTask({ taskId: 'api-failed', agentId: 'agent-w', kind: 'ask', prompt: 'f', status: 'failed', phase: 'failed', errorCode: 'no-content' });
  const waitFailed = await callTool('glm_wait', { taskId: 'api-failed', timeoutSec: 0 });
  ok('wait-failed-ok-false-pending-false', waitFailed.ok === false && waitFailed.pending === false && waitFailed.status === 'failed' && waitFailed.errorCode === 'no-content' && waitFailed.result === null, JSON.stringify(waitFailed));
  // self-review 去重（isolate 随机后缀不参与键；复用同键 done 任务；hash 不一致时绝不调用 runTool 以免触发真实页面）
  const selfAgentBase = selfReviewAgentId([], '2.0.0', false);
  const selfReq = { tool: 'glm_self_review', agentId: selfAgentBase, kind: 'self-review', root: ROOT, version: '2.0.0', batch: 'b-self', title: '', prompt: 'self review instruction uniq', instruction: 'self review instruction uniq', files: [], done: false, model: cfgModel, allowExternal: false };
  const hSelf = await computeRequestHash(selfReq);
  const hSelfIso = await computeRequestHash({ ...selfReq, agentId: selfAgentBase + '-9f2e' });
  ok('self-review-hash-same-under-isolate', hSelf === hSelfIso, JSON.stringify({ selfAgentBase, hSelf, hSelfIso }));
  await createTask({ taskId: 'seed-self', agentId: selfAgentBase, kind: 'self-review', version: '2.0.0', batch: 'b-self', instruction: selfReq.instruction, requestHash: hSelf, status: 'done', phase: 'completed', result: 'SELF-DONE', deliveryState: 'available' });
  let selfReuse = { skipped: 'hash-mismatch' };
  if (hSelf === hSelfIso) {
    selfReuse = await TIMEOUT(runTool('agent-api', 'glm_self_review', { instruction: selfReq.instruction, version: '2.0.0', batch: 'b-self', isolate: true, timeoutSec: 5, files: [] }), 30000, 'self-reuse').catch((e) => ({ threw: String(e && e.message || e) }));
  }
  ok('self-review-isolate-dedup-reuse', selfReuse.ok === true && selfReuse.reused === true && selfReuse.reusedTaskId === 'seed-self' && selfReuse.result === 'SELF-DONE' && selfReuse.candidates && selfReuse.candidates.length >= 1, JSON.stringify(selfReuse));

  // 待决策任务保护、周期孤儿扫描、进行中重复候选挂接
  await createTask({ taskId: 'api-await-guard', agentId: 'agent-g', kind: 'ask', prompt: 'g', status: 'queued', phase: 'awaiting-duplicate-decision' });
  const retryGuard = await markTaskRetry('api-await-guard', { reason: 'x', errorCode: 'x' });
  const guardTask = getTask('api-await-guard');
  ok('markTaskRetry-cannot-unprotect-awaiting', guardTask.status === 'queued' && guardTask.phase === 'awaiting-duplicate-decision' && (await claimTask('api-await-guard', { ownerPid: process.pid, now: Date.now() })) === null && retryGuard && retryGuard.status === 'queued', JSON.stringify(guardTask));
  await createTask({ taskId: 'mr-sending', agentId: 'agent-mr', kind: 'ask', prompt: 'm', status: 'running', phase: 'sending', sendSubmitAt: '2026-12-19T00:00:00.000Z' });
  const mrSend = await markTaskRetry('mr-sending', { reason: 'reply-timeout', errorCode: 'reply-timeout' });
  const mrSendT = getTask('mr-sending');
  ok('markTaskRetry-sending-routed-blocked', mrSendT.status === 'blocked' && mrSendT.phase === 'blocked_runtime' && mrSendT.errorCode === 'resume-uncertain' && mrSendT.resumePhase === 'sending' && mrSendT.resumeUncertain === true && (await claimTask('mr-sending', { ownerPid: process.pid, now: Date.now() + 1000 })) === null, JSON.stringify({ mrSend, mrSendT }));
  await createTask({ taskId: 'mr-gen-nocid', agentId: 'agent-mr', kind: 'ask', prompt: 'm', status: 'running', phase: 'generating' });
  await markTaskRetry('mr-gen-nocid', { reason: 'reply-timeout', errorCode: 'reply-timeout' });
  const mrGenNoT = getTask('mr-gen-nocid');
  ok('markTaskRetry-nocid-routed-blocked', mrGenNoT.status === 'blocked' && mrGenNoT.phase === 'blocked_runtime' && mrGenNoT.errorCode === 'resume-uncertain' && mrGenNoT.resumePhase === 'generating' && mrGenNoT.resumeUncertain === true, JSON.stringify(mrGenNoT));
  await createTask({ taskId: 'mr-gen-cid', agentId: 'agent-mr', kind: 'ask', prompt: 'm', status: 'running', phase: 'generating', conversationId: 'cid-mr' });
  await markTaskRetry('mr-gen-cid', { reason: 'reply-timeout', errorCode: 'reply-timeout' });
  const mrGenCidT = getTask('mr-gen-cid');
  ok('markTaskRetry-cid-routed-recover-wait', mrGenCidT.status === 'running' && mrGenCidT.phase === 'recover-wait' && mrGenCidT.errorCode === 'reply-timeout' && mrGenCidT.resumePhase === 'generating' && (await claimTask('mr-gen-cid', { ownerPid: process.pid, now: Date.now() + 1000 })) === null, JSON.stringify(mrGenCidT));
  await createTask({ taskId: 'mr-uncertain', agentId: 'agent-mr', kind: 'ask', prompt: 'u', status: 'blocked', phase: 'blocked_runtime', errorCode: 'resume-uncertain', resumePhase: 'sending', resumeUncertain: true, blockedAt: new Date().toISOString() });
  const mrUnc = await markTaskRetry('mr-uncertain', { reason: 'probe-resolved' });
  const mrUncT = getTask('mr-uncertain');
  ok('markTaskRetry-uncertain-requires-confirm', !!mrUnc && mrUnc.needsConfirm === true && mrUncT.status === 'blocked' && mrUncT.phase === 'blocked_runtime' && mrUncT.resumeUncertain === true && Number(mrUncT.resendCount || 0) === 0, JSON.stringify(mrUncT));
  await markTaskRetry('mr-uncertain', { reason: 'user-confirmed', confirmResumeUncertain: true, confirmedBy: 'user' });
  const mrConfT = getTask('mr-uncertain');
  ok('markTaskRetry-uncertain-confirmed-marker', mrConfT.status === 'running' && mrConfT.phase === 'retrying' && Number(mrConfT.resendCount || 0) === 0 && mrConfT.resumeConfirmed === true && mrConfT.resumeConfirmedBy === 'user' && mrConfT.resumeUncertain === false && mrConfT.resumePhase === '', JSON.stringify(mrConfT));
  const mrConfClaimed = await claimTask('mr-uncertain', { ownerPid: process.pid, now: Date.now() + 5000 });
  const mrConfAfter = getTask('mr-uncertain');
  ok('claim-records-confirmed-resend-history', !!mrConfClaimed && mrConfClaimed.phase === 'claimed' && Number(mrConfAfter.resendCount) === 1 && Array.isArray(mrConfAfter.resendHistory) && mrConfAfter.resendHistory.slice(-1)[0].phase === 'confirmed-claim' && mrConfAfter.resendHistory.slice(-1)[0].confirmedBy === 'user' && mrConfAfter.resumeConfirmed === false, JSON.stringify(mrConfAfter));
  await createTask({ taskId: 'mr-loop', agentId: 'agent-mr', kind: 'ask', prompt: 'loop', status: 'running', phase: 'generating', conversationId: 'cid-loop' });
  await markTaskRetry('mr-loop', { reason: 'reply-timeout', errorCode: 'reply-timeout' });
  await updateTask('mr-loop', { status: 'queued', phase: 'queued', reason: 'interrupted' }, { recovery: true });
  const mrClaimed = await claimTask('mr-loop', { ownerPid: process.pid, now: Date.now() + 1000 });
  ok('claim-clears-stale-resumePhase', !!mrClaimed && mrClaimed.status === 'running' && mrClaimed.phase === 'claimed' && mrClaimed.resumePhase === '' && mrClaimed.resumeUncertain === false, JSON.stringify(mrClaimed));
  await createTask({ taskId: 'mr-bypass-run', agentId: 'agent-mr', kind: 'ask', prompt: 'br', status: 'blocked', phase: 'blocked_runtime', errorCode: 'resume-uncertain', resumePhase: 'sending', resumeUncertain: true, blockedAt: new Date().toISOString() });
  await updateTask('mr-bypass-run', { status: 'running', phase: 'retrying', reason: 'bypass-attempt' });
  const byPassRunDenied = await claimTask('mr-bypass-run', { ownerPid: process.pid, now: Date.now() + 1000 });
  const byPassRunConfirmed = await claimTask('mr-bypass-run', { ownerPid: process.pid, now: Date.now() + 2000, confirmResumeUncertain: true, confirmedBy: 'user' });
  const byPassRunT = getTask('mr-bypass-run');
  ok('claim-gates-resume-uncertain-after-running-update', byPassRunDenied === null && !!byPassRunConfirmed && byPassRunConfirmed.status === 'running' && byPassRunConfirmed.phase === 'claimed' && byPassRunConfirmed.resumeUncertain === false && Number(byPassRunT.resendCount) === 1 && byPassRunT.resendHistory.slice(-1)[0].phase === 'confirmed-claim' && byPassRunT.resendHistory.slice(-1)[0].confirmedBy === 'user', JSON.stringify({ byPassRunDenied, byPassRunConfirmed, byPassRunT }));
  await createTask({ taskId: 'mr-bypass-queued', agentId: 'agent-mr', kind: 'ask', prompt: 'bq', status: 'blocked', phase: 'blocked_runtime', errorCode: 'resume-uncertain', resumePhase: 'generating', resumeUncertain: true, blockedAt: new Date().toISOString() });
  await updateTask('mr-bypass-queued', { status: 'queued', phase: 'queued', reason: 'interrupted' }, { recovery: true });
  const byPassQDenied = await claimTask('mr-bypass-queued', { ownerPid: process.pid, now: Date.now() + 1000 });
  const byPassQConfirmed = await claimTask('mr-bypass-queued', { ownerPid: process.pid, now: Date.now() + 2000, confirmResumeUncertain: true, confirmedBy: 'operator' });
  const byPassQT = getTask('mr-bypass-queued');
  ok('claim-gates-resume-uncertain-after-queued-update', byPassQDenied === null && !!byPassQConfirmed && byPassQConfirmed.phase === 'claimed' && byPassQT.resendHistory.slice(-1)[0].phase === 'confirmed-claim' && byPassQT.resendHistory.slice(-1)[0].confirmedBy === 'operator', JSON.stringify({ byPassQDenied, byPassQConfirmed, byPassQT }));

  {
    configureTaskStorage({ file: path.join(TMP, 'orphan-tasks.json'), logFile: path.join(TMP, 'scheduler.log') });
    await createTask({ taskId: 'orph-sending', agentId: 'o1', kind: 'ask', prompt: 's', status: 'running', phase: 'sending', sendSubmitAt: '2026-12-19T00:00:00.000Z' });
    await createTask({ taskId: 'orph-nocid', agentId: 'o2', kind: 'ask', prompt: 'n', status: 'running', phase: 'generating' });
    await createTask({ taskId: 'orph-cid', agentId: 'o3', kind: 'ask', prompt: 'c', status: 'running', phase: 'generating', conversationId: 'cid-orph' });
    await createTask({ taskId: 'orph-ans', agentId: 'o4', kind: 'ask', prompt: 'a', status: 'running', phase: 'answer_stopped', conversationId: 'cid-ans', errorCode: 'answer-stopped-real' });
    await createTask({ taskId: 'orph-prep', agentId: 'o5', kind: 'ask', prompt: 'p', status: 'running', phase: 'preparing' });
    await createTask({ taskId: 'orph-other', agentId: 'o6', kind: 'ask', prompt: 'x', status: 'running', phase: 'generating', conversationId: 'cid-other' });
    await createTask({ taskId: 'orph-local', agentId: 'o7', kind: 'ask', prompt: 'l', status: 'running', phase: 'sending' });
    const f = taskStoragePath();
    const d = JSON.parse(fs.readFileSync(f, 'utf8'));
    const oldBeat = new Date(Date.now() - 300000).toISOString();
    for (const id of ['orph-sending', 'orph-nocid', 'orph-cid', 'orph-ans', 'orph-prep', 'orph-other', 'orph-local']) {
      d.tasks[id].heartbeatAt = oldBeat;
      d.tasks[id].updatedAt = oldBeat;
    }
    d.tasks['orph-sending'].lease = { ownerPid: process.pid, heartbeatAt: oldBeat, expiresAt: oldBeat };
    d.tasks['orph-other'].lease = { ownerPid: process.ppid || 4, heartbeatAt: oldBeat, expiresAt: oldBeat };
    fs.writeFileSync(f, JSON.stringify(d));
    const orphanIds = await scanOrphansPeriodic({ localTasks: ['orph-local'], heartbeatPeriodMs: 30000, now: Date.now() });
    const os1 = getTask('orph-sending'); const os2 = getTask('orph-nocid'); const os3 = getTask('orph-cid'); const os4 = getTask('orph-ans'); const os5 = getTask('orph-prep'); const os6 = getTask('orph-other'); const os7 = getTask('orph-local');
    ok('orphan-sending-blocked-not-retry', os1.status === 'blocked' && os1.phase === 'blocked_runtime' && os1.errorCode === 'resume-uncertain' && os1.resumePhase === 'sending' && os1.resumeUncertain === true && !!os1.blockedAt && (await claimTask('orph-sending', { ownerPid: process.pid, now: Date.now() + 1000 })) === null, JSON.stringify(os1));
    ok('orphan-nocid-blocked-not-retry', os2.status === 'blocked' && os2.phase === 'blocked_runtime' && os2.errorCode === 'resume-uncertain' && os2.resumeUncertain === true, JSON.stringify(os2));
    ok('orphan-cid-recover-wait', os3.status === 'running' && os3.phase === 'recover-wait' && os3.lastRecoveryAction === 'orphan-watchdog-recover-wait', JSON.stringify(os3));
    ok('orphan-answer-stopped-phase-kept', os4.status === 'running' && os4.phase === 'answer_stopped' && os4.lastRecoveryAction === 'orphan-watchdog-answer-stopped-kept', JSON.stringify(os4));
    const claimedOrph = await claimTask('orph-prep', { ownerPid: process.pid, now: Date.now() + 1000 });
    ok('orphan-presend-requeued', os5.phase === 'retrying' && os5.resumePhase === 'preparing' && os5.resumeUncertain === false && !!claimedOrph && claimedOrph.phase === 'claimed' && orphanIds.includes('orph-prep'), JSON.stringify({ os5, claimedOrph: !!claimedOrph }));
    ok('orphan-other-live-owner-and-local-skipped', os6.status === 'running' && os6.phase === 'generating' && os7.status === 'running' && os7.phase === 'sending' && !orphanIds.includes('orph-other') && !orphanIds.includes('orph-local'));
  }

  {
    configureTaskStorage({ file: path.join(TMP, 'attach-tasks.json'), logFile: path.join(TMP, 'scheduler.log') });
    const attachReq = { prompt: 'dedup-running-attach', version: '2.0.0', batch: 'b-attach' };
    const hAttach = await computeRequestHash({ tool: 'glm_ask', agentId: 'agent-attach', kind: 'ask', root: ROOT, version: '2.0.0', batch: 'b-attach', title: '', prompt: attachReq.prompt, instruction: '', files: [], done: false, model: cfgModel, allowExternal: false });
    await createTask({ taskId: 'seed-running', agentId: 'agent-attach', kind: 'ask', version: '2.0.0', batch: 'b-attach', prompt: attachReq.prompt, requestHash: hAttach, status: 'running', phase: 'waiting_answer', result: '' });
    const attachRes = await TIMEOUT(runTool('agent-attach', 'glm_ask', { ...attachReq, async: true }), 30000, 'attach-running');
    ok('runTool-duplicate-running-attaches-pending', attachRes.ok === true && attachRes.pending === true && attachRes.result === null && attachRes.reused === false && attachRes.attached === true && attachRes.taskId === 'seed-running' && Object.keys(readTasks().tasks).length === 1, JSON.stringify(attachRes));
  }

  // ---------- 批次 B 修复回归：collector 停止去抖/重生成上限/轮间释放闸门/退避 ----------
  {
    configureTaskStorage({ file: path.join(TMP, 'b-round-tasks.json'), logFile: path.join(TMP, 'scheduler.log') });
    const gateBase = taskGateStats().active;
    let colWaits = 0; let colRegens = 0; const colSeen = [];
    configureRecoverCollectorTest({
      maxStoppedRegen: 2, sleep: async () => {},
      recoverTaskPage: async () => ({ id: 'tab-col', webSocketDebuggerUrl: 'ws://col-1' }),
      regenerateLastAnswer: async () => { colRegens++; return { ok: true, targetIndex: 2 }; },
      waitForReply: async (ws, baseline, sec, cid) => {
        colSeen.push({ ws, debounce: baseline.stoppedDebounce === true, sec, cid, beforeAnswers: baseline.beforeAnswers });
        colWaits++;
        if (colWaits === 1) { const e = new Error('回复已停止（阶段 stopped）'); e.code = 'answer-stopped-real'; e.phase = 'stopped'; throw e; }
        if (colWaits === 2) { const e = new Error('等待回复超时（阶段 stopped）'); e.code = 'reply-timeout'; e.phase = 'stopped'; e.page = { stopped: true, lastAnswerLen: 5 }; throw e; }
        return { ok: true, text: 'COLLECTED-AFTER-REGEN', elapsedSec: 5, page: { url: 'https://chatglm.cn/chat/general/cid-col-1', modelText: 'GLM-5.4' } };
      },
    });
    const colTask = await createTask({ taskId: 'col-stopped', agentId: 'agent-col', kind: 'ask', prompt: 'q-col', status: 'running', phase: 'recover-wait', conversationId: 'cid-col-1', cid: 'cid-col-1', userMsgBaseline: 1, assistantMsgBaseline: 1, latestBaseline: { userMsgBaseline: 1, assistantMsgBaseline: 1 }, errorCode: 'answer-stopped-real' });
    const colStarted = startRecoverCollector(colTask, { force: true });
    // 0.11.6 补正：稳定等待 collector 真正退出（状态落盘与 collecting/gate 清理存在微任务间隔，并行负载下轮询可能落在中间态）
    const colFinished = await waitUntil(() => { const t = getTask('col-stopped'); return t && (t.status === 'done' || t.status === 'blocked' || t.status === 'suspended') && recoveryCollectingSnapshot().length === 0 && taskGateStats().active === gateBase; }, 6000);
    const colOut = getTask('col-stopped');
    ok('collector-stopped-suspends-no-regen', colStarted && colFinished && colOut.status === 'suspended' && colOut.phase === 'suspended' && colOut.suspendReason === 'user-cancel' && colOut.deliveryState !== 'expired' && Number(colOut.regenCount || 0) === 0 && colRegens === 0 && colSeen.length >= 1 && colSeen.every((s) => s.debounce === true && s.sec <= 120 && s.cid === 'cid-col-1') && colSeen[0].beforeAnswers === 1 && recoveryCollectingSnapshot().length === 0 && taskGateStats().active === gateBase, JSON.stringify({ colOut: { s: colOut.status, ph: colOut.phase, sr: colOut.suspendReason, rc: colOut.regenCount }, colRegens, colWaits, colSeen, gate: taskGateStats(), collecting: recoveryCollectingSnapshot() }));

    let limRegens = 0; let limWaits = 0;
    configureRecoverCollectorTest({
      maxStoppedRegen: 2, sleep: async () => {},
      recoverTaskPage: async () => ({ id: 'tab-lim', webSocketDebuggerUrl: 'ws://col-2' }),
      regenerateLastAnswer: async () => { limRegens++; return { ok: true, targetIndex: 2 }; },
      waitForReply: async () => { limWaits++; const e = new Error('回复已停止（阶段 stopped）'); e.code = 'answer-stopped-real'; e.phase = 'stopped'; throw e; },
    });
    const limTask = await createTask({ taskId: 'col-limit', agentId: 'agent-col2', kind: 'ask', prompt: 'q-lim', status: 'running', phase: 'recover-wait', conversationId: 'cid-col-2', cid: 'cid-col-2', userMsgBaseline: 1, assistantMsgBaseline: 1, latestBaseline: { userMsgBaseline: 1, assistantMsgBaseline: 1 } });
    startRecoverCollector(limTask, { force: true });
    const limFinished = await waitUntil(() => { const t = getTask('col-limit'); return t && (t.status === 'blocked' || t.status === 'suspended') && recoveryCollectingSnapshot().length === 0; }, 6000);
    const limOut = getTask('col-limit');
    const limProbe = await probeBlockedTasksForScheduler(limOut, { force: true });
    ok('collector-stopped-suspends-at-limit', limFinished && limOut.status === 'suspended' && limOut.phase === 'suspended' && limOut.suspendReason === 'user-cancel' && recoveryCollectingSnapshot().length === 0 && limProbe.action === 'none', JSON.stringify({ limOut: { s: limOut.status, ph: limOut.phase, sr: limOut.suspendReason }, limRegens, limWaits, limProbe }));

    configureRecoverCollectorTest(null);
    const backTask = await createTask({ taskId: 'col-backoff', agentId: 'agent-col3', kind: 'ask', prompt: 'q-b', status: 'running', phase: 'recover-wait', conversationId: 'cid-col-3', cid: 'cid-col-3', eligibleAt: new Date(Date.now() + 60000).toISOString() });
    ok('collector-respects-eligibleAt-backoff', startRecoverCollector(backTask) === false && recoveryCollectingSnapshot().length === 0);

    const fallbackCfgDefault = readSchedulerConfig({});
    const fallbackCfgOn = readSchedulerConfig({ pageInterferenceFallbackResend: true });
    const fallbackCfgOff = readSchedulerConfig({ pageInterferenceFallbackResend: false });
    ok('scheduler-config-interference-fallback-optin', fallbackCfgDefault.pageInterferenceFallbackResend === false && fallbackCfgOn.pageInterferenceFallbackResend === true && fallbackCfgOff.pageInterferenceFallbackResend === false, JSON.stringify({ d: fallbackCfgDefault.pageInterferenceFallbackResend, on: fallbackCfgOn.pageInterferenceFallbackResend, off: fallbackCfgOff.pageInterferenceFallbackResend }));

    const cLimit = classifyTaskFailure(Object.assign(new Error('answer-stopped-limit：x'), { code: 'answer-stopped-limit' }), { phase: 'generating', conversationId: 'cid' });
    const cStop = classifyTaskFailure(Object.assign(new Error('回复已停止'), { code: 'answer-stopped-real' }), { phase: 'generating', conversationId: 'cid' });
    const cStoppedTimeout = classifyTaskFailure(Object.assign(new Error('等待回复超时'), { code: 'reply-timeout', phase: 'stopped' }), { phase: 'generating', conversationId: 'cid' });
    ok('classify-failure-stopped-suspend', cLimit.action === 'suspend' && cLimit.errorCode === 'user-stopped' && cLimit.suspendReason === 'user-cancel' && cStop.action === 'suspend' && cStop.errorCode === 'user-stopped' && cStoppedTimeout.recoveryMode === 'collector', JSON.stringify({ cLimit, cStop, cStoppedTimeout }));
    const selfArgs = buildRunArgsFromTask({ taskId: 'sr-1', kind: 'self-review', agentId: 'plugin-self-review-x', instruction: 'ins', files: ['README.md'] });
    const askArgs = buildRunArgsFromTask({ taskId: 'ask-1', kind: 'ask', agentId: 'a', prompt: 'p' });
    ok('buildRunArgs-self-review-carries-taskId', selfArgs.name === 'glm_self_review' && selfArgs.args.taskId === 'sr-1' && selfArgs.args.instruction === 'ins' && askArgs.name === 'glm_ask' && askArgs.args.taskId === undefined && askArgs.args.prompt === 'p', JSON.stringify({ selfArgs, askArgs }));

    // B2 回归：markTaskBlocked 保留 resumePhase；blocked_login/model 恢复以 cid 判定 collector（不重发），无 cid 非发送前→resume-uncertain
    await createTask({ taskId: 'blocked-resume-keep', agentId: 'agent-login0', kind: 'ask', prompt: 'p', status: 'running', phase: 'generating', conversationId: 'cid-rk', cid: 'cid-rk' });
    await markTaskBlocked('blocked-resume-keep', 'blocked_login', { reason: 'login-required', errorCode: 'login-required' });
    const rk1 = getTask('blocked-resume-keep');
    await markTaskBlocked('blocked-resume-keep', 'blocked_model', { reason: 'model-unavailable', errorCode: 'model-unavailable' });
    const rk2 = getTask('blocked-resume-keep');
    ok('markTaskBlocked-preserves-resumePhase', rk1.resumePhase === 'generating' && rk2.resumePhase === 'generating' && rk1.status === 'blocked' && rk2.phase === 'blocked_model', JSON.stringify({ rk1: { status: rk1.status, phase: rk1.phase, rp: rk1.resumePhase }, rk2: { status: rk2.status, phase: rk2.phase, rp: rk2.resumePhase } }));
    let loginCollectorRuns = [];
    configureRecoverCollectorTest({ run: async (task) => { loginCollectorRuns.push(task.taskId); } });
    configureRecoverTest({
      probeBlockedPage: async () => ({ id: 'tab-login', webSocketDebuggerUrl: 'ws://fake-login' }),
      probeBlockedStatus: async () => ({ loginState: 'in', modelButton: 'GLM-5.4 深度' }),
    });
    try {
      await createTask({ taskId: 'blocked-login-cid', agentId: 'agent-login', kind: 'ask', prompt: 'p', status: 'blocked', phase: 'blocked_login', errorCode: 'login-required', conversationId: 'cid-login-1', cid: 'cid-login-1', resumePhase: '', resendCount: 0 });
      const loginProbe = await probeBlockedTasksForScheduler(getTask('blocked-login-cid'), { force: true });
      await waitUntil(() => loginCollectorRuns.includes('blocked-login-cid'), 2000);
      const loginT = getTask('blocked-login-cid');
      ok('probe-blocked-login-cid-collector-no-resend', loginProbe.action === 'requeued' && loginT.status === 'running' && loginT.phase === 'recover-wait' && Number(loginT.resendCount || 0) === 0 && !loginT.resumeUncertain && loginCollectorRuns.includes('blocked-login-cid'), JSON.stringify({ loginProbe, loginT, loginCollectorRuns }));
      // 0.10.1：sending+无 cid/baseline 视为肯定未发送（安全重排）；不确定路径用 sent 阶段（可能已发送但无 cid）验证保持 resume-uncertain。
      await createTask({ taskId: 'blocked-login-nocid', agentId: 'agent-login2', kind: 'ask', prompt: 'p', status: 'blocked', phase: 'blocked_login', errorCode: 'login-required', resumePhase: 'sent', resendCount: 0 });
      const loginProbe2 = await probeBlockedTasksForScheduler(getTask('blocked-login-nocid'), { force: true });
      const loginT2 = getTask('blocked-login-nocid');
      ok('probe-blocked-login-nocid-uncertain-blocked', loginProbe2.action === 'blocked-uncertain' && loginT2.status === 'blocked' && loginT2.phase === 'blocked_runtime' && loginT2.errorCode === 'resume-uncertain' && loginT2.resumeUncertain === true && Number(loginT2.resendCount || 0) === 0 && loginT2.resumePhase === 'sent' && (await claimTask('blocked-login-nocid', { ownerPid: process.pid, now: Date.now() + 1000 })) === null, JSON.stringify({ loginProbe2, loginT2 }));
    } finally {
      configureRecoverTest(null);
      configureRecoverCollectorTest(null);
    }

    const serverSrc = fs.readFileSync(path.join(HERE, 'lib', 'server-tools.mjs'), 'utf8');
    const mcpSrc = fs.readFileSync(path.join(HERE, 'glm-mcp-server.mjs'), 'utf8');
    ok('interference-fallback-optin-static', serverSrc.includes('const fallbackEnabled = c.pageInterferenceFallbackResend === true;') && serverSrc.includes('interferenceResendCount') && serverSrc.includes('interferenceResendHistory') && !/page-interference-fallback[\s\S]{0,600}resendCount:\s*resends\s*\+\s*1/.test(serverSrc));
    ok('startup-recovery-pending-health-static', mcpSrc.includes('startup: { recoveryPending: startupRecoveryPending, lastRecoveryError: startupRecoveryError }') && mcpSrc.includes('startupRecoveryPending = true') && mcpSrc.includes('retryStartupRecovery') && mcpSrc.includes('recover interrupted tasks failed (pending retry)'));
    ok('self-review-catch-classified-static', serverSrc.includes('const info = classifyTaskFailure(e, cur);') && serverSrc.includes('e.taskClassified = true') && serverSrc.includes('if (e && e.taskClassified) return;') && serverSrc.includes("if (kind === 'self-review') args.taskId = String(task.taskId || '');"));
    ok('waitForReply-stopped-debounce-static', fs.readFileSync(path.join(HERE, 'lib', 'glm-page.mjs'), 'utf8').includes("const allowStoppedDebounce = baseline.stoppedDebounce === true;"));
    ok('resume-cid-first-routing-static', serverSrc.includes('login-model-recovered-uncertain') && serverSrc.includes('monitor-timeout-uncertain') && serverSrc.includes('const evM = hasSentEvidence(t)') && serverSrc.includes('hasSentEvidence') && serverSrc.includes('legacy-unsent-inferred') && serverSrc.includes('const dU = await writeTaskDiagnostic') && mcpSrc.includes('startupRecoveryPending'));
  }

  // ---------- 批次 B3 修复回归：resume-uncertain 标志统一 / blocked+cid 禁止重发 / 心跳仅运行态 ----------
  {
    configureTaskStorage({ file: path.join(TMP, 'b3-tasks.json'), logFile: path.join(TMP, 'scheduler.log') });
    configureRecoverCollectorTest(null);
    await createTask({ taskId: 'ro-q-sent', agentId: 'agent-ro1', kind: 'ask', prompt: 'q', status: 'queued', phase: 'received', resumePhase: 'sent' });
    await createTask({ taskId: 'ro-r-sending', agentId: 'agent-ro2', kind: 'ask', prompt: 'q', status: 'running', phase: 'sending' });
    await mutateTasks((d) => {
      const old = new Date(Date.now() - 300000).toISOString();
      d.tasks['ro-r-sending'].heartbeatAt = old; d.tasks['ro-r-sending'].updatedAt = old; d.tasks['ro-r-sending'].createdAt = old;
    });
    configureLaunchTest(() => true);
    const roRes = await resumeOrphanedTasks({ boot: true });
    configureLaunchTest(null);
    const rq = getTask('ro-q-sent'); const rs = getTask('ro-r-sending');
    const rqClaim = await claimTask('ro-q-sent', { ownerPid: process.pid, now: Date.now() + 1000 });
    const rsClaim = await claimTask('ro-r-sending', { ownerPid: process.pid, now: Date.now() + 1000 });
    const rqRetry = await markTaskRetry('ro-q-sent', { reason: 'probe' });
    const rsRetry = await markTaskRetry('ro-r-sending', { reason: 'probe' });
    // 0.10.2：queued+resumePhase=sent 无可信发送证据仍保守 resume-uncertain；running+sending 无提交标记 = 上传/发送前窗口，安全重排（不再 blocked）。
    ok('orphan-resume-uncertain-atomic-flag-gates', roRes.abandoned.includes('ro-q-sent') && !roRes.abandoned.includes('ro-r-sending') && roRes.resumed.includes('ro-r-sending') && rq.status === 'blocked' && rq.phase === 'blocked_runtime' && rq.errorCode === 'resume-uncertain' && rq.resumeUncertain === true && rq.resumePhase === 'sent' && rs.status === 'queued' && rs.phase === 'queued' && rs.resumeUncertain === false && !rs.errorCode && rqClaim === null && !!rsClaim && !!rqRetry && rqRetry.needsConfirm === true && getTask('ro-q-sent').status === 'blocked' && /glm_cancel/.test(String(rq.nextAction || '')) && !!rsRetry && rsRetry.status === 'running' && rsRetry.phase === 'retrying' && rsRetry.resumeUncertain === false, JSON.stringify({ roRes, rq: { status: rq.status, phase: rq.phase, errorCode: rq.errorCode, ru: rq.resumeUncertain, rp: rq.resumePhase, rqRetry }, rs: { status: rs.status, phase: rs.phase, errorCode: rs.errorCode, ru: rs.resumeUncertain, rsRetry }, rqClaim: !!rqClaim, rsClaim: !!rsClaim }));

    await createTask({ taskId: 'mr-blocked-cid', agentId: 'agent-mr2', kind: 'ask', prompt: 'p', status: 'blocked', phase: 'blocked_login', errorCode: 'login-required', conversationId: 'cid-mbc', cid: 'cid-mbc', resumePhase: 'sent' });
    const mrBlockedCid = await markTaskRetry('mr-blocked-cid', { reason: 'run-limit', errorCode: 'run-limit' });
    const mbcT = getTask('mr-blocked-cid');
    ok('markTaskRetry-blocked-cid-routed-recover-wait', !!mrBlockedCid && mrBlockedCid.recoveryRouted === 'recover-wait' && mbcT.status === 'running' && mbcT.phase === 'recover-wait' && mbcT.errorCode === 'run-limit' && mbcT.resumePhase === 'sent' && mbcT.resumeUncertain === false && Number(mbcT.resendCount || 0) === 0 && (await claimTask('mr-blocked-cid', { ownerPid: process.pid, now: Date.now() + 1000 })) === null, JSON.stringify({ mrBlockedCid, mbcT }));

    let hbHits = 0;
    await createTask({ taskId: 'hb-race', agentId: 'agent-hb', kind: 'ask', prompt: 'p', status: 'running', phase: 'generating', conversationId: 'cid-hb', cid: 'cid-hb', resumePhase: 'generating' });
    await mutateTasks((d) => { d.tasks['hb-race'].startedAt = new Date(Date.now() - 9999999).toISOString(); d.tasks['hb-race'].heartbeatAt = new Date().toISOString(); });
    configureHeartbeatTest({ afterRead: async (id) => { hbHits++; await markTaskBlocked(id, 'blocked_login', { reason: 'login-required', errorCode: 'login-required' }); } });
    const stopHb = startTaskHeartbeat('hb-race', 1000);
    await waitUntil(() => hbHits >= 1, 4000);
    await new Promise((r) => setTimeout(r, 1200));
    const hbAfter = getTask('hb-race');
    stopHb();
    configureHeartbeatTest(null);
    ok('heartbeat-stops-when-blocked-race', hbHits >= 1 && hbAfter.status === 'blocked' && hbAfter.phase === 'blocked_login' && hbAfter.resumePhase === 'generating' && Number(hbAfter.retryAttempts || 0) === 0 && hbAfter.errorCode === 'login-required', JSON.stringify({ hbHits, hbAfter }));
  }

  // 额外：无效 update 的日志写入 invalid-state-phase
  const logText = (() => { try { return fs.readFileSync(path.join(TMP, 'scheduler.log'), 'utf8'); } catch { return ''; } })();
  ok('audit-log-events-present', logText.includes('create') || logText.includes('invalid-state-phase'));
} finally {
  stopSchedulerLoop();
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ }
}
console.log(JSON.stringify({ pass, fail }));
process.exit(fail ? 1 : 0);
