// Author: Ansel · Chen
// 0.12.0 Provider 适配器（GLM 参数化 + Qwen 真实页面适配委托）tests
import * as manifest from './lib/provider-manifest.mjs';
import * as adapters from './lib/provider-adapters.mjs';

let pass = 0, fail = 0;
const ok = (n, c, x = '') => { if (c) { pass++; console.log('PASS ' + n); } else { fail++; console.log('FAIL ' + n + ' :: ' + String(x).slice(0, 700)); } };

function makeQwenFake(initial = {}) {
  const st = { model: 'Qwen3.8-Flash', thinking: false, workbench: false, login: 'in', pageReady: true, calls: [], ...initial };
  const evaluate = async (_ws, expr) => {
    const s = String(expr);
    if (s.includes('__QWEN_LOGIN__')) return JSON.stringify({ loginState: st.login, url: 'https://www.qianwen.com/', hasComposer: st.login === 'in', hasLogin: st.login !== 'in', pageReady: st.login === 'in' && st.pageReady });
    if (s.includes('__QWEN_MODEL_CURRENT__')) return JSON.stringify({ label: st.model });
    if (s.includes('__QWEN_MODEL_OPEN__')) { st.calls.push(['model-open']); return JSON.stringify({ ok: true }); }
    if (s.includes('__QWEN_MODEL_PICK__')) { const m = s.match(/const label = "([^"]+)"/); st.model = m ? m[1] : st.model; st.calls.push(['model-pick', st.model]); return JSON.stringify({ ok: true }); }
    if (s.includes('__QWEN_THINKING_READ__')) return JSON.stringify({ exists: true, pressed: st.thinking, disabled: false });
    if (s.includes('__QWEN_THINKING_CLICK__')) { st.calls.push(['thinking-click']); st.thinking = !st.thinking; return JSON.stringify({ ok: true }); }
    if (s.includes('__QWEN_WORKMODE_READ__')) return JSON.stringify({ workbench: st.workbench, hasChatTab: true, hasGoBtn: true, url: st.workbench ? 'https://www.qianwen.com/chat/workbench' : 'https://www.qianwen.com/chat/x' });
    if (s.includes('__QWEN_WORKMODE_TASK__')) { st.calls.push(['workmode-task']); st.workbench = true; return JSON.stringify({ ok: true }); }
    if (s.includes('__QWEN_WORKMODE_CHAT__')) { st.calls.push(['workmode-chat']); st.workbench = false; return JSON.stringify({ ok: true }); }
    if (s.includes('__QWEN_TOAST__')) return JSON.stringify({ toasts: [] });
    if (s.includes('__QWEN_NEWCHAT__')) { st.calls.push(['newchat']); return JSON.stringify({ ok: true, clicked: true }); }
    if (s.includes('__QWEN_FOCUS__')) return JSON.stringify({ ok: true });
    if (s.includes('__QWEN_SEND__')) { st.calls.push(['send']); return JSON.stringify({ ok: true, sent: true }); }
    if (s.includes('__QWEN_READ__')) return JSON.stringify({ generating: false, stopped: true, text: 'QWEN-ANSWER', errorText: '' });
    return JSON.stringify({ ok: false, error: 'unexpected-expr' });
  };
  return { st, evaluate, sleep: async () => {} };
}

try {
  // GLM adapter with injected page deps
  const calls = [];
  const glmDeps = {
    wsUrl: 'ws://glm',
    pageStatus: async () => ({ loginState: 'in', pageReady: true, url: 'https://chatglm.cn/' }),
    ensureModelTier: async (ws, tier) => { calls.push(['tier', tier]); return { ok: true, tier, text: 'GLM tier ' + tier }; },
    ensureChatMode: async () => { calls.push(['chatMode']); return { ok: true }; },
    setWorkMode: async (_ws, mode) => { calls.push(['workMode', mode]); return { ok: true, mode }; },
    newChat: async () => { calls.push(['newChat']); return { ok: true }; },
    sendAttempt: async (attempt) => ({ outcome: 'success', providerId: 'glm', model: attempt.model, attemptId: attempt.attemptId, epoch: attempt.epoch, result: 'glm-answer' }),
    stop: async () => ({ ok: true }),
  };
  const glm = adapters.createGlmAdapter(glmDeps);
  ok('glm-adapter-manifest', glm.manifest.id === 'glm' && glm.manifest.pageUrl === 'https://chatglm.cn/' && glm.manifest.models.length === 3);
  const gs0 = await glm.applySelection({ model: 'GLM-5.4', thinking: '深度', workMode: 'chat' });
  const gs1 = await glm.applySelection({ model: 'GLM-5.3', thinking: '极致', workMode: 'chat' });
  const gs2 = await glm.applySelection({ model: 'GLM-5.3-flash', thinking: '极致', workMode: 'chat' });
  ok('glm-apply-tier-map', gs0.ok && gs1.ok && gs2.ok && calls.filter((c) => c[0] === 'tier').map((c) => c[1]).join(',') === '0,1,2' && calls.filter((c) => c[0] === 'chatMode').length === 3, JSON.stringify(calls));
  const gt = await glm.applySelection({ model: 'GLM-5.4', thinking: '深度', workMode: 'task' });
  ok('glm-apply-workmode-task', gt.ok && calls.some((c) => c[0] === 'workMode' && c[1] === 'task'), JSON.stringify(calls));
  const gbad = await glm.applySelection({ model: 'nope', thinking: '深度', workMode: 'chat' });
  ok('glm-invalid-selection-rejected', gbad.ok === false && gbad.outcome === 'blocked' && /model/i.test((gbad.error || '')));
  const gLogin = await glm.detectLogin();
  ok('glm-login-detect', gLogin.loginState === 'in' && gLogin.pageReady === true && gLogin.pageUrl === 'https://chatglm.cn/', JSON.stringify(gLogin));
  const gSend = await glm.send({ attemptId: 'a1', epoch: 2, model: 'GLM-5.4', thinking: '深度', workMode: 'chat', prompt: 'hi' });
  ok('glm-send-result', gSend.outcome === 'success' && gSend.providerId === 'glm' && gSend.attemptId === 'a1' && gSend.epoch === 2 && gSend.result === 'glm-answer', JSON.stringify(gSend));

  // Qwen adapter（委托 qwen-page，真实页面语义 fake）
  const fake = makeQwenFake({ thinking: true });
  const qwen = adapters.createQwenAdapter({
    wsUrl: 'ws://qwen',
    evaluate: fake.evaluate,
    sleep: fake.sleep,
    sendAttempt: async (attempt) => ({ outcome: 'success', providerId: 'qwen', model: attempt.model, attemptId: attempt.attemptId, epoch: attempt.epoch, result: 'qwen-answer' }),
    stop: async () => ({ ok: true }),
  });
  ok('qwen-adapter-manifest', qwen.manifest.id === 'qwen' && qwen.manifest.pageUrl === 'https://www.qianwen.com/' && qwen.manifest.webMemory.crossSession === true && qwen.manifest.defaults.thinking === 'off', JSON.stringify(qwen.manifest.defaults));
  const qLogin = await qwen.detectLogin();
  ok('qwen-login-detect', qLogin.loginState === 'in' && qLogin.pageReady === true && qLogin.pageUrl === 'https://www.qianwen.com/' && qLogin.defaults.model === 'qwen-3.8-flash' && qLogin.defaults.thinking === 'off', JSON.stringify(qLogin));
  const qSel = await qwen.applySelection({ model: 'qwen-快速', thinking: 'off', workMode: 'task' });
  ok('qwen-apply-selection', qSel.ok === true && fake.st.model === 'Qwen-快速' && fake.st.thinking === false && fake.st.workbench === true && fake.st.calls.some((c) => c[0] === 'model-pick' && c[1] === 'Qwen-快速') && fake.st.calls.some((c) => c[0] === 'thinking-click') && fake.st.calls.some((c) => c[0] === 'workmode-task'), JSON.stringify({ qSel, st: fake.st }));
  const qCap = await qwen.applySelection({ model: 'qwen-3.8-flash', thinking: 'on', workMode: 'chat' });
  ok('qwen-capability-blocked', qCap.ok === false && qCap.outcome === 'blocked' && qCap.capabilityBlocked === true && /不支持思考研究/.test(qCap.error || ''), JSON.stringify(qCap));
  const qBad = await qwen.applySelection({ model: 'qwen-3.8-flash', thinking: 'bad', workMode: 'chat' });
  ok('qwen-invalid-selection-rejected', qBad.ok === false && qBad.outcome === 'blocked');
  const qSend = await qwen.send({ attemptId: 'q1', epoch: 3, providerId: 'qwen', model: 'qwen-3.8-flash', thinking: 'off', workMode: 'chat', prompt: 'hi' });
  ok('qwen-send-result', qSend.outcome === 'success' && qSend.providerId === 'qwen' && qSend.attemptId === 'q1' && qSend.epoch === 3 && qSend.result === 'qwen-answer', JSON.stringify(qSend));
  const qDefault = await qwen.applyDefaults();
  ok('qwen-defaults', qDefault.ok === true && fake.st.model === 'Qwen3.8-Flash' && fake.st.thinking === false && fake.st.workbench === false, JSON.stringify({ qDefault, st: fake.st }));
  const reg = adapters.createProviderAdapter('qwen', { wsUrl: 'ws://qwen', evaluate: fake.evaluate, sleep: fake.sleep });
  ok('adapter-registry', reg.manifest.id === 'qwen' && adapters.getProviderAdapterIds().includes('glm') && adapters.getProviderAdapterIds().includes('qwen'));
  const fakeOut = makeQwenFake({ login: 'out', pageReady: false });
  ok('adapter-login-out-handling', (await adapters.createQwenAdapter({ wsUrl: 'ws://qwen', evaluate: fakeOut.evaluate, sleep: fakeOut.sleep }).detectLogin()).loginState === 'out');
  ok('adapter-manifest-default-check', manifest.validateManifestSelection('qwen', { model: 'qwen-3.8-flash', thinking: 'off', workMode: 'chat' }).ok === true && manifest.isModelThinkingSupported('qwen', 'qwen-3.8-flash', 'on') === false && manifest.isModelThinkingSupported('qwen', 'qwen-快速', 'on') === true);
  // 0.12.0 复审 P1-5：GLM thinking 与模型绑定，不匹配入参按模型能力钳制并标记 thinkingClamped
  const gClamp = await glm.applySelection({ model: 'GLM-5.4', thinking: '快速', workMode: 'chat' });
  ok('glm-thinking-clamped', gClamp.ok === true && gClamp.thinking === '深度' && gClamp.thinkingClamped === true && gClamp.results.thinkingClampedFrom === '快速', JSON.stringify(gClamp));
  ok('qwen-unverified-capabilities-off', qwen.manifest.webMemory.toggleSupported === false && qwen.manifest.webMemory.detectable === false && qwen.manifest.image.upload === false, JSON.stringify({ webMemory: qwen.manifest.webMemory, image: qwen.manifest.image }));
} finally {
  console.log(JSON.stringify({ pass, fail }));
  process.exit(fail ? 1 : 0);
}
