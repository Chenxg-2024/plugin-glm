// Author: Ansel · Chen
// 0.12.0 Qwen 真实页面适配（2026-12-30 实测校准后）tests
import * as q from './lib/qwen-page.mjs';

let pass = 0, fail = 0;
const ok = (n, c, x = '') => { if (c) { pass++; console.log('PASS ' + n); } else { fail++; console.log('FAIL ' + n + ' :: ' + String(x).slice(0, 700)); } };

function makeFake(initial = {}) {
  const st = { model: 'Qwen3.8-Flash', thinking: false, workbench: false, login: 'in', pageReady: true, calls: [], sentText: '', toasts: [], ...initial };
  const evaluate = async (_ws, expr) => {
    const s = String(expr);
    if (s.includes('__QWEN_LOGIN__')) return JSON.stringify({ loginState: st.login, url: 'https://www.qianwen.com/', hasComposer: st.login === 'in', hasLogin: st.login !== 'in', pageReady: st.login === 'in' && st.pageReady });
    if (s.includes('__QWEN_MODEL_CURRENT__')) return JSON.stringify({ label: st.model });
    if (s.includes('__QWEN_MODEL_OPEN__')) { st.calls.push(['model-open']); return JSON.stringify({ ok: true }); }
    if (s.includes('__QWEN_MODEL_PICK__')) { const m = s.match(/const label = "([^"]+)"/); st.model = m ? m[1] : st.model; st.calls.push(['model-pick', st.model]); return JSON.stringify({ ok: true }); }
    if (s.includes('__QWEN_THINKING_READ__')) return JSON.stringify({ exists: true, pressed: st.thinking, disabled: false });
    if (s.includes('__QWEN_THINKING_CLICK__')) { st.calls.push(['thinking-click']); st.thinking = !st.thinking; return JSON.stringify({ ok: true }); }
    if (s.includes('__QWEN_TOAST__')) return JSON.stringify({ toasts: st.toasts });
    if (s.includes('__QWEN_WORKMODE_READ__')) return JSON.stringify({ workbench: st.workbench, hasChatTab: true, hasGoBtn: true, url: st.workbench ? 'https://www.qianwen.com/chat/workbench' : 'https://www.qianwen.com/chat/x' });
    if (s.includes('__QWEN_WORKMODE_TASK__')) { st.calls.push(['workmode-task']); st.workbench = true; return JSON.stringify({ ok: true }); }
    if (s.includes('__QWEN_WORKMODE_CHAT__')) { st.calls.push(['workmode-chat']); st.workbench = false; return JSON.stringify({ ok: true }); }
    if (s.includes('__QWEN_NEWCHAT__')) { st.calls.push(['newchat']); return JSON.stringify({ ok: true, clicked: true }); }
    if (s.includes('__QWEN_FOCUS__')) { st.calls.push(['focus']); return JSON.stringify({ ok: true }); }
    if (s.includes('__QWEN_SEND__')) { st.calls.push(['send']); return JSON.stringify({ ok: true, sent: true }); }
    if (s.includes('__QWEN_READ__')) return JSON.stringify({ generating: false, stopped: true, text: 'QWEN-ANSWER', errorText: '' });
    return JSON.stringify({ ok: false, error: 'unexpected-expr' });
  };
  const sendCommand = async (_ws, method, params) => {
    if (method === 'Input.insertText') { st.sentText = String((params && params.text) || ''); st.calls.push(['insertText', st.sentText]); return {}; }
    if (method === 'Page.navigate') { st.calls.push(['navigate', params && params.url]); return {}; }
    return {};
  };
  return { st, evaluate, sendCommand, sleep: async () => {} };
}

try {
  const targets = [
    { id: 'g1', type: 'page', url: 'https://chatglm.cn/' },
    { id: 'q1', type: 'page', url: 'https://www.qianwen.com/chat/abc' },
  ];
  const found = q.findQwenPage(targets);
  ok('find-qwen-page', found && found.id === 'q1' && q.isQwenPage(found) && !q.isQwenPage(targets[0]));
  let createdUrl = '';
  const created = await q.ensureQwenPage({ listTargets: async () => [], createChatPage: async (url) => { createdUrl = url; return { id: 'q-new', webSocketDebuggerUrl: 'ws://qnew', url }; } });
  ok('ensure-qwen-page-create', created.id === 'q-new' && createdUrl === 'https://www.qianwen.com/', JSON.stringify({ created, createdUrl }));
  const reused = await q.ensureQwenPage({ listTargets: async () => targets, createChatPage: async () => { throw new Error('should-not-create'); } });
  ok('ensure-qwen-page-reuse', reused.id === 'q1');

  const page = { id: 'q-page', webSocketDebuggerUrl: 'ws://q1', url: q.QWEN_URL };
  const f1 = makeFake();
  const login = await q.qwenLoginStatus(page, f1);
  ok('qwen-login-in', login.loginState === 'in' && login.pageReady === true && login.ok === true && login.defaults.model === 'qwen-3.8-flash' && login.defaults.thinking === 'off', JSON.stringify(login));
  const fOut = makeFake({ login: 'out', pageReady: false });
  const loginOut = await q.qwenLoginStatus(page, fOut);
  ok('qwen-login-out', loginOut.loginState === 'out' && loginOut.pageReady === false && loginOut.ok === false);

  const f2 = makeFake({ thinking: true });
  const sel = await q.qwenApplySelection(page, { model: 'qwen-快速', thinking: 'off', workMode: 'task' }, f2);
  ok('qwen-apply-selection', sel.ok === true && f2.st.model === 'Qwen-快速' && f2.st.thinking === false && f2.st.workbench === true && f2.st.calls.some((c) => c[0] === 'model-pick' && c[1] === 'Qwen-快速') && f2.st.calls.some((c) => c[0] === 'thinking-click') && f2.st.calls.some((c) => c[0] === 'workmode-task'), JSON.stringify({ sel, st: f2.st }));

  const cap = await q.qwenApplySelection(page, { model: 'qwen-3.8-flash', thinking: 'on', workMode: 'chat' }, f2);
  ok('qwen-capability-blocked', cap.ok === false && cap.outcome === 'blocked' && cap.capabilityBlocked === true && /不支持思考研究/.test(cap.error || ''), JSON.stringify(cap));
  const bad = await q.qwenApplySelection(page, { model: 'bad', thinking: 'on', workMode: 'chat' }, f2);
  ok('qwen-invalid-selection', bad.ok === false && bad.outcome === 'blocked');

  const f3 = makeFake({ model: 'Qwen-快速', thinking: true, workbench: true });
  const sel2 = await q.qwenApplySelection(page, { model: 'qwen-3.8-flash', thinking: 'off', workMode: 'chat' }, f3);
  ok('qwen-apply-selection-back', sel2.ok === true && f3.st.model === 'Qwen3.8-Flash' && f3.st.thinking === false && f3.st.workbench === false && f3.st.calls.some((c) => c[0] === 'workmode-chat'), JSON.stringify({ sel2, st: f3.st }));

  const f4 = makeFake();
  const nc = await q.qwenNewChat(page, f4);
  ok('qwen-new-chat', nc.ok === true && nc.clicked === true && f4.st.calls.some((c) => c[0] === 'newchat'));

  const f5 = makeFake();
  const send = await q.qwenSendPrompt(page, 'hello qwen', f5);
  ok('qwen-send-prompt', send.ok === true && f5.st.sentText === 'hello qwen' && f5.st.calls.some((c) => c[0] === 'insertText' && c[1] === 'hello qwen') && f5.st.calls.some((c) => c[0] === 'send'), JSON.stringify({ send, st: f5.st }));

  const wait = await q.qwenWaitReply(page, { timeoutSec: 2, pollMs: 10 }, f5);
  ok('qwen-wait-reply', wait.ok === true && wait.text === 'QWEN-ANSWER' && wait.stopped === true, JSON.stringify(wait));

  const def = q.qwenDefaults();
  ok('qwen-defaults-const', def.model === 'qwen-3.8-flash' && def.thinking === 'off' && def.workMode === 'chat' && q.QWEN_URL === 'https://www.qianwen.com/' && q.QWEN_MODEL_UI['qwen-3.8-flash'] === 'Qwen3.8-Flash' && q.QWEN_MODEL_UI['qwen-快速'] === 'Qwen-快速', JSON.stringify(def));
} finally {
  console.log(JSON.stringify({ pass, fail }));
  process.exit(fail ? 1 : 0);
}
