// Author: Ansel · Chen
// 0.12.0 Provider 调度状态机：Provider 优先级切换 / Provider 内模型链降级 / epoch+attemptId fencing /
// IMAGE_BLOCKED（switch_then_svg 等）/ 取消挂起优先 / 有界轮转 / SVG 重新委托重置。
import { failureAction, decideImageBlockAction, imageCooldownKey, isImageBlocked } from './provider-plan.mjs';

function clone(v) { return JSON.parse(JSON.stringify(v)); }

function nextAttemptId(state) {
  state.attemptSeq = Number(state.attemptSeq || 0) + 1;
  return `att-${state.epoch}-${state.attemptSeq}`;
}

export function createAttemptState({ taskId = '', plan, now = Date.now(), hasImages = false, hasText = false, imageModality = 'bitmap' } = {}) {
  const candidates = Array.isArray(plan && plan.candidates) ? clone(plan.candidates) : [];
  const first = candidates[0] || {};
  const state = {
    taskId: String(taskId || ''),
    planVersion: plan && plan.planVersion || 1,
    revision: plan && plan.revision || 1,
    epoch: 1,
    attemptSeq: 0,
    attemptId: '',
    status: 'running',
    candidates,
    currentIndex: 0,
    current: { ...first },
    removedModels: [],
    exhaustedProviders: [],
    providerRound: 0,
    maxProviderRounds: (plan && plan.budget && plan.budget.maxProviderRounds) || 2,
    pageRetry: 0,
    memoryPolicy: (plan && plan.memoryPolicy) || 'fresh',
    imageBlockPolicy: clone((plan && plan.imageBlockPolicy) || { onImageBlock: 'switch_then_svg', imageHealthCooldownMs: 300000, maxSvgRounds: 1, delegatorTimeoutMs: 600000 }),
    imageBlockPolicyByProvider: clone((plan && plan.imageBlockPolicyByProvider) || {}),
    suspendedAt: '',
    hasImages: !!hasImages,
    hasText: !!hasText,
    imageModality: imageModality === 'svg' ? 'svg' : 'bitmap',
    imageSvgRound: 0,
    imageCooldown: {},
    pendingAction: '',
    history: [],
  };
  state.attemptId = nextAttemptId(state);
  state.history.push({ at: new Date(now).toISOString(), event: 'init', epoch: state.epoch, attemptId: state.attemptId, providerId: state.current.providerId, model: state.current.model });
  return state;
}

function candidateKey(c) { return `${c.providerId}:${c.model}`; }

function isCooling(state, candidate, now) {
  if (!state.hasImages) return false;
  const key = imageCooldownKey(candidate.providerId, state.imageModality);
  return Number(state.imageCooldown[key] || 0) > Number(now);
}

function pickSameProviderNext(state, now) {
  const cur = state.current || {};
  for (let i = state.currentIndex + 1; i < state.candidates.length; i++) {
    const c = state.candidates[i];
    if (c.providerId !== cur.providerId) break;
    if (state.removedModels.includes(candidateKey(c))) continue;
    if (isCooling(state, c, now)) continue;
    return i;
  }
  return -1;
}

function pickNextProvider(state, now) {
  const cur = state.current || {};
  for (let i = 0; i < state.candidates.length; i++) {
    const c = state.candidates[i];
    if (c.providerId === cur.providerId) continue;
    if (state.exhaustedProviders.includes(c.providerId)) continue;
    if (state.removedModels.includes(candidateKey(c))) continue;
    if (isCooling(state, c, now)) continue;
    return i;
  }
  return -1;
}

function moveTo(state, index, { now, event, switchProvider = false } = {}) {
  const c = state.candidates[index];
  state.exhaustedProviders = Array.isArray(state.exhaustedProviders) ? state.exhaustedProviders : [];
  if (switchProvider && state.current && state.current.providerId && state.current.providerId !== c.providerId) {
    if (!state.exhaustedProviders.includes(state.current.providerId)) state.exhaustedProviders.push(state.current.providerId);
    state.providerRound = Number(state.providerRound || 0) + 1;
  }
  state.currentIndex = index;
  state.current = { ...c };
  state.epoch = Number(state.epoch || 1) + 1;
  state.attemptId = nextAttemptId(state);
  state.pageRetry = 0;
  state.pendingAction = '';
  state.suspendedAt = '';
  state.status = 'running';
  state.history.push({ at: new Date(now).toISOString(), event: event || 'switch', epoch: state.epoch, attemptId: state.attemptId, providerId: state.current.providerId, model: state.current.model });
}

function dead(state, now, event = 'dead_letter') {
  state.status = 'dead_letter';
  state.pendingAction = '';
  state.history.push({ at: new Date(now).toISOString(), event, epoch: state.epoch, attemptId: state.attemptId });
  return { action: 'dead_letter', state, reason: event };
}

function nextOrDead(state, { now, switchProvider = false } = {}) {
  const nextIdx = switchProvider
    ? pickNextProvider(state, now)
    : (pickSameProviderNext(state, now) >= 0 ? pickSameProviderNext(state, now) : pickNextProvider(state, now));
  if (nextIdx < 0) return null;
  const nextCand = state.candidates[nextIdx];
  const switching = nextCand.providerId !== state.current.providerId;
  if (switching && Number(state.providerRound || 0) >= Number(state.maxProviderRounds || 2)) return null;
  moveTo(state, nextIdx, { now, event: switching ? 'switch_provider' : 'next_model', switchProvider: switching });
  return { action: switching ? 'switch_provider' : 'next_model', state, reason: switching ? 'provider_exhausted' : 'model_exhausted' };
}

export function advanceOutcome(stateIn, { outcome = '', errorCode = '', now = Date.now(), payload = {} } = {}) {
  const state = clone(stateIn);
  const out = String(outcome || '');
  // 0.12.0 复审 P1-1：非 running（suspended/cancelled/dead_letter/committing 等）拒绝一切迟到结果迁移
  if (state.status !== 'running') {
    state.history.push({ at: new Date(now).toISOString(), event: 'ignored_non_running', outcome: out, epoch: state.epoch, attemptId: state.attemptId });
    return { action: 'ignored', reason: 'state-not-running', state };
  }
  if (out === 'success') {
    state.status = 'committing';
    state.history.push({ at: new Date(now).toISOString(), event: 'success', epoch: state.epoch, attemptId: state.attemptId, providerId: state.current.providerId, model: state.current.model });
    return { action: 'commit', state };
  }
  if (out === 'cancelled') {
    state.status = 'cancelled';
    state.history.push({ at: new Date(now).toISOString(), event: 'cancelled', epoch: state.epoch, attemptId: state.attemptId });
    return { action: 'cancelled', state };
  }
  if (out === 'suspended') {
    state.status = 'suspended';
    state.history.push({ at: new Date(now).toISOString(), event: 'suspended', epoch: state.epoch, attemptId: state.attemptId });
    return { action: 'suspended', state };
  }
  if (out === 'IMAGE_BLOCKED') {
    const p = payload || {};
    const trig = isImageBlocked({ hasImages: p.hasImages !== undefined ? p.hasImages : state.hasImages, hasText: p.hasText !== undefined ? p.hasText : state.hasText, outcome: 'IMAGE_BLOCKED', textPathHealthy: p.textPathHealthy !== false });
    if (!trig) {
      // 非图+文条件或纯文字健康不成立：按 blocked 兜底
      const r = nextOrDead(state, { now });
      return r || dead(state, now, 'image_blocked_fallback_exhausted');
    }
    // 0.12.0 复审 P1-6：按当前 Provider 的 imageBlockPolicy 决策（providers[] 级配置）
    const polByProv = (state.imageBlockPolicyByProvider && state.imageBlockPolicyByProvider[state.current.providerId]) || {};
    const polCfg = { ...(state.imageBlockPolicy || {}), ...polByProv };
    const policy = polCfg.onImageBlock || 'switch_then_svg';
    const cooldownMs = Number(polCfg.imageHealthCooldownMs || 300000);
    const key = imageCooldownKey(state.current.providerId, state.imageModality);
    state.imageCooldown[key] = Number(now) + cooldownMs;
    const nextIdx = pickNextProvider(state, now);
    const hasCapableProvider = nextIdx >= 0 && Number(state.providerRound || 0) < Number(state.maxProviderRounds || 2);
    const action = decideImageBlockAction({ policy, hasCapableProvider, svgRound: Number(state.imageSvgRound || 0) });
    if (action === 'switch_provider') {
      moveTo(state, nextIdx, { now, event: 'image_block_switch_provider', switchProvider: true });
      return { action: 'switch_provider', state, reason: 'image_blocked' };
    }
    if (action === 'return_svg') {
      state.status = 'suspended_awaiting_delegator';
      state.revision = Number(state.revision || 1) + 1;
      state.epoch = Number(state.epoch || 1) + 1;
      state.attemptId = nextAttemptId(state);
      state.pendingAction = 'RENDER_SVG_REDELEGATE';
      state.suspendedAt = new Date(now).toISOString();
      state.history.push({ at: new Date(now).toISOString(), event: 'return_svg', epoch: state.epoch, attemptId: state.attemptId, revision: state.revision });
      return { action: 'return_svg', state, pendingAction: 'RENDER_SVG_REDELEGATE' };
    }
    return dead(state, now, 'image_blocked_dead_letter');
  }
  const act = failureAction(out);
  if (act === 'page_lost_retry') {
    if (Number(state.pageRetry || 0) < 1) {
      state.pageRetry = Number(state.pageRetry || 0) + 1;
      state.epoch = Number(state.epoch || 1) + 1;
      state.attemptId = nextAttemptId(state);
      state.history.push({ at: new Date(now).toISOString(), event: 'page_lost_retry', epoch: state.epoch, attemptId: state.attemptId });
      return { action: 'retry_page_lost', state };
    }
    const r = nextOrDead(state, { now });
    return r || dead(state, now, 'page_lost_exhausted');
  }
  if (act === 'remove_model') {
    const k = candidateKey(state.current);
    if (!state.removedModels.includes(k)) state.removedModels.push(k);
    const sameIdx = pickSameProviderNext(state, now);
    if (sameIdx >= 0) {
      moveTo(state, sameIdx, { now, event: 'model_removed' });
      return { action: 'remove_model', state };
    }
    const nextIdx = pickNextProvider(state, now);
    if (nextIdx >= 0 && Number(state.providerRound || 0) < Number(state.maxProviderRounds || 2)) {
      moveTo(state, nextIdx, { now, event: 'model_removed_switch_provider', switchProvider: true });
      return { action: 'remove_model', state };
    }
    return dead(state, now, 'model_removed_exhausted');
  }
  if (act === 'switch_provider') {
    const nextIdx = pickNextProvider(state, now);
    if (nextIdx >= 0 && Number(state.providerRound || 0) < Number(state.maxProviderRounds || 2)) {
      moveTo(state, nextIdx, { now, event: 'auth_switch_provider', switchProvider: true });
      return { action: 'switch_provider', state, reason: 'auth_expired' };
    }
    return dead(state, now, 'auth_switch_exhausted');
  }
  // stall / blocked / bad_output / unknown（及未分类）→ 同 Provider 下一模型，耗尽切 Provider，有界
  const r = nextOrDead(state, { now });
  return r || dead(state, now, 'attempts_exhausted');
}

export function redelegateWithSvg(stateIn, { now = Date.now() } = {}) {
  const state = clone(stateIn);
  if (state.status !== 'suspended_awaiting_delegator' || state.pendingAction !== 'RENDER_SVG_REDELEGATE') return { ok: false, errors: ['not awaiting svg redelegation'], state };
  const polByProv = (state.imageBlockPolicyByProvider && state.imageBlockPolicyByProvider[state.current.providerId]) || {};
  const polCfg = { ...(state.imageBlockPolicy || {}), ...polByProv };
  const maxSvgRounds = Number(polCfg.maxSvgRounds || 1);
  if (Number(state.imageSvgRound || 0) >= maxSvgRounds) return { ok: false, errors: ['maxSvgRounds exceeded'], state };
  if (!Array.isArray(state.candidates) || !state.candidates.length) return { ok: false, errors: ['no candidates'], state };
  state.imageModality = 'svg';
  state.imageSvgRound = Number(state.imageSvgRound || 0) + 1;
  state.imageCooldown = {};
  state.exhaustedProviders = [];
  state.providerRound = 0;
  state.removedModels = [];
  state.currentIndex = 0;
  state.current = { ...state.candidates[0] };
  state.epoch = Number(state.epoch || 1) + 1;
  state.attemptId = nextAttemptId(state);
  state.pageRetry = 0;
  state.pendingAction = '';
  state.suspendedAt = '';
  state.status = 'running';
  state.history.push({ at: new Date(now).toISOString(), event: 'svg_redelegate', epoch: state.epoch, attemptId: state.attemptId, providerId: state.current.providerId, model: state.current.model });
  return { ok: true, errors: [], state };
}

// 0.12.0 复审 P1-2：SVG 委托超时 → dead_letter（由调度器定期扫描 suspended awaiting 任务调用）
export function expireSvgRedelegation(stateIn, { now = Date.now() } = {}) {
  const state = clone(stateIn);
  if (state.status !== 'suspended_awaiting_delegator' || state.pendingAction !== 'RENDER_SVG_REDELEGATE') {
    return { ok: false, action: 'noop', reason: 'not-awaiting-svg-redelegation', state };
  }
  const polByProv = (state.imageBlockPolicyByProvider && state.imageBlockPolicyByProvider[state.current.providerId]) || {};
  const polCfg = { ...(state.imageBlockPolicy || {}), ...polByProv };
  const timeoutMs = Number(polCfg.delegatorTimeoutMs || 600000);
  const since = Date.parse(String(state.suspendedAt || ''));
  if (!Number.isFinite(since) || Number(now) - since < timeoutMs) return { ok: false, action: 'pending', state };
  state.status = 'dead_letter';
  state.pendingAction = '';
  state.suspendedAt = '';
  state.epoch = Number(state.epoch || 1) + 1;
  state.attemptId = nextAttemptId(state);
  state.history.push({ at: new Date(now).toISOString(), event: 'delegator_timeout', errorCode: 'delegator_timeout', epoch: state.epoch, attemptId: state.attemptId });
  return { ok: true, action: 'dead_letter', errorCode: 'delegator_timeout', state };
}

export function canCommit(state, candidate) {
  if (!state || !candidate) return false;
  if (state.status !== 'committing') return false;
  return Number(state.epoch) === Number(candidate.epoch) && String(state.attemptId) === String(candidate.attemptId || '');
}
