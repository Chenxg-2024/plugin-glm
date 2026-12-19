// 0.8.10 监控接管页级测试：回答完成补交付 / 回答中止 / task-expired。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { configureTaskStorage, createTask, updateTask, getTask, mutateTasks } from './lib/task-store.mjs';
import { reconcileTaskDelivery, configurePageStateTest, configureRecoverTest } from './lib/server-tools.mjs';
import { waitForReply } from './lib/glm-page.mjs';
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
ok('page-answer-aborted', ab.status === 'running' && ab.errorCode === 'answer-stopped-real' && ['recover-wait', 'retrying', 'recovering_page'].includes(ab.phase) && ab.deliveryState !== 'expired' && Number((ab.monitor || {}).resumeAttempts || 0) === 0, JSON.stringify(ab));
const abortUsers = await evaluate(page2.webSocketDebuggerUrl, `document.querySelectorAll('.user-message-item').length`, 3);
ok('page-answer-no-resend', Number(abortUsers) === 1, 'users=' + abortUsers);

// task-expired：非终态超过 TTL
await createTask({ taskId: 'p-expire', agentId: 'pm3', status: 'queued' });
await updateTask('p-expire', { status: 'running' });
await mutateTasks((d) => { d.tasks['p-expire'].createdAt = new Date(Date.now() - 2 * 3600000).toISOString(); d.tasks['p-expire'].heartbeatAt = new Date(Date.now() - 120000).toISOString(); });
await reconcileTaskDelivery();
ok('task-expired', getTask('p-expire').status !== 'failed' && getTask('p-expire').errorCode !== 'task-expired', JSON.stringify(getTask('p-expire')));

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
  ok('monitor-timeout', un.status === 'running' && un.errorCode === 'page-recovery-required' && ['recover-wait', 'retrying', 'recovering_page'].includes(un.phase) && un.status !== 'failed', JSON.stringify(un));
}

// B2 回归：无 cid 的已发送任务（phase sent）在 monitor-timeout 时必须 blocked_runtime/resume-uncertain，不能误交 worker 重发
configureTaskStorage({ file: path.join(TMP, 'mto-tasks.json'), logFile: path.join(TMP, 'scheduler.log') });
await createTask({ taskId: 'p-mto-sent', agentId: 'pm5', kind: 'ask', prompt: 's', status: 'running', phase: 'sent' });
await updateTask('p-mto-sent', { targetId: page2.id });
await mutateTasks((d) => {
  d.tasks['p-mto-sent'].heartbeatAt = new Date(Date.now() - 120000).toISOString();
  d.tasks['p-mto-sent'].monitor = { ...(d.tasks['p-mto-sent'].monitor || {}), unknownSince: new Date(Date.now() - 700000).toISOString() };
});
configureRecoverTest(null);
configurePageStateTest(() => ({ ok: false, error: 'probe-failed' }));
try { await reconcileTaskDelivery(); } finally { configurePageStateTest(null); configureRecoverTest(null); }
const mto = getTask('p-mto-sent');
ok('monitor-timeout-sent-nocid-uncertain', mto.status === 'blocked' && mto.phase === 'blocked_runtime' && mto.errorCode === 'resume-uncertain' && mto.resumeUncertain === true && mto.resumePhase === 'sent' && Number(mto.resendCount || 0) === 0, JSON.stringify(mto));

// P1-1 回归：页面回答已停止且本次等待无 generating/增长观测（collector/重开等待场景），
// stoppedDebounce=true 时必须以去抖确证返回 answer-stopped-real（不交付半截），而不是等到 reply-timeout。
const page3 = await createChatPage('about:blank');
await sleep(900);
await evaluate(page3.webSocketDebuggerUrl, `(() => {
  document.body.insertAdjacentHTML('beforeend', '<div class="user-message-item"><div class="user-message-item__text-content">Q-STOP</div></div><div class="assistant-message-item"><div class="markdown-body">PARTIAL-STOPPED</div><button>重新回答</button></div>');
  return 'ok';
})()`, 3);
{
  const tStop0 = Date.now();
  let stopErr = null;
  try {
    await waitForReply(page3.webSocketDebuggerUrl, { beforeUsers: 0, beforeAnswers: 0, stoppedDebounce: true }, 30);
  } catch (e) { stopErr = e; }
  const stopMs = Date.now() - tStop0;
  ok('waitForReply-stoppedDebounce-no-generating-evidence', !!stopErr && stopErr.code === 'answer-stopped-real' && stopErr.phase === 'stopped' && stopErr.partialText === 'PARTIAL-STOPPED' && stopMs >= 2400 && stopMs < 12000, JSON.stringify({ code: stopErr && stopErr.code, phase: stopErr && stopErr.phase, text: stopErr && stopErr.partialText, stopMs }));
}
try { await closeTarget(page3.id); } catch { /* ignore */ }

try { await closeTarget(page.id); } catch { /* ignore */ }
try { await closeTarget(page2.id); } catch { /* ignore */ }
console.log(JSON.stringify({ pass, fail }));
try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ }
process.exit(fail ? 1 : 0);
