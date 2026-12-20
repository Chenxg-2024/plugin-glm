// 0.10.1 阻塞探测去噪：20 轮探测不写 tasks.json/scheduler.log；探测页只读（不切模型）；耗尽任务不自动 requeue。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { configureTaskStorage, createTask, getTask } from './lib/task-store.mjs';
import { configureDiagnosticsStorage } from './lib/task-diagnostics.mjs';
import { probeBlockedTasksForScheduler, configureRecoverTest, configureLaunchTest, probeHealth } from './lib/server-tools.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-0101-probe-'));
let pass = 0, fail = 0;
const ok = (name, cond, extra = '') => { if (cond) { pass++; console.log('PASS ' + name); } else { fail++; console.log('FAIL ' + name + (extra ? ' :: ' + String(extra).slice(0, 800) : '')); } };
const logFile = path.join(TMP, 'scheduler.log');
configureTaskStorage({ file: path.join(TMP, 'tasks.json'), logFile });
configureDiagnosticsStorage({ dir: path.join(TMP, 'diagnostics'), lockFile: path.join(TMP, 'diagnostics.lock'), logFile });

let statusCalls = 0;
let pageCalls = 0;
let launched = [];
try {
  configureLaunchTest((t) => launched.push(t.taskId));
  configureRecoverTest({
    probeBlockedPage: async () => { pageCalls++; return { id: 'tab-probe', webSocketDebuggerUrl: 'ws://fake-probe' }; },
    probeBlockedStatus: async () => { statusCalls++; return { loginState: 'out', loggedIn: false }; },
  });
  await createTask({ taskId: 'probe-quiet-1', agentId: 'agent-probe', kind: 'ask', prompt: 'p', status: 'blocked', phase: 'blocked_login', errorCode: 'login-required' });
  const beforeTask = JSON.stringify(getTask('probe-quiet-1'));
  const beforeLog = fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8') : '';
  let allNone = true;
  for (let i = 0; i < 20; i++) {
    const r = await probeBlockedTasksForScheduler(getTask('probe-quiet-1'), { force: true });
    if (!r || r.action !== 'none') allNone = false;
  }
  const afterLog = fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8') : '';
  const afterTask = JSON.stringify(getTask('probe-quiet-1'));
  ok('probe-20-rounds-silent-no-log', allNone && beforeLog === afterLog, JSON.stringify({ allNone, beforeLen: beforeLog.length, afterLen: afterLog.length }));
  ok('probe-20-rounds-task-unchanged', beforeTask === afterTask && getTask('probe-quiet-1').status === 'blocked');
  ok('probe-20-rounds-page-status-only-read', statusCalls === 20 && pageCalls === 20, JSON.stringify({ statusCalls, pageCalls }));

  // blocked_runtime 耗尽任务：探测不 requeue、不写盘
  await createTask({ taskId: 'probe-exhausted-1', agentId: 'agent-probe2', kind: 'ask', prompt: 'p', status: 'blocked', phase: 'blocked_runtime', errorCode: 'upload-failed', autoRecovery: { count: 5, totalCount: 5, exhausted: true, nextAt: '', backoffSec: 0, lastAt: '', flapCount: 0 } });
  launched = [];
  const rEx = await probeBlockedTasksForScheduler(getTask('probe-exhausted-1'), { force: true });
  const tEx = getTask('probe-exhausted-1');
  ok('probe-exhausted-not-requeued', rEx.action === 'none' && rEx.exhausted === true && tEx.status === 'blocked' && launched.length === 0, JSON.stringify({ rEx, status: tEx.status, launched }));

  // 探测页只读：probe 函数体不出现 ensureDeepModel（静态）
  const src = fs.readFileSync(path.join(HERE, 'lib', 'server-tools.mjs'), 'utf8');
  const start = src.indexOf('export async function probeBlockedTasksForScheduler');
  const end = src.indexOf('export async function resumeOrphanedTasks', start);
  const fn = start >= 0 ? src.slice(start, end > start ? end : start + 12000) : '';
  ok('probe-readonly-no-deepmodel', fn.length > 500 && !fn.includes('ensureDeepModel(') && !/await\s+ensureDeepModel/.test(fn) && !fn.includes('markPageWait'), JSON.stringify({ len: fn.length }));
  const ph = probeHealth();
  ok('probe-health-shape', typeof ph.lastAt === 'string' && typeof ph.checked === 'number' && typeof ph.memoSize === 'number', JSON.stringify(ph));
} finally {
  configureRecoverTest(null);
  configureLaunchTest(null);
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ }
}
console.log(JSON.stringify({ pass, fail }));
process.exitCode = fail ? 1 : 0;
