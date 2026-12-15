// 0.8.10 守卫/心跳基线离线测试：writeBackAnchors 6 条 + heartbeat/sending 不被接管。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { configureTestStorage, seedTestAgent, beginAgentSessionAllocation, listAgentRecords } from './lib/agent-sessions.mjs';
import { configureTaskStorage, createTask, updateTask, finalizeTask, getTask, mutateTasks } from './lib/task-store.mjs';
import { writeBackAnchors, reconcileTaskDelivery } from './lib/server-tools.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TMP = fs.mkdtempSync(path.join(ROOT, 'output', 'tmp', 'test-guard-'));
configureTestStorage({ file: path.join(TMP, 'agents.json'), noLock: true });
configureTaskStorage({ file: path.join(TMP, 'tasks.json'), logFile: path.join(TMP, 'scheduler.log') });
let pass = 0;
let fail = 0;
const ok = (name, cond, extra = '') => { if (cond) { pass++; console.log('PASS', name); } else { fail++; console.log('FAIL', name, extra); } };
const page = { id: 'page-new', webSocketDebuggerUrl: 'ws://127.0.0.1:9024/devtools/page/new' };

// 1) 分配事务进行中 → 监控让位
seedTestAgent('reg-g-alloc', { version: '0.8.10', conversationId: '', targetId: 'old-target' });
beginAgentSessionAllocation('reg-g-alloc', { reason: 'no-session', version: '0.8.10' });
await createTask({ taskId: 't1', agentId: 'reg-g-alloc', status: 'queued', targetId: 'old-target' });
await updateTask('t1', { status: 'running' });
const r1 = await writeBackAnchors(getTask('t1'), page);
ok('guard-allocation-wait', r1 === false && listAgentRecords()['reg-g-alloc'].targetId === 'old-target', JSON.stringify({ r1, rec: listAgentRecords()['reg-g-alloc'] }));

// 2) rec 已切换版本 → 只写 task 锚点，不写 rec
seedTestAgent('reg-g-switch', { version: '3.10.0', conversationId: 'cid-B', targetId: 'target-B' });
await createTask({ taskId: 't2', agentId: 'reg-g-switch', status: 'queued', conversationId: 'cid-A', targetId: 'missing-A' });
await updateTask('t2', { status: 'running' });
const r2 = await writeBackAnchors(getTask('t2'), page);
ok('guard-version-switch', r2 === true && getTask('t2').targetId === 'page-new' && listAgentRecords()['reg-g-switch'].targetId === 'target-B');

// 3) 任务终态 → 不写
seedTestAgent('reg-g-done', { version: '0.8.10', conversationId: 'cid-D', targetId: 'target-D' });
await createTask({ taskId: 't3', agentId: 'reg-g-done', status: 'queued' });
await updateTask('t3', { status: 'running' });
await finalizeTask('t3', 'done', 'x', '');
const r3 = await writeBackAnchors(getTask('t3'), page);
ok('guard-terminal', r3 === false && listAgentRecords()['reg-g-done'].targetId === 'target-D');

// 4) 新建会话期间 rec.cid=''、任务 cid=A → 不写 rec 旧锚点
seedTestAgent('reg-g-new', { version: '0.8.10', conversationId: '', targetId: 'blank-target' });
await createTask({ taskId: 't4', agentId: 'reg-g-new', status: 'queued', conversationId: 'cid-A', targetId: 'missing-A' });
await updateTask('t4', { status: 'running' });
const r4 = await writeBackAnchors(getTask('t4'), page);
ok('guard-newchat', r4 === true && getTask('t4').targetId === 'page-new' && listAgentRecords()['reg-g-new'].targetId === 'blank-target', JSON.stringify({ r4, task: getTask('t4').targetId, rec: listAgentRecords()['reg-g-new'] }));

// 5) heartbeat 新鲜 → monitor 不接管（sending 也不误完成）
await createTask({ taskId: 't5', agentId: 'reg-g-hb', status: 'queued', targetId: 'missing', phase: 'sending' });
await updateTask('t5', { status: 'running', phase: 'sending' });
await mutateTasks((d) => { d.tasks.t5.heartbeatAt = new Date().toISOString(); });
await reconcileTaskDelivery();
ok('guard-sending-heartbeat', getTask('t5').status === 'running' && getTask('t5').phase === 'sending');

// 6) 派发即有心跳：新 running 任务不会被 monitor 立即接管
await createTask({ taskId: 't6', agentId: 'reg-g-hb2', status: 'queued', targetId: 'missing' });
await updateTask('t6', { status: 'running' });
const before = getTask('t6').heartbeatAt;
await reconcileTaskDelivery();
ok('guard-dispatch-heartbeat', getTask('t6').status === 'running' && getTask('t6').heartbeatAt === before);

console.log(JSON.stringify({ pass, fail }));
try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ }
process.exitCode = fail ? 1 : 0;

