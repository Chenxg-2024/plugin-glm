// Author: Ansel · Chen
// 0.12.0 端到端沙盘（模块级）：GLM 图+文阻塞 → 切 Qwen → Qwen 登录/参数/发送/等待 → 交付；登录失效/SVG 重委托
import * as cfg from './lib/provider-config.mjs';
import * as plan from './lib/provider-plan.mjs';
import * as orch from './lib/provider-orchestrator.mjs';
import * as pts from './lib/provider-task-state.mjs';
import * as adapters from './lib/provider-adapters.mjs';
import * as q from './lib/qwen-page.mjs';

let pass = 0, fail = 0;
const ok = (n, c, x = '') => { if (c) { pass++; console.log('PASS ' + n); } else { fail++; console.log('FAIL ' + n + ' :: ' + String(x).slice(0, 700)); } };
const def = cfg.buildDefaultProviderConfig();
def.providers.find((p) => p.providerId === 'qwen').allowProviderWebMemory = true;
const built = plan.buildExecutionPlan(def, { taskOverrides: {} });
const T0 = Date.parse('2026-12-30T00:00:00Z');
try {
  // 1) GLM 图+文阻塞 → 切 Qwen（任务字段持久化语义）
  let task = {
    taskId: 'sandbox-012-1', agentId: 'a1', kind: 'review', status: 'running', phase: 'claimed',
    providerId: 'glm', providerModel: 'GLM-5.4', providerThinking: '深度', providerWorkMode: 'chat', memoryPolicy: 'fresh',
    providerPlan: built.value, attemptId: 'att-1-0', epoch: 1, revision: 1, files: ['a.png'],
  };
  const r1 = pts.applyTaskProviderOutcome(task, { outcome: 'IMAGE_BLOCKED', now: T0 + 1000, payload: { hasImages: true, hasText: true, textPathHealthy: true } });
  task = { ...task, ...r1.patch };
  ok('sandbox-glm-image-block-to-qwen', r1.ok && r1.action === 'switch_provider' && task.providerId === 'qwen' && task.providerModel === 'qwen-3.8-flash' && task.epoch === 2 && task.attemptId !== 'att-1-0' && task.providerRound === 1, JSON.stringify(r1));

  // 2) Qwen 页面模块（依赖注入真实页面脚本语义）：登录 in → 参数 → 发送 → 等待 → AttemptResult
  const fState = { model: 'Qwen3.8-Flash', thinking: false, workbench: false };
  const evalIn = async (_ws, expr) => {
    const s = String(expr);
    if (s.includes('__QWEN_LOGIN__')) return JSON.stringify({ loginState: 'in', url: 'https://www.qianwen.com/', hasComposer: true, hasLogin: false, pageReady: true });
    if (s.includes('__QWEN_MODEL_CURRENT__')) return JSON.stringify({ label: fState.model });
    if (s.includes('__QWEN_MODEL_OPEN__')) return JSON.stringify({ ok: true });
    if (s.includes('__QWEN_MODEL_PICK__')) { const m = s.match(/const label = "([^"]+)"/); fState.model = m ? m[1] : fState.model; return JSON.stringify({ ok: true }); }
    if (s.includes('__QWEN_THINKING_READ__')) return JSON.stringify({ exists: true, pressed: fState.thinking, disabled: false });
    if (s.includes('__QWEN_THINKING_CLICK__')) { fState.thinking = !fState.thinking; return JSON.stringify({ ok: true }); }
    if (s.includes('__QWEN_TOAST__')) return JSON.stringify({ toasts: [] });
    if (s.includes('__QWEN_WORKMODE_READ__')) return JSON.stringify({ workbench: fState.workbench, hasChatTab: true, hasGoBtn: true, url: fState.workbench ? 'https://www.qianwen.com/chat/workbench' : 'https://www.qianwen.com/chat/x' });
    if (s.includes('__QWEN_WORKMODE_TASK__')) { fState.workbench = true; return JSON.stringify({ ok: true }); }
    if (s.includes('__QWEN_WORKMODE_CHAT__')) { fState.workbench = false; return JSON.stringify({ ok: true }); }
    if (s.includes('__QWEN_FOCUS__')) return JSON.stringify({ ok: true });
    if (s.includes('__QWEN_SEND__')) return JSON.stringify({ ok: true, sent: true });
    if (s.includes('__QWEN_READ__')) return JSON.stringify({ generating: false, stopped: true, text: 'QWEN-SANDBOX-ANSWER', errorText: '' });
    if (s.includes('__QWEN_NEWCHAT__')) return JSON.stringify({ ok: true, clicked: true });
    return JSON.stringify({ ok: false });
  };
  const sendCommand = async () => ({});
  const qDeps = { evaluate: evalIn, sendCommand, sleep: async () => {} };
  const page = { id: 'q-page', webSocketDebuggerUrl: 'ws://q-page', url: q.QWEN_URL };
  const login = await q.qwenLoginStatus(page, qDeps);
  ok('sandbox-qwen-login-in', login.ok && login.loginState === 'in' && login.pageReady === true && login.pageUrl === 'https://www.qianwen.com/', JSON.stringify(login));
  const sel = await q.qwenApplySelection(page, { model: task.providerModel, thinking: task.providerThinking, workMode: task.providerWorkMode }, qDeps);
  ok('sandbox-qwen-apply-params', sel.ok === true && task.providerThinking === 'off', JSON.stringify({ sel, thinking: task.providerThinking }));
  await q.qwenNewChat(page, qDeps);
  await q.qwenSendPrompt(page, 'sandbox prompt', qDeps);
  const wr = await q.qwenWaitReply(page, { timeoutSec: 2, pollMs: 10 }, qDeps);
  ok('sandbox-qwen-answer', wr.ok && wr.text === 'QWEN-SANDBOX-ANSWER' && wr.stopped === true, JSON.stringify(wr));
  const qapter = adapters.createQwenAdapter({ ...qDeps, sendAttempt: async (attempt) => ({ outcome: 'success', providerId: 'qwen', model: attempt.model, attemptId: attempt.attemptId, epoch: attempt.epoch, result: wr.text }) });
  const sent = await qapter.send({ ...task, prompt: 'sandbox prompt' });
  ok('sandbox-qwen-attempt-result', sent.outcome === 'success' && sent.providerId === 'qwen' && sent.result === 'QWEN-SANDBOX-ANSWER' && sent.epoch === task.epoch && sent.attemptId === task.attemptId, JSON.stringify(sent));
  // fencing: commit allowed only for current epoch+attempt
  const st = pts.buildTaskProviderState(task, { now: T0 });
  const adv = orch.advanceOutcome(st, { outcome: 'success', now: T0 + 2000 });
  ok('sandbox-commit-fencing', adv.action === 'commit' && orch.canCommit(adv.state, { epoch: task.epoch, attemptId: task.attemptId }) === true && orch.canCommit(adv.state, { epoch: task.epoch - 1, attemptId: task.attemptId }) === false, JSON.stringify(adv));

  // 3) Qwen 登录失效（out）→ auth_expired 走 Provider 调度，不当作成功
  const evalOut = async (_ws, expr) => {
    const s = String(expr);
    if (s.includes('__QWEN_LOGIN__')) return JSON.stringify({ loginState: 'out', url: 'https://www.qianwen.com/', hasComposer: false, hasLogin: true, pageReady: false });
    return JSON.stringify({ ok: false });
  };
  const loginOut = await q.qwenLoginStatus(page, { evaluate: evalOut });
  ok('sandbox-qwen-login-out', loginOut.ok === false && loginOut.loginState === 'out' && loginOut.pageReady === false, JSON.stringify(loginOut));
  const authRes = pts.applyTaskProviderOutcome(task, { outcome: 'auth_expired', now: T0 + 3000, payload: {} });
  ok('sandbox-qwen-auth-switch-or-dead', authRes.ok && (authRes.action === 'switch_provider' || authRes.action === 'dead_letter'), JSON.stringify(authRes));

  // 4) 全部 Provider 图+文阻塞 → 返回委托方 SVG → SVG 轮从优先级1重新开始
  let imgTask = {
    taskId: 'sandbox-012-2', agentId: 'a1', kind: 'review', status: 'running', phase: 'claimed',
    providerId: 'glm', providerModel: 'GLM-5.4', providerThinking: '深度', providerWorkMode: 'chat', memoryPolicy: 'fresh',
    providerPlan: built.value, attemptId: 'att-1-0', epoch: 1, revision: 1, files: ['a.png'],
  };
  const b1 = pts.applyTaskProviderOutcome(imgTask, { outcome: 'IMAGE_BLOCKED', now: T0 + 10, payload: { hasImages: true, hasText: true, textPathHealthy: true } });
  imgTask = { ...imgTask, ...b1.patch };
  const b2 = pts.applyTaskProviderOutcome(imgTask, { outcome: 'IMAGE_BLOCKED', now: T0 + 9000, payload: { hasImages: true, hasText: true, textPathHealthy: true } });
  imgTask = { ...imgTask, ...b2.patch };
  ok('sandbox-image-all-block-return-svg', b2.ok && b2.action === 'return_svg' && imgTask.status === 'suspended' && imgTask.pendingAction === 'RENDER_SVG_REDELEGATE' && imgTask.revision === 2, JSON.stringify(b2));
  const red = pts.applySvgRedelegation(imgTask, { now: T0 + 9500 });
  ok('sandbox-svg-round-reset', red.ok && red.patch.status === 'queued' && red.patch.providerId === 'glm' && red.patch.providerModel === 'GLM-5.4' && red.patch.imageModality === 'svg' && red.patch.imageSvgRound === 1 && red.patch.epoch === imgTask.epoch + 1, JSON.stringify(red));

  // 5) 资源默认：不预热、一 Provider 一页池
  ok('sandbox-resource-defaults', def.providers.every((p) => p.pagePolicy.poolSize === 1 && p.pagePolicy.prewarm === false), JSON.stringify(def.providers.map((p) => p.pagePolicy)));
} finally {
  console.log(JSON.stringify({ pass, fail }));
  process.exit(fail ? 1 : 0);
}
