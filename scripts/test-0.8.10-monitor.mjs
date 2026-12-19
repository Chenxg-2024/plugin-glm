// 0.8.10 交付监控离线测试（任务层）。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { configureTaskStorage, createTask, updateTask, finalizeTask, getTask, markDelivered, mutateTasks } from './lib/task-store.mjs';
import { reconcileTaskDelivery } from './lib/server-tools.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TMP = fs.mkdtempSync(path.join(ROOT, 'output', 'tmp', 'test-monitor-'));
configureTaskStorage({ file: path.join(TMP, 'tasks.json'), logFile: path.join(TMP, 'scheduler.log') });
let pass = 0;
let fail = 0;
const ok = (name, cond, extra = '') => { if (cond) { pass++; console.log('PASS', name); } else { fail++; console.log('FAIL', name, extra); } };

// queue-timeout：队首、eligibleAt 过期
await createTask({ taskId: 'q1', agentId: 'm1', status: 'queued' });
await updateTask('q1', { eligibleAt: new Date(Date.now() - 10 * 60000).toISOString() });
let stats = await reconcileTaskDelivery();
ok('queue-head-timeout', getTask('q1').status === 'queued' && getTask('q1').errorCode !== 'queue-timeout' && getTask('q1').deliveryState !== 'expired' && getTask('q1').reason === 'queue-timeout', JSON.stringify(getTask('q1')));

// 非队首不 timeout
await createTask({ taskId: 'q2', agentId: 'm2', status: 'queued' });
await createTask({ taskId: 'q3', agentId: 'm2', status: 'queued' });
await updateTask('q3', { eligibleAt: new Date(Date.now() - 10 * 60000).toISOString() });
await reconcileTaskDelivery();
ok('queue-non-head-safe', getTask('q3').status === 'queued');

// running 页丢失：连续 tick >2 → page-lost
await createTask({ taskId: 'r1', agentId: 'm3', status: 'queued' });
await updateTask('r1', { status: 'running', targetId: 'missing-target', cid: '' });
await mutateTasks((d) => { d.tasks.r1.heartbeatAt = new Date(Date.now() - 120000).toISOString(); });
for (let i = 0; i < 4; i++) await reconcileTaskDelivery();
ok('running-page-lost', getTask('r1').status === 'running' && getTask('r1').phase === 'retrying' && getTask('r1').errorCode === 'page-recovery-required' && getTask('r1').reason === 'page-lost' && getTask('r1').deliveryState !== 'expired', JSON.stringify({ s: getTask('r1').status, p: getTask('r1').phase, ec: getTask('r1').errorCode }));

// done → available → delivered
await createTask({ taskId: 'd1', agentId: 'm4', status: 'queued' });
await updateTask('d1', { status: 'running' });
await finalizeTask('d1', 'done', 'answer', '');
await reconcileTaskDelivery();
ok('done-available', getTask('d1').deliveryState === 'available');
await markDelivered('d1', 'test');
ok('delivered', getTask('d1').deliveryState === 'delivered');

// available 过期
await createTask({ taskId: 'e1', agentId: 'm5', status: 'queued' });
await updateTask('e1', { status: 'running' });
await finalizeTask('e1', 'failed', '', 'x');
await updateTask('e1', { availableAt: new Date(Date.now() - 3 * 86400000).toISOString() });
await reconcileTaskDelivery();
ok('available-expired', getTask('e1').deliveryState === 'expired');

console.log(JSON.stringify({ pass, fail }));
try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ }
process.exitCode = fail ? 1 : 0;
