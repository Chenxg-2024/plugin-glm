// 0.8.9 核心离线测试：锁/熔断/分类/页预算/状态机/回收决策。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { acquire } from './lib/lockfile.mjs';
import { createBreaker } from './lib/breaker.mjs';
import { classifyChromeSnapshot } from './lib/chrome-guard.mjs';
import { computePageBudget, decideReclaim } from './lib/agent-sessions.mjs';
import { configureTaskStorage, createTask, createTaskDedup, updateTask, completeTask, requestDone, claimDoneApply, findTaskByPrompt, validateTaskTransition, getTask } from './lib/task-store.mjs';
import { verifyRequestFiles } from './lib/server-tools.mjs';
import { fileContentDigest } from './lib/request-dedup.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TMP = fs.mkdtempSync(path.join(ROOT, 'output', 'tmp', 'test-089-'));
let pass = 0;
let fail = 0;
function ok(name, cond, extra = '') {
  if (cond) { pass++; console.log('PASS', name); }
  else { fail++; console.log('FAIL', name, extra); }
}
function throws(name, fn, pattern) {
  try { fn(); ok(name, false, 'no-throw'); }
  catch (e) { ok(name, !pattern || pattern.test(String(e && e.message || e)), String(e && e.message || e)); }
}
async function throwsAsync(name, fn, pattern) {
  try { await fn(); ok(name, false, 'no-throw'); }
  catch (e) { ok(name, !pattern || pattern.test(String(e && e.message || e)), String(e && e.message || e)); }
}

// 1. 锁：并发只有一个持有者；死 PID 锁可清理。
{
  const lock = path.join(TMP, 'a.lock');
  const results = await Promise.all(Array.from({ length: 10 }, () => acquire(lock, { pid: process.pid, processStartTime: Math.round(Date.now() - process.uptime() * 1000) }, { waitMs: 150, ttlMs: 5000 }).then((h) => ({ h }), (e) => ({ e }))));
  const held = results.filter((r) => r.h);
  ok('lock-concurrent-single-holder', held.length === 1, 'held=' + held.length);
  for (const r of held) r.h.release();
  const stale = path.join(TMP, 'stale.lock');
  fs.writeFileSync(stale, JSON.stringify({ pid: 999999, processStartTime: 1, at: new Date(0).toISOString(), renewAt: new Date(0).toISOString(), nonce: 'x' }));
  const h2 = await acquire(stale, { pid: process.pid, processStartTime: Math.round(Date.now() - process.uptime() * 1000) }, { waitMs: 1000, ttlMs: 1000 });
  ok('lock-stale-cleanup', !!h2);
  h2.release();
}

// 2. 熔断：3 次失败 open，冷却半开，成功关闭。
{
  let now = 1000;
  const b = createBreaker({}, { maxFailures: 3, cooldownMs: 60000, now: () => now });
  ok('breaker-closed', b.canAttempt() === true && b.state() === 'closed');
  b.onFailure(); b.onFailure();
  ok('breaker-two-failures-still-closed', b.state() === 'closed');
  b.onFailure();
  ok('breaker-open', b.state() === 'open' && b.canAttempt() === false);
  now += 60000;
  ok('breaker-half-open', b.canAttempt() === true && b.state() === 'half-open');
  ok('breaker-half-open-once', b.canAttempt() === false);
  b.onSuccess();
  ok('breaker-closed-after-success', b.state() === 'closed' && b.canAttempt() === true);
}

// 3. 实例分类。
{
  const now = Date.now();
  const profile = path.join(TMP, 'chrome-profile-test');
  const base = [
    { pid: 1, name: 'chrome.exe', cmdline: `chrome.exe --user-data-dir="${profile}" --remote-debugging-port=9024`, creationTime: new Date(now - 60000).toISOString() },
    { pid: 2, name: 'chrome.exe', cmdline: `chrome.exe --type=renderer --user-data-dir="${profile}"`, creationTime: new Date(now).toISOString() },
    { pid: 3, name: 'chrome.exe', cmdline: `chrome.exe --user-data-dir="${profile}"`, creationTime: new Date(now - 60000).toISOString() },
  ];
  const c = classifyChromeSnapshot({ processes: base, portListenerPid: 1, cdpProbe: { ok: true } }, { profileDir: profile, now });
  ok('classify-listener', c.listener && c.listener.pid === 1);
  ok('classify-mains-no-child', c.mains.length === 2 && c.mains.every((m) => m.pid !== 2));
  const z = classifyChromeSnapshot({ processes: [base[2]], portListenerPid: 0, cdpProbe: { ok: false } }, { profileDir: profile, now });
  ok('classify-zombie', z.zombies.length === 1 && z.starting.length === 0);
  const s = classifyChromeSnapshot({ processes: [{ ...base[2], creationTime: new Date(now - 3000).toISOString() }], portListenerPid: 0, cdpProbe: { ok: false } }, { profileDir: profile, now });
  ok('classify-starting', s.starting.length === 1 && s.zombies.length === 0);
  const f = classifyChromeSnapshot({ processes: [{ pid: 9, name: 'other.exe', cmdline: '--user-data-dir=x', creationTime: '' }], portListenerPid: 9, cdpProbe: { ok: false } }, { profileDir: profile, now });
  ok('classify-foreign-port', f.rejectedForeign === true);
}

// 4. 页预算。
{
  const pc = { pageBudgetMax: 4, pageBudgetPerDemand: 2, maxChatTabsPerWindow: 6 };
  ok('budget-0', computePageBudget(0, pc) === 0);
  ok('budget-1', computePageBudget(1, pc) === 2);
  ok('budget-2', computePageBudget(2, pc) === 4);
  ok('budget-3', computePageBudget(3, pc) === 4);
  ok('budget-5', computePageBudget(5, pc) === 4);
  const pc6 = { pageBudgetMax: 6, pageBudgetPerDemand: 2, maxChatTabsPerWindow: 6 };
  ok('budget-6-cap', computePageBudget(5, pc6) === 6);
}

// 5. 回收决策：external 永不回收；idle 3 分钟；anchor 关闭。
{
  const now = Date.now();
  const tabs = {
    ext: { reclaimPolicy: 'never', purpose: 'chat', createdAt: new Date(now - 3600000).toISOString(), lastActiveAt: new Date(now - 3600000).toISOString() },
    idle: { reclaimPolicy: 'always', purpose: 'chat', createdAt: new Date(now - 3600000).toISOString(), lastActiveAt: new Date(now - 4 * 60000).toISOString() },
    anchor: { reclaimPolicy: 'always', purpose: 'anchor', createdBy: 'plugin', createdAt: new Date(now - 3600000).toISOString() },
  };
  const targets = [
    { id: 'ext', url: 'https://chatglm.cn/chat/x' },
    { id: 'idle', url: 'https://chatglm.cn/chat/y' },
    { id: 'anchor', url: 'https://chatglm.cn/' },
  ];
  const plan = decideReclaim({ tabs, agents: {}, targets, now, cfg: { idleCloseMinutes: 3, minTabAgeSeconds: 0 } });
  const ids = plan.toClose.map((x) => x.id);
  ok('reclaim-external-never', !ids.includes('ext'));
  ok('reclaim-idle-3m', ids.includes('idle'));
  ok('reclaim-anchor', ids.includes('anchor'));
}

// 6. 任务状态机。
{
  configureTaskStorage({ file: path.join(TMP, 'tasks.json'), logFile: path.join(TMP, 'scheduler.log') });
  const t1 = await createTask({ taskId: 't1', agentId: 'a', status: 'queued' });
  ok('task-create', t1.status === 'queued');
  const again = await createTask({ taskId: 't1', agentId: 'a', status: 'queued', prompt: 'p2' });
  ok('task-create-idempotent', again.status === 'queued' && again.createdAt === t1.createdAt);
  await updateTask('t1', { status: 'running' });
  await updateTask('t1', { status: 'done', result: 'ok' });
  ok('task-legal-chain', getTask('t1').status === 'done');

  await createTask({ taskId: 't2', agentId: 'b', status: 'queued' });
  await updateTask('t2', { status: 'timeout', reason: 'page-budget-timeout' });
  ok('task-queued-timeout', getTask('t2').status === 'timeout');

  await createTask({ taskId: 't3', agentId: 'c', status: 'queued' });
  await throwsAsync('task-illegal-queued-done', () => updateTask('t3', { status: 'done' }), /illegal-transition/);

  await createTask({ taskId: 't4', agentId: 'd', status: 'queued' });
  await updateTask('t4', { status: 'running' });
  await throwsAsync('task-requeue-needs-recovery', () => updateTask('t4', { status: 'queued', reason: 'interrupted' }), /illegal-transition/);
  await updateTask('t4', { status: 'queued', reason: 'interrupted' }, { recovery: true });
  ok('task-recovery-requeue', getTask('t4').status === 'queued');

  ok('transition-whitelist', validateTaskTransition('queued', 'timeout', 'page-budget-timeout') === 'ok' && validateTaskTransition('queued', 'done') === 'illegal');
}

// 7. 请求去重 / 幂等 / Done 后置。
{
  const mk = (taskId) => ({ taskId, agentId: 'a', kind: 'ask', version: '0.8.9', batch: 'B1', prompt: 'p', instruction: '', files: [], status: 'queued', phase: 'received' });

  const d1 = await createTaskDedup(mk('d1'), { requestHash: 'h1', ttlSec: 120 });
  ok('dedup-new', d1.dedup === 'new' && d1.task.status === 'queued');
  const d2 = await createTaskDedup(mk('d1b'), { requestHash: 'h1', ttlSec: 120 });
  ok('dedup-active', d2.dedup === 'active' && d2.task.taskId === 'd1');
  await updateTask('d1', { status: 'running' });
  await completeTask('d1', { result: 'answer', conversationId: 'cid1', conversationUserCount: 3, contextUnverified: false });
  const d3 = await createTaskDedup(mk('d1c'), { requestHash: 'h1', ttlSec: 120 });
  ok('dedup-done-replay', d3.dedup === 'done' && d3.task.result === 'answer');
  const d4 = await createTaskDedup(mk('d1d'), { requestHash: 'h1', ttlSec: 120, allowDone: false });
  ok('dedup-allowDone-false', d4.dedup === 'new');
  await updateTask('d1d', { status: 'running' });
  await completeTask('d1d', { result: 'answer2', conversationId: 'cid1', conversationUserCount: 3, contextUnverified: false });
  const d5 = await createTaskDedup(mk('d1e'), { requestHash: 'h1', ttlSec: 0 });
  ok('dedup-ttl-zero', d5.dedup === 'new');

  await createTaskDedup({ ...mk('p1'), agentId: 'a', promptId: 'px' }, { requestHash: 'hx', ttlSec: 120 });
  const p2 = await createTaskDedup({ ...mk('p2'), agentId: 'a', promptId: 'px' }, { requestHash: 'hy', ttlSec: 120 });
  ok('promptid-conflict', p2.dedup === 'conflict');
  const p3 = await createTaskDedup({ ...mk('p3'), agentId: 'b', promptId: 'px' }, { requestHash: 'hy', ttlSec: 120 });
  ok('promptid-cross-agent', p3.dedup === 'new');
  ok('find-task-by-prompt-agent', findTaskByPrompt('px', 'a').taskId === 'p1' && findTaskByPrompt('px', 'b').taskId === 'p3');

  await createTask({ taskId: 'done1', agentId: 'a', status: 'queued' });
  await updateTask('done1', { status: 'running' });
  await requestDone('done1', true);
  const c1 = await completeTask('done1', { result: 'r', conversationId: 'cid2' });
  ok('complete-needs-done', c1.needsDone === true);
  const claimA = await claimDoneApply('done1', 'n1', 1000);
  const claimB = await claimDoneApply('done1', 'n2', 2000);
  ok('claim-single-owner', claimA === true && claimB === false);
  const claimExpired = await claimDoneApply('done1', 'n3', 1000 + 61000);
  ok('claim-expire', claimExpired === true);
}

// 8. 文件快照复核。
{
  const f = path.join(TMP, 'snap.txt');
  fs.writeFileSync(f, 'snapshot', 'utf8');
  const d = fileContentDigest(f);
  await createTask({
    taskId: 'vf1', agentId: 'v', status: 'queued', files: [f],
    requestFiles: [{ name: d.name, size: d.size, sha256: d.sha256 }],
  });
  ok('verify-file-ok', (await verifyRequestFiles(getTask('vf1'))) === true);
  await createTask({
    taskId: 'vf2', agentId: 'v', status: 'queued', files: [f],
    requestFiles: [{ name: d.name, size: d.size, sha256: 'bad' }],
  });
  ok('verify-file-mismatch', (await verifyRequestFiles(getTask('vf2'))) === true && (getTask('vf2').inputRepairs || []).some((x) => x.action === 'content-updated'));
}

console.log(JSON.stringify({ pass, fail, tmp: TMP }));
try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ }
process.exitCode = fail ? 1 : 0;
