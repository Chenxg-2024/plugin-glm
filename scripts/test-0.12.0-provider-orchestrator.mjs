// Author: Ansel · Chen
// 0.12.0 Provider 调度状态机（优先级/模型链/epoch/attemptId/图片阻塞/取消/回切）tests
import * as cfg from './lib/provider-config.mjs';
import * as plan from './lib/provider-plan.mjs';
import * as orch from './lib/provider-orchestrator.mjs';

let pass = 0, fail = 0;
const ok = (n, c, x = '') => { if (c) { pass++; console.log('PASS ' + n); } else { fail++; console.log('FAIL ' + n + ' :: ' + String(x).slice(0, 700)); } };
const def = cfg.buildDefaultProviderConfig();
// 0.12.0 复审 P1-3：fresh 下 Qwen webMemory 不可控需 allowProviderWebMemory=true 才进入候选链
def.providers.find((p) => p.providerId === 'qwen').allowProviderWebMemory = true;
const built = plan.buildExecutionPlan(def, { taskOverrides: {} });
const T0 = Date.parse('2026-12-30T00:00:00Z');
try {
  const s0 = orch.createAttemptState({ taskId: 't-o1', plan: built.value, now: T0 });
  ok('init-priority', s0.status === 'running' && s0.current.providerId === 'glm' && s0.current.model === 'GLM-5.4' && s0.epoch === 1 && /^att-/.test(s0.attemptId), JSON.stringify(s0));
  const okStep = orch.advanceOutcome(s0, { outcome: 'success', now: T0 + 1000 });
  ok('success-committing-fencing', okStep.action === 'commit' && okStep.state.status === 'committing' && orch.canCommit(okStep.state, { epoch: s0.epoch, attemptId: s0.attemptId }) === true && orch.canCommit(okStep.state, { epoch: s0.epoch, attemptId: 'old-att' }) === false && orch.canCommit(okStep.state, { epoch: s0.epoch - 1, attemptId: s0.attemptId }) === false, JSON.stringify(okStep));
  const stall1 = orch.advanceOutcome(s0, { outcome: 'stall', now: T0 + 1000 });
  ok('stall-in-provider-model', stall1.action === 'next_model' && stall1.state.current.providerId === 'glm' && stall1.state.current.model === 'GLM-5.3' && stall1.state.epoch === 2 && stall1.state.attemptId !== s0.attemptId, JSON.stringify(stall1));
  const stall2 = orch.advanceOutcome(stall1.state, { outcome: 'blocked', now: T0 + 2000 });
  const stall3 = orch.advanceOutcome(stall2.state, { outcome: 'unknown', now: T0 + 3000 });
  ok('glm-chain-exhausted-switch-qwen', stall2.action === 'next_model' && stall2.state.current.model === 'GLM-5.3-flash' && stall3.action === 'switch_provider' && stall3.state.current.providerId === 'qwen' && stall3.state.current.model === 'qwen-3.8-flash' && stall3.state.epoch === 4 && stall3.state.providerRound === 1, JSON.stringify(stall3));

  const s1 = orch.createAttemptState({ taskId: 't-o2', plan: built.value, now: T0 });
  const auth = orch.advanceOutcome(s1, { outcome: 'auth_expired', now: T0 + 100 });
  ok('auth-switch-provider', auth.action === 'switch_provider' && auth.state.current.providerId === 'qwen' && auth.state.current.model === 'qwen-3.8-flash', JSON.stringify(auth));
  const page1 = orch.advanceOutcome(s1, { outcome: 'page_lost', now: T0 + 100 });
  const page2 = orch.advanceOutcome(page1.state, { outcome: 'page_lost', now: T0 + 200 });
  ok('page-lost-one-retry', page1.action === 'retry_page_lost' && page1.state.current.model === 'GLM-5.4' && page1.state.epoch === 2 && page2.action === 'next_model' && page2.state.current.model === 'GLM-5.3', JSON.stringify({ page1, page2 }));
  const mu = orch.advanceOutcome(s1, { outcome: 'model_unavailable', now: T0 + 100 });
  ok('model-unavailable-remove', mu.action === 'remove_model' && mu.state.current.model === 'GLM-5.3' && mu.state.removedModels.includes('glm:GLM-5.4'), JSON.stringify(mu));
  const cx = orch.advanceOutcome(s1, { outcome: 'cancelled', now: T0 + 100 });
  const sx = orch.advanceOutcome(s1, { outcome: 'suspended', now: T0 + 100 });
  ok('cancel-suspend-no-switch', cx.action === 'cancelled' && cx.state.status === 'cancelled' && sx.action === 'suspended' && sx.state.status === 'suspended', JSON.stringify({ cx, sx }));

  // image blocked: switch provider first; all providers blocked -> suspend awaiting delegator; svg round resets cooldown from priority 1
  const img0 = orch.createAttemptState({ taskId: 't-o3', plan: built.value, now: T0, hasImages: true, hasText: true, imageModality: 'bitmap' });
  const img1 = orch.advanceOutcome(img0, { outcome: 'IMAGE_BLOCKED', now: T0 + 100, payload: { hasImages: true, hasText: true, textPathHealthy: true } });
  ok('image-block-switch-provider', img1.action === 'switch_provider' && img1.state.current.providerId === 'qwen' && img1.state.current.model === 'qwen-3.8-flash' && img1.state.imageCooldown[plan.imageCooldownKey('glm', 'bitmap')] === T0 + 100 + 300000, JSON.stringify(img1));
  const img2 = orch.advanceOutcome(img1.state, { outcome: 'IMAGE_BLOCKED', now: T0 + 200, payload: { hasImages: true, hasText: true, textPathHealthy: true } });
  ok('image-block-all-suspend-svg', img2.action === 'return_svg' && img2.state.status === 'suspended_awaiting_delegator' && img2.state.revision === 2 && img2.state.epoch === 3 && img2.state.pendingAction === 'RENDER_SVG_REDELEGATE', JSON.stringify(img2));
  const img3 = orch.redelegateWithSvg(img2.state, { now: T0 + 300 });
  ok('image-svg-round-reset', img3.ok === true && img3.state.status === 'running' && img3.state.current.providerId === 'glm' && img3.state.current.model === 'GLM-5.4' && img3.state.imageModality === 'svg' && img3.state.imageSvgRound === 1 && !img3.state.imageCooldown[plan.imageCooldownKey('glm', 'bitmap')] && img3.state.epoch === 4, JSON.stringify(img3));
  const img4 = orch.advanceOutcome(img3.state, { outcome: 'IMAGE_BLOCKED', now: T0 + 400, payload: { hasImages: true, hasText: true, textPathHealthy: true } });
  ok('image-block-svg-again-switch-or-dead', img4.action === 'switch_provider' && img4.state.current.providerId === 'qwen', JSON.stringify(img4));
  const img5 = orch.advanceOutcome(img4.state, { outcome: 'IMAGE_BLOCKED', now: T0 + 500, payload: { hasImages: true, hasText: true, textPathHealthy: true } });
  ok('image-block-svg-exhausted-dead', img5.action === 'dead_letter' && img5.state.status === 'dead_letter', JSON.stringify(img5));

  // rounds bounded: maxProviderRounds=1 -> second provider exhausted -> dead_letter
  const cfgSmall = cfg.buildDefaultProviderConfig();
  cfgSmall.providers.forEach((p) => { p.budget.maxProviderRounds = 1; });
  cfgSmall.providers.find((p) => p.providerId === 'qwen').allowProviderWebMemory = true;
  const planSmall = plan.buildExecutionPlan(cfgSmall, { taskOverrides: {} });
  let st = orch.createAttemptState({ taskId: 't-o4', plan: planSmall.value, now: T0 });
  // exhaust glm models
  for (let i = 0; i < 3; i++) st = orch.advanceOutcome(st, { outcome: 'stall', now: T0 + i }).state;
  ok('round-switch-qwen', st.current.providerId === 'qwen' && st.providerRound === 1, JSON.stringify(st));
  st = orch.advanceOutcome(st, { outcome: 'stall', now: T0 + 10 }).state;
  st = orch.advanceOutcome(st, { outcome: 'stall', now: T0 + 11 }).state;
  ok('round-limit-dead', st.status === 'dead_letter', JSON.stringify(st));

  // 0.12.0 复审 P1-1：非 running 状态拒绝迟到结果
  const guard = orch.advanceOutcome(img2.state, { outcome: 'stall', now: T0 + 250 });
  ok('non-running-ignored', guard.action === 'ignored' && guard.state.status === 'suspended_awaiting_delegator' && guard.state.epoch === img2.state.epoch, JSON.stringify(guard));
  const guard2 = orch.advanceOutcome(img5.state, { outcome: 'cancelled', now: T0 + 600 });
  ok('dead-letter-ignored', guard2.action === 'ignored' && guard2.state.status === 'dead_letter', JSON.stringify(guard2));

  // 0.12.0 复审 P1-2：SVG 委托超时 → dead_letter / delegator_timeout
  const notYet = orch.expireSvgRedelegation(img2.state, { now: T0 + 200 + 600000 - 1 });
  ok('delegator-timeout-not-yet', notYet.ok === false && notYet.action === 'pending', JSON.stringify(notYet));
  const expired = orch.expireSvgRedelegation(img2.state, { now: T0 + 200 + 600000 });
  ok('delegator-timeout-dead-letter', expired.ok === true && expired.action === 'dead_letter' && expired.errorCode === 'delegator_timeout' && expired.state.status === 'dead_letter' && expired.state.epoch === img2.state.epoch + 1, JSON.stringify(expired));

  // 0.12.0 复审 P1-6：按当前 Provider 的 imageBlockPolicy 决策（GLM=switch_only、Qwen=switch_then_svg）
  const cfgProvPol = JSON.parse(JSON.stringify(def));
  cfgProvPol.providers.find((p) => p.providerId === 'glm').imageBlockPolicy.onImageBlock = 'switch_only';
  cfgProvPol.providers.find((p) => p.providerId === 'qwen').imageBlockPolicy.onImageBlock = 'switch_then_svg';
  const planProvPol = plan.buildExecutionPlan(cfgProvPol, { taskOverrides: {} });
  const pps0 = orch.createAttemptState({ taskId: 't-o5', plan: planProvPol.value, now: T0, hasImages: true, hasText: true });
  const pps1 = orch.advanceOutcome(pps0, { outcome: 'IMAGE_BLOCKED', now: T0 + 10, payload: { hasImages: true, hasText: true, textPathHealthy: true } });
  const pps2 = orch.advanceOutcome(pps1.state, { outcome: 'IMAGE_BLOCKED', now: T0 + 20, payload: { hasImages: true, hasText: true, textPathHealthy: true } });
  ok('per-provider-image-block-policy', pps1.action === 'switch_provider' && pps1.state.current.providerId === 'qwen' && pps2.action === 'return_svg' && pps2.state.status === 'suspended_awaiting_delegator', JSON.stringify({ pps1, pps2 }));
} finally {
  console.log(JSON.stringify({ pass, fail }));
  process.exit(fail ? 1 : 0);
}
