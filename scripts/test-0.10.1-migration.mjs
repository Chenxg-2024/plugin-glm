// 0.10.1 旧 blocked 数据迁移：旧码映射 / 同键“肯定未发送”合并（含非隔离）/ 一次性 legacyMergeDone / merged 任务 wait+status 跟随。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { configureTaskStorage, createTask, getTask, readTasks, runLegacyBlockedMigration } from './lib/task-store.mjs';
import { configureDiagnosticsStorage } from './lib/task-diagnostics.mjs';
import { callTool } from './lib/server-tools.mjs';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-0101-mig-'));
let pass = 0, fail = 0;
const ok = (name, cond, extra = '') => { if (cond) { pass++; console.log('PASS ' + name); } else { fail++; console.log('FAIL ' + name + (extra ? ' :: ' + String(extra).slice(0, 900) : '')); } };
configureTaskStorage({ file: path.join(TMP, 'tasks.json'), logFile: path.join(TMP, 'scheduler.log') });
configureDiagnosticsStorage({ dir: path.join(TMP, 'diagnostics'), lockFile: path.join(TMP, 'diagnostics.lock'), logFile: path.join(TMP, 'scheduler.log') });

try {
  // R7 两条同键 blocked_login（无 cid/无 baseline/resumePhase 空）：保留最早，其余合并
  await createTask({ taskId: 'r7-keep', agentId: 'plugin-self-review-47ff-b92-28bd', kind: 'self-review', prompt: 'p', status: 'blocked', phase: 'blocked_login', errorCode: 'login-required', requestHash: 'H1', createdAt: '2026-12-19T01:00:00.000Z' });
  await createTask({ taskId: 'r7-merge', agentId: 'plugin-self-review-47ff-b92-28bd', kind: 'self-review', prompt: 'p', status: 'blocked', phase: 'blocked_login', errorCode: 'login-required', requestHash: 'H1', createdAt: '2026-12-19T02:00:00.000Z' });
  // 非隔离、肯定未发送的重复 blocked_runtime + 旧码 page-budget-full → page-budget
  await createTask({ taskId: 'noniso-keep', agentId: 'agent-a', kind: 'ask', prompt: 'q', status: 'blocked', phase: 'blocked_runtime', errorCode: 'page-budget-full', requestHash: 'H2', resumePhase: 'received', createdAt: '2026-12-19T01:00:00.000Z' });
  await createTask({ taskId: 'noniso-merge', agentId: 'agent-b', kind: 'ask', prompt: 'q', status: 'blocked', phase: 'blocked_runtime', errorCode: 'page-budget-full', requestHash: 'H2', resumePhase: 'uploading', createdAt: '2026-12-19T03:00:00.000Z' });
  // 不确定（resumePhase=sent 无 cid）：不合并
  await createTask({ taskId: 'unc-1', agentId: 'agent-c', kind: 'ask', prompt: 'u', status: 'blocked', phase: 'blocked_login', errorCode: 'login-required', requestHash: 'H3', resumePhase: 'sent', createdAt: '2026-12-19T01:00:00.000Z' });
  await createTask({ taskId: 'unc-2', agentId: 'agent-d', kind: 'ask', prompt: 'u', status: 'blocked', phase: 'blocked_login', errorCode: 'login-required', requestHash: 'H3', resumePhase: 'sent', createdAt: '2026-12-19T02:00:00.000Z' });
  // 其余旧码映射
  await createTask({ taskId: 'old-port', agentId: 'agent-e', kind: 'ask', prompt: 'e', status: 'blocked', phase: 'blocked_runtime', errorCode: 'port-foreign', requestHash: 'H4' });
  await createTask({ taskId: 'old-drift', agentId: 'agent-f', kind: 'ask', prompt: 'f', status: 'blocked', phase: 'blocked_runtime', errorCode: 'conversation-drift-during-wait', requestHash: 'H5' });
  await createTask({ taskId: 'old-upload', agentId: 'agent-g', kind: 'ask', prompt: 'g', status: 'blocked', phase: 'blocked_runtime', errorCode: 'upload-card-missing', requestHash: 'H6' });
  // 0.10.2 P2-10：历史 resume-uncertain 死锁（无 cid、无正向提交标记、未到已发送阶段）一次性修复为重排
  await createTask({ taskId: 'ru-heal', agentId: 'agent-h', kind: 'ask', prompt: 'h', status: 'blocked', phase: 'blocked_runtime', errorCode: 'resume-uncertain', resumePhase: 'sending', resumeUncertain: true, createdAt: '2026-12-19T01:00:00.000Z' });
  await createTask({ taskId: 'ru-keep-send', agentId: 'agent-h2', kind: 'ask', prompt: 'h', status: 'blocked', phase: 'blocked_runtime', errorCode: 'resume-uncertain', resumePhase: 'sending', sendSubmitAt: '2026-12-19T01:00:00.000Z', createdAt: '2026-12-19T01:00:00.000Z' });
  await createTask({ taskId: 'ru-keep-cid', agentId: 'agent-h3', kind: 'ask', prompt: 'h', status: 'blocked', phase: 'blocked_runtime', errorCode: 'resume-uncertain', conversationId: '6b24zzzzzzzzzzzzzzzzzzzz', createdAt: '2026-12-19T01:00:00.000Z' });
  await createTask({ taskId: 'ru-keep-sent', agentId: 'agent-h4', kind: 'ask', prompt: 'h', status: 'blocked', phase: 'blocked_runtime', errorCode: 'resume-uncertain', resumePhase: 'sent', createdAt: '2026-12-19T01:00:00.000Z' });

  const r1 = await runLegacyBlockedMigration();
  const d1 = readTasks();
  ok('legacy-migration-run-once-flag', r1.ran === true && r1.merged === 2 && d1.legacyMergeDone === true, JSON.stringify(r1));
  const keep = getTask('r7-keep');
  const merged = getTask('r7-merge');
  ok('merge-same-hash-unsent-keeps-earliest', keep.status === 'blocked' && merged.status === 'canceled' && merged.phase === 'canceled' && merged.mergedInto === 'r7-keep' && merged.errorCode === 'duplicate-merged' && merged.deliveryState === 'expired', JSON.stringify({ keep: keep.status, merged: { s: merged.status, m: merged.mergedInto, e: merged.errorCode } }));
  const nk = getTask('noniso-keep'); const nm = getTask('noniso-merge');
  ok('merge-nonisolated-unsent-and-legacy-code', nk.status === 'blocked' && nk.errorCode === 'page-budget' && nm.status === 'canceled' && nm.mergedInto === 'noniso-keep', JSON.stringify({ nk: { s: nk.status, e: nk.errorCode }, nm: { s: nm.status, m: nm.mergedInto } }));
  ok('uncertain-not-merged', getTask('unc-1').status === 'blocked' && getTask('unc-2').status === 'blocked' && !getTask('unc-2').mergedInto);
  ok('legacy-code-mapping', getTask('old-port').errorCode === 'chrome-port-foreign' && getTask('old-drift').errorCode === 'conversation-drift' && getTask('old-upload').errorCode === 'upload-failed', JSON.stringify({ p: getTask('old-port').errorCode, d: getTask('old-drift').errorCode, u: getTask('old-upload').errorCode }));

  // 第二次迁移不重跑（legacyMergeDone）
  const ruH = getTask('ru-heal');
  ok('legacy-resume-uncertain-healed-requeue', ruH.status === 'queued' && ruH.phase === 'queued' && ruH.errorCode === '' && ruH.resumeUncertain === false && r1.healed === 1, JSON.stringify({ status: ruH.status, phase: ruH.phase, code: ruH.errorCode, healed: r1.healed }));
  ok('legacy-resume-uncertain-with-send-evidence-kept', getTask('ru-keep-send').status === 'blocked' && getTask('ru-keep-send').errorCode === 'resume-uncertain' && getTask('ru-keep-cid').status === 'blocked' && getTask('ru-keep-sent').status === 'blocked', JSON.stringify({ send: getTask('ru-keep-send').status, cid: getTask('ru-keep-cid').status, sent: getTask('ru-keep-sent').status }));

  // 第二次迁移不再跑（legacyMergeDone + legacyResumeUncertainFixDone）
  const r2 = await runLegacyBlockedMigration();
  ok('legacy-migration-idempotent', r2.ran === false && r2.merged === 0 && r2.healed === 0, JSON.stringify(r2));

  // 被合并任务的 glm_status / glm_wait 跟随保留任务
  const st = await callTool('glm_status', { agentId: 'x', taskId: 'r7-merge' });
  ok('merged-status-follows-kept', st.ok === true && st.taskId === 'r7-keep' && st.followedMerged === true && st.requestedTaskId === 'r7-merge' && st.status === 'blocked', JSON.stringify({ ok: st.ok, taskId: st.taskId, followed: st.followedMerged, status: st.status }));
  const wt = await callTool('glm_wait', { agentId: 'x', taskId: 'r7-merge', timeoutSec: 0 });
  ok('merged-wait-follows-kept', wt.ok === true && wt.taskId === 'r7-keep' && wt.followedMerged === true && wt.requestedTaskId === 'r7-merge' && wt.status === 'blocked', JSON.stringify({ ok: wt.ok, taskId: wt.taskId, followed: wt.followedMerged, status: wt.status }));
} finally {
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ }
}
console.log(JSON.stringify({ pass, fail }));
process.exitCode = fail ? 1 : 0;
