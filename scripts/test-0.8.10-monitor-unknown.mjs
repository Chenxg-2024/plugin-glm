// 0.8.10 monitor-timeout 出口测试：页面状态持续 unknown（不依赖真实 Chrome/CDP）。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { configureTaskStorage, createTask, updateTask, mutateTasks, getTask } from './lib/task-store.mjs';
import { reconcileTaskDelivery, configurePageStateTest, configureRecoverTest, configureRecoverCollectorTest } from './lib/server-tools.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TMP = fs.mkdtempSync(path.join(ROOT, 'output', 'tmp', 'test-unknown-'));
const CID = 'test-unknown-cid';
configureTaskStorage({ file: path.join(TMP, 'tasks.json'), logFile: path.join(TMP, 'scheduler.log') });
configureRecoverTest({
  findExisting: async () => ({ id: 'fake-page', webSocketDebuggerUrl: 'ws://fake-page', url: 'https://chatglm.cn/main/alltoolsdetail?cid=' + CID }),
});
configurePageStateTest(() => ({ ok: false, error: 'simulated-unknown' }));
// 仅隔离后台 collector 定时器（断言不变：任务状态由 reconcileTaskDelivery 本身体现，无需真实等待 120s 超时链）。
configureRecoverCollectorTest({ run: async () => {} });
try {
  await createTask({ taskId: 'u1', agentId: 'unknown-test', status: 'queued' });
  await updateTask('u1', { status: 'running', targetId: 'fake-page', conversationId: CID, phase: 'generating' });
  await mutateTasks((d) => {
    d.tasks.u1.heartbeatAt = new Date(Date.now() - 120000).toISOString();
    d.tasks.u1.monitor = { ...(d.tasks.u1.monitor || {}), unknownSince: new Date(Date.now() - 700000).toISOString() };
  });
  await reconcileTaskDelivery();
  const t = getTask('u1');
  const ok = t.status === 'running' && ['recover-wait', 'retrying', 'recovering_page'].includes(t.phase) && t.errorCode === 'page-recovery-required' && t.status !== 'failed' && t.status !== 'timeout';
  console.log(JSON.stringify({ ok, task: { status: t.status, errorCode: t.errorCode, phase: t.phase } }));
  process.exitCode = ok ? 0 : 1;
} finally {
  configurePageStateTest(null);
  configureRecoverTest(null);
  configureRecoverCollectorTest(null);
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ }
}
