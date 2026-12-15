// 0.8.10-fixed 测试 fixture：停服窗口注入，跑完恢复；不参与生产。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createTask, readTasks, mutateTasks } from './lib/task-store.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TASKS = path.join(ROOT, 'output', 'tasks.json');
const TASKS_BAK = TASKS + '.fixture.bak';
const CONFIG = path.join(ROOT, 'config.json');
const CONFIG_BAK = CONFIG + '.fixture.bak';

function copy(src, dst) { try { fs.copyFileSync(src, dst); } catch { /* missing */ } }
function restore(src, dst) { try { if (fs.existsSync(src)) fs.renameSync(src, dst); } catch { /* ignore */ } }

export function assertServiceStopped() {
  return fetch('http://127.0.0.1:9030/health', { signal: AbortSignal.timeout(1500) })
    .then(() => { throw new Error('fixture-refused：服务仍在运行，先停服'); })
    .catch((e) => { if (String(e && e.message || e).startsWith('fixture-refused')) throw e; return true; });
}

export async function withTasksSnapshot(fn) {
  copy(TASKS, TASKS_BAK);
  try { return await fn(); } finally { restore(TASKS_BAK, TASKS); }
}

export async function withConfigPatch(patch, fn) {
  copy(CONFIG, CONFIG_BAK);
  const cur = JSON.parse(fs.readFileSync(CONFIG, 'utf8').replace(/^\uFEFF/, ''));
  fs.writeFileSync(CONFIG, JSON.stringify({ ...cur, ...patch }, null, 2) + '\n', 'utf8');
  try { return await fn(); } finally { restore(CONFIG_BAK, CONFIG); }
}

export async function createFailedTask({ agentId = 'fixture-agent', prompt = '1+1=?', attempt = 1 } = {}) {
  return createTask({
    agentId, kind: 'ask', version: '0.8.10-fixed', batch: 'fixture',
    prompt, status: 'failed', phase: 'failed', reason: 'test-fixture', attempt,
  });
}

// retry 已写 queued 但 worker 未认领时崩溃：重启恢复必须只执行一次、attempt 不再 +1。
export async function createQueuedRetryTask({ agentId = 'fixture-retry-queued', prompt = '1+1=?', attempt = 2 } = {}) {
  const t = await createTask({
    agentId, kind: 'ask', version: '0.8.10-fixed', batch: 'fixture',
    prompt, status: 'queued', phase: 'queue-wait', reason: 'retry', attempt,
  });
  const old = new Date(Date.now() - 120000).toISOString();
  await mutateTasks((d) => { const x = d.tasks[t.taskId]; if (x) { x.createdAt = old; x.queuedAt = old; x.eligibleAt = old; x.heartbeatAt = old; } });
  return { ...t, createdAt: old };
}

export async function createInterruptedTask({ agentId = 'fixture-agent', phase = 'claimed' } = {}) {
  const t = await createTask({
    agentId, kind: 'ask', version: '0.8.10-fixed', batch: 'fixture',
    prompt: 'fixture', status: 'running', phase,
  });
  const old = new Date(Date.now() - 120000).toISOString();
  await mutateTasks((d) => { const x = d.tasks[t.taskId]; if (x) { x.heartbeatAt = old; x.startedAt = old; } });
  return { ...t, heartbeatAt: old };
}

// 未发送阶段（claimed）崩溃后恢复：必须重排执行一次，taskId 不变、attempt 不 +1。
export async function createResumeInterruptedTask({ agentId = 'fixture-interrupted', prompt = '1+1=?' } = {}) {
  const t = await createTask({
    agentId, kind: 'ask', version: '0.8.10-fixed', batch: 'fixture',
    prompt, status: 'running', phase: 'claimed',
  });
  const old = new Date(Date.now() - 120000).toISOString();
  await mutateTasks((d) => { const x = d.tasks[t.taskId]; if (x) { x.createdAt = old; x.queuedAt = old; x.eligibleAt = old; x.startedAt = old; x.heartbeatAt = old; } });
  return { ...t, createdAt: old, heartbeatAt: old };
}

export async function createTtlTask({ agentId = 'fixture-agent' } = {}) {
  const t = await createTask({
    agentId, kind: 'ask', version: '0.8.10-fixed', batch: 'fixture',
    prompt: 'fixture', status: 'running', phase: 'monitor',
  });
  const old = new Date(Date.now() - 3700000).toISOString();
  await mutateTasks((d) => { const x = d.tasks[t.taskId]; if (x) { x.createdAt = old; x.heartbeatAt = new Date().toISOString(); } });
  return { ...t, createdAt: old };
}

export function listFixtureTasks() {
  return Object.values(readTasks().tasks || {}).filter((t) => t && /^fixture-/.test(String(t.agentId || '')));
}

if (process.argv.includes('--inject-only')) {
  await assertServiceStopped();
  const failed = await createFailedTask({ agentId: 'fixture-retry', prompt: '1+1=?' });
  const claimed = await createInterruptedTask({ agentId: 'fixture-claimed', phase: 'claimed' });
  const ttl = await createTtlTask({ agentId: 'fixture-ttl' });
  const queuedRetry = await createQueuedRetryTask();
  const interrupted = await createResumeInterruptedTask();
  console.log(JSON.stringify({ injected: [failed.taskId, claimed.taskId, ttl.taskId, queuedRetry.taskId, interrupted.taskId] }));
}
