// 0.8.10 监控接管页级测试：回答完成补交付 / 回答中止 / task-expired。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { configureTaskStorage, createTask, updateTask, getTask, mutateTasks } from './lib/task-store.mjs';
import { reconcileTaskDelivery, configurePageStateTest, configureRecoverTest } from './lib/server-tools.mjs';
import { ensureChromeReady } from './lib/heal.mjs';
import { createChatPage, closeTarget, evaluate } from './lib/cdp.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TMP = fs.mkdtempSync(path.join(ROOT, 'output', 'tmp', 'test-monitor-page-'));
configureTaskStorage({ file: path.join(TMP, 'tasks.json'), logFile: path.join(TMP, 'scheduler.log') });
let pass = 0;
let fail = 0;
const ok = (name, cond, extra = '') => { if (cond) { pass++; console.log('PASS', name); } else { fail++; console.log('FAIL', name, extra); } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

await ensureChromeReady();
const page = await createChatPage('https://chatglm.cn/');
await sleep(1500);

// 回答完成但 worker 丢失：页面已有 user+assistant
await evaluate(page.webSocketDebuggerUrl, `(() => {
  document.body.insertAdjacentHTML('beforeend', '<div class="user-message-item"><div class="user-message-item__text-content">Q</div></div><div class="assistant-message-item"><div class="markdown-body">A-RECOVERED</div></div>');
  return 'ok';
})()`, 3);
await createTask({ taskId: 'p-done', agentId: 'pm1', status: 'queued' });
await updateTask('p-done', { status: 'running', targetId: page.id, phase: 'generating', conversationId: 'aaaaaaaaaaaaaaaaaaaaaaaa' });
await mutateTasks((d) => { d.tasks['p-done'].heartbeatAt = new Date(Date.now() - 120000).toISOString(); });
configureRecoverTest({ findExisting: async () => ({ id: page.id, webSocketDebuggerUrl: page.webSocketDebuggerUrl, url: 'https://chatglm.cn/chat/general/aaaaaaaaaaaaaaaaaaaaaaaa' }) });
try { await reconcileTaskDelivery(); } finally { configureRecoverTest(null); }
ok('page-answer-recovered', getTask('p-done').status === 'done' && /A-RECOVERED/.test(getTask('p-done').result) && getTask('p-done').deliveryState === 'available', JSON.stringify(getTask('p-done')));

// 回答中止：页面只有 user，无 assistant
const page2 = await createChatPage('https://chatglm.cn/');
await sleep(1500);
await evaluate(page2.webSocketDebuggerUrl, `(() => {
  document.body.insertAdjacentHTML('beforeend', '<div class="user-message-item"><div class="user-message-item__text-content">Q2</div></div>');
  return 'ok';
})()`, 3);
await createTask({ taskId: 'p-abort', agentId: 'pm2', status: 'queued' });
await updateTask('p-abort', { status: 'running', targetId: page2.id, phase: 'generating', conversationId: 'bbbbbbbbbbbbbbbbbbbbbbbb' });
await mutateTasks((d) => { d.tasks['p-abort'].heartbeatAt = new Date(Date.now() - 120000).toISOString(); d.tasks['p-abort'].monitor.recoveredAt = new Date().toISOString(); });
configureRecoverTest({ findExisting: async () => ({ id: page2.id, webSocketDebuggerUrl: page2.webSocketDebuggerUrl, url: 'https://chatglm.cn/chat/general/bbbbbbbbbbbbbbbbbbbbbbbb' }) });
configurePageStateTest(() => ({ ok: true, userMsgCount: 1, assistantCount: 1, lastAnswer: '', generating: false, stopped: false, buttonPresent: true }));
try { await reconcileTaskDelivery(); } finally { configurePageStateTest(null); configureRecoverTest(null); }
const firstAbort = getTask('p-abort');
ok('page-answer-abort-guard', firstAbort.status === 'running', JSON.stringify(firstAbort));
await mutateTasks((d) => {
  d.tasks['p-abort'].monitor.recoveredAt = new Date(Date.now() - 120000).toISOString();
  d.tasks['p-abort'].heartbeatAt = new Date(Date.now() - 120000).toISOString();
});
configureRecoverTest({ findExisting: async () => ({ id: page2.id, webSocketDebuggerUrl: page2.webSocketDebuggerUrl, url: 'https://chatglm.cn/chat/general/bbbbbbbbbbbbbbbbbbbbbbbb' }) });
configurePageStateTest(() => ({ ok: true, userMsgCount: 1, assistantCount: 1, lastAnswer: '', generating: false, stopped: false, buttonPresent: true }));
try { await reconcileTaskDelivery(); } finally { configurePageStateTest(null); configureRecoverTest(null); }
const ab = getTask('p-abort');
ok('page-answer-aborted', ab.status === 'failed' && ab.errorCode === 'answer-aborted' && ab.phase === 'terminal' && ab.deliveryState === 'expired' && Number((ab.monitor || {}).resumeAttempts || 0) === 0, JSON.stringify(ab));
const abortUsers = await evaluate(page2.webSocketDebuggerUrl, `document.querySelectorAll('.user-message-item').length`, 3);
ok('page-answer-no-resend', Number(abortUsers) === 1, 'users=' + abortUsers);

// task-expired：非终态超过 TTL
await createTask({ taskId: 'p-expire', agentId: 'pm3', status: 'queued' });
await updateTask('p-expire', { status: 'running' });
await mutateTasks((d) => { d.tasks['p-expire'].createdAt = new Date(Date.now() - 2 * 3600000).toISOString(); d.tasks['p-expire'].heartbeatAt = new Date(Date.now() - 120000).toISOString(); });
await reconcileTaskDelivery();
ok('task-expired', getTask('p-expire').status === 'failed' && getTask('p-expire').errorCode === 'task-expired');

// monitor-timeout：页面探测持续 unknown 超阈值（探测结果显式注入，确保用例必跑）
{
  const probePage = (await (await import('./lib/cdp.mjs')).listTargets()).find((t) => /^chrome:\/\/newtab/.test(t.url || '')) || page;
  await createTask({ taskId: 'p-unknown', agentId: 'pm4', status: 'queued' });
  await updateTask('p-unknown', { status: 'running', targetId: probePage.id, phase: 'generating', conversationId: 'cccccccccccccccccccccccc' });
  await mutateTasks((d) => {
    d.tasks['p-unknown'].heartbeatAt = new Date(Date.now() - 120000).toISOString();
    d.tasks['p-unknown'].monitor = { ...(d.tasks['p-unknown'].monitor || {}), unknownSince: new Date(Date.now() - 700000).toISOString() };
  });
  configureRecoverTest({ findExisting: async () => ({ id: probePage.id, webSocketDebuggerUrl: probePage.webSocketDebuggerUrl, url: 'https://chatglm.cn/chat/general/cccccccccccccccccccccccc' }) });
  configurePageStateTest(() => ({ ok: false, error: 'probe-failed' }));
  try { await reconcileTaskDelivery(); } finally { configurePageStateTest(null); configureRecoverTest(null); }
  const un = getTask('p-unknown');
  ok('monitor-timeout', un.status === 'failed' && un.errorCode === 'monitor-timeout' && un.phase === 'terminal', JSON.stringify(un));
}

try { await closeTarget(page.id); } catch { /* ignore */ }
try { await closeTarget(page2.id); } catch { /* ignore */ }
console.log(JSON.stringify({ pass, fail }));
try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ }
process.exitCode = fail ? 1 : 0;
