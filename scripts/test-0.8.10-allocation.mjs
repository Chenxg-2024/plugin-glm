// 0.8.10 会话分配/交付闭环离线测试。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  configureTestStorage, seedTestAgent, beginAgentSessionAllocation,
  commitAgentSessionAllocation, abortAgentSessionAllocation, markBindingRestoreFailed,
  listAgentRecords,
} from './lib/agent-sessions.mjs';
import {
  configureTaskStorage, createTask, updateTask, finalizeTask, markDelivered,
  migrateLegacyDeliveryFields, getTask,
} from './lib/task-store.mjs';
import { hasActiveTasks } from './lib/server-tools.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TMP = fs.mkdtempSync(path.join(ROOT, 'output', 'tmp', 'test-0810-'));
configureTestStorage({ file: path.join(TMP, 'agents.json'), noLock: true });
configureTaskStorage({ file: path.join(TMP, 'tasks.json'), logFile: path.join(TMP, 'scheduler.log') });
let pass = 0;
let fail = 0;
const ok = (name, cond, extra = '') => { if (cond) { pass++; console.log('PASS', name); } else { fail++; console.log('FAIL', name, extra); } };

seedTestAgent('reg-alloc', { version: '3.8.0', batch: 'old', conversationId: 'cid-old', code: 'T-0101' });
const txn = beginAgentSessionAllocation('reg-alloc', { reason: 'version-changed', version: '3.10.0', batch: 'new' });
ok('begin-pending', txn && txn.txnId && txn.oldCid === 'cid-old' && txn.newCode);
ok('begin-keeps-old', listAgentRecords()['reg-alloc'].conversationId === 'cid-old' && listAgentRecords()['reg-alloc'].pendingAllocation.txnId === txn.txnId);
const page = { id: 'target-new', ws: 'ws://127.0.0.1:9024/devtools/page/x', url: 'https://chatglm.cn/chat/general/6b1eAAAA1111', windowId: 1 };
const committed = commitAgentSessionAllocation('reg-alloc', txn.txnId, page);
const rec = listAgentRecords()['reg-alloc'];
ok('commit-new', committed && rec.version === '3.10.0' && rec.conversationId === '6b1eAAAA1111' && rec.targetId === 'target-new' && !rec.pendingAllocation);
const oldBinding = (rec.bindings || []).find((b) => b.cid === 'cid-old');
ok('archive-snapshot', oldBinding && oldBinding.status === 'archived' && oldBinding.code === 'T-0101' && oldBinding.version === '3.8.0');

// abort 保持旧记录
seedTestAgent('reg-abort', { version: '3.8.0', conversationId: 'cid-abort' });
const t2 = beginAgentSessionAllocation('reg-abort', { reason: 'version-changed', version: '3.10.0' });
abortAgentSessionAllocation('reg-abort', t2.txnId);
const a2 = listAgentRecords()['reg-abort'];
ok('abort-restores', a2.version === '3.8.0' && a2.conversationId === 'cid-abort' && !a2.pendingAllocation);

// 恢复失败标记
seedTestAgent('reg-restore', { version: '3.8.0', conversationId: 'cid-r', bindings: [{ seq: 1, cid: 'cid-r', code: 'T-0102', version: '3.8.0', status: 'archived' }] });
markBindingRestoreFailed('reg-restore', 'cid-r');
ok('restore-failed-mark', listAgentRecords()['reg-restore'].bindings[0].restoreFailed === true);

// external 所有权转换
seedTestAgent('reg-ext', { version: '0.8.10', conversationId: 'cid-ext', createdBy: 'external', bindings: [{ seq: 1, cid: 'cid-ext', code: 'M-9001', version: '0.8.10', status: 'active', createdBy: 'external' }] });
const te = beginAgentSessionAllocation('reg-ext', { reason: 'external-session', version: '0.8.10', batch: 'x' });
const re = commitAgentSessionAllocation('reg-ext', te.txnId, { id: 't-ext', ws: 'ws://x', url: 'https://chatglm.cn/chat/general/6b1eEXT00001', windowId: 1 });
ok('external-new-owner', re.createdBy === 'mcp' && re.conversationId === '6b1eEXT00001');
ok('external-old-binding', (re.bindings || []).find((b) => b.cid === 'cid-ext').createdBy === 'external');

// Done 快照
seedTestAgent('reg-done', { version: '0.8.10', conversationId: 'cid-done', done: true, doneAt: '2026-12-13T00:00:00Z', doneTargetId: 't-done-old', code: 'T-0401', bindings: [{ seq: 1, cid: 'cid-done', code: 'T-0401', version: '0.8.10', status: 'done' }] });
const tdone = beginAgentSessionAllocation('reg-done', { reason: 'done-session', version: '0.8.10', batch: 'x' });
const rdone = commitAgentSessionAllocation('reg-done', tdone.txnId, { id: 't-done-new', ws: 'ws://x', url: 'https://chatglm.cn/chat/general/6b1eDONE0001', windowId: 1 });
const doneB = (rdone.bindings || []).find((b) => b.cid === 'cid-done');
ok('done-old-snapshot', doneB && doneB.done === true && doneB.doneAt === '2026-12-13T00:00:00Z' && doneB.doneTargetId === 't-done-old');
ok('done-new-clear', rdone.done === false && rdone.conversationId === '6b1eDONE0001');

// version-restored
seedTestAgent('reg-back', { version: '3.10.0', conversationId: 'cid-b', bindings: [{ seq: 1, cid: 'cid-a', code: 'T-0501', version: '3.8.0', status: 'archived' }] });
const tb = beginAgentSessionAllocation('reg-back', { reason: 'version-restored', version: '3.8.0', batch: 'old', restoreCid: 'cid-a', restoreCode: 'T-0501' });
const rb = commitAgentSessionAllocation('reg-back', tb.txnId, { id: 't-a', ws: 'ws://x', url: 'https://chatglm.cn/chat/general/cid-a', windowId: 1 });
ok('version-restored', rb.conversationId === 'cid-a' && rb.code === 'T-0501' && (rb.bindings || []).find((b) => b.cid === 'cid-a').status === 'active');

// reserve / pending 互斥
const nowIso = new Date().toISOString();
seedTestAgent('reg-reserve', { version: '0.8.10', reservedAt: nowIso, reservedCid: 'r1' });
const tr = beginAgentSessionAllocation('reg-reserve', { reason: 'no-session', version: '0.8.10' });
ok('begin-wait-reserve', tr.wait === true && tr.kind === 'reserve');
seedTestAgent('reg-pending', { version: '0.8.10' });
const tp1 = beginAgentSessionAllocation('reg-pending', { reason: 'no-session', version: '0.8.10' });
const tp2 = beginAgentSessionAllocation('reg-pending', { reason: 'no-session', version: '0.8.10' });
ok('begin-wait-pending', tp2.wait === true && tp2.kind === 'pending');
abortAgentSessionAllocation('reg-pending', tp1.txnId);

// 空白页 target 复用记录
seedTestAgent('reg-blank', { version: '0.8.10', conversationId: '', targetId: 't-blank', bindings: [] });
ok('blank-target-record', listAgentRecords()['reg-blank'].targetId === 't-blank' && listAgentRecords()['reg-blank'].conversationId === '');


// 任务终态/交付
await createTask({ taskId: 't-run', agentId: 'a', status: 'queued' });
await updateTask('t-run', { status: 'running' });
await finalizeTask('t-run', 'done', 'answer', '');
const td = getTask('t-run');
ok('finalize-done', td.status === 'done' && td.phase === 'completed' && td.deliveryState === 'available' && td.result === 'answer');
await markDelivered('t-run', 'test');
ok('mark-delivered', getTask('t-run').deliveryState === 'delivered' && !!getTask('t-run').deliveredAt);

await createTask({ taskId: 't-cancel', agentId: 'a', status: 'queued' });
await updateTask('t-cancel', { status: 'running' });
await finalizeTask('t-cancel', 'canceled', '', 'user-cancel');
ok('cancel-expired', getTask('t-cancel').deliveryState === 'expired' && getTask('t-cancel').phase === 'canceled' && getTask('t-cancel').status === 'canceled');

// 存量迁移
await createTask({ taskId: 't-legacy', agentId: 'a', status: 'done', result: 'legacy' });
await updateTask('t-legacy', { deliveryState: '', availableAt: '', eligibleAt: '' });
await migrateLegacyDeliveryFields();
ok('legacy-migrate', getTask('t-legacy').deliveryState === 'available' && !!getTask('t-legacy').availableAt);

// 活动任务闸门
await createTask({ taskId: 't-active', agentId: 'b', status: 'queued' });
ok('has-active-queued', hasActiveTasks() === true);
await finalizeTask('t-active', 'timeout', '', 'test');
ok('has-active-cleared', hasActiveTasks() === false);

console.log(JSON.stringify({ pass, fail }));
try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ }
process.exitCode = fail ? 1 : 0;
