// 0.8.10 monitor-timeout 出口测试：页面状态持续 unknown。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { configureTaskStorage, createTask, updateTask, mutateTasks, getTask } from './lib/task-store.mjs';
import { reconcileTaskDelivery, configurePageStateTest } from './lib/server-tools.mjs';
import { listTargets } from './lib/cdp.mjs';
import { ensureChromeReady } from './lib/heal.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TMP = fs.mkdtempSync(path.join(ROOT, 'output', 'tmp', 'test-unknown-'));
configureTaskStorage({ file: path.join(TMP, 'tasks.json'), logFile: path.join(TMP, 'scheduler.log') });
await ensureChromeReady();
const page = (await listTargets()).find((t) => t.type === 'page');
if (!page) { console.log('SKIP no-page'); process.exitCode = 0; }
else {
  await createTask({ taskId: 'u1', agentId: 'unknown-test', status: 'queued' });
  await updateTask('u1', { status: 'running', targetId: page.id, phase: 'generating' });
  await mutateTasks((d) => {
    d.tasks.u1.heartbeatAt = new Date(Date.now() - 120000).toISOString();
    d.tasks.u1.monitor = { ...(d.tasks.u1.monitor || {}), unknownSince: new Date(Date.now() - 700000).toISOString() };
  });
  configurePageStateTest(() => ({ ok: false, error: 'simulated-unknown' }));
  await reconcileTaskDelivery();
  configurePageStateTest(null);
  const t = getTask('u1');
  const ok = t.status === 'failed' && t.errorCode === 'monitor-timeout' && t.phase === 'terminal';
  console.log(JSON.stringify({ ok, task: { status: t.status, errorCode: t.errorCode, phase: t.phase } }));
  process.exitCode = ok ? 0 : 1;
}
try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ }
