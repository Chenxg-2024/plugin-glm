// Author: Ansel · Chen
// 0.12.0 任务状态 ↔ Provider 调度状态机桥接：把任务字段恢复为 orchestrator state，输出可 updateTask 的 patch。
import { createAttemptState, advanceOutcome, redelegateWithSvg, expireSvgRedelegation } from './provider-orchestrator.mjs';

function clone(v) { return JSON.parse(JSON.stringify(v)); }

export function buildTaskProviderState(task = {}, { now = Date.now() } = {}) {
  const plan = task && task.providerPlan;
  if (!plan || !Array.isArray(plan.candidates) || !plan.candidates.length) return null;
  const hasImages = Array.isArray(task.files) && task.files.length > 0 || task.hasImages === true || (Array.isArray(task.requestFiles) && task.requestFiles.length > 0);
  const st = createAttemptState({
    taskId: String(task.taskId || ''),
    plan,
    now,
    hasImages,
    hasText: task.hasText !== false,
    imageModality: task.imageModality === 'svg' ? 'svg' : 'bitmap',
  });
  const idx = plan.candidates.findIndex((c) => c.providerId === String(task.providerId || '') && c.model === String(task.providerModel || ''));
  if (idx >= 0) {
    st.currentIndex = idx;
    st.current = clone(plan.candidates[idx]);
  }
  st.revision = Number(task.revision || plan.revision || 1);
  st.epoch = Math.max(1, Number(task.epoch || 1));
  st.attemptId = String(task.attemptId || st.attemptId);
  st.providerRound = Number(task.providerRound || 0);
  st.exhaustedProviders = Array.isArray(task.exhaustedProviders) ? task.exhaustedProviders.slice() : [];
  st.removedModels = Array.isArray(task.removedModels) ? task.removedModels.slice() : [];
  st.imageCooldown = task.imageCooldown && typeof task.imageCooldown === 'object' ? clone(task.imageCooldown) : {};
  st.imageSvgRound = Number(task.imageSvgRound || 0);
  st.imageModality = task.imageModality === 'svg' ? 'svg' : 'bitmap';
  st.imageBlockPolicy = { ...(st.imageBlockPolicy || {}), ...(task.imageBlockPolicy || plan.imageBlockPolicy || {}) };
  st.imageBlockPolicyByProvider = plan.imageBlockPolicyByProvider && typeof plan.imageBlockPolicyByProvider === 'object' ? clone(plan.imageBlockPolicyByProvider) : clone(st.imageBlockPolicyByProvider || {});
  st.maxProviderRounds = Number((plan.budget && plan.budget.maxProviderRounds) || st.maxProviderRounds || 2);
  st.memoryPolicy = String(task.memoryPolicy || plan.memoryPolicy || st.memoryPolicy || 'sticky');
  st.suspendedAt = String(task.suspendedAt || '');
  st.pendingAction = String(task.pendingAction || '');
  // 任务 status（queued/running/retrying）映射回状态机 running；终态/挂起保持对应态（复审 P1-1 守卫依赖此映射）
  const tStatus = String(task.status || '');
  const awaitingSvg = task.pendingAction === 'RENDER_SVG_REDELEGATE' || task.suspendReason === 'IMAGE_BLOCKED';
  st.status = awaitingSvg
    ? 'suspended_awaiting_delegator'
    : (['canceled', 'cancelled'].includes(tStatus) ? 'cancelled'
      : (tStatus === 'failed' ? 'dead_letter'
        : (tStatus === 'suspended' ? 'suspended' : 'running')));
  if (Array.isArray(task.providerHistory) && task.providerHistory.length) st.history = task.providerHistory.slice(-20);
  return st;
}

function basePatchFromState(state) {
  const c = state.current || {};
  return {
    providerId: String(c.providerId || ''),
    providerModel: String(c.model || ''),
    providerThinking: String(c.thinking || ''),
    providerWorkMode: String(c.workMode || ''),
    memoryPolicy: String(state.memoryPolicy || 'fresh'),
    attemptId: String(state.attemptId || ''),
    epoch: Number(state.epoch || 1),
    revision: Number(state.revision || 1),
    providerRound: Number(state.providerRound || 0),
    exhaustedProviders: Array.isArray(state.exhaustedProviders) ? state.exhaustedProviders.slice() : [],
    removedModels: Array.isArray(state.removedModels) ? state.removedModels.slice() : [],
    imageCooldown: clone(state.imageCooldown || {}),
    imageSvgRound: Number(state.imageSvgRound || 0),
    imageModality: String(state.imageModality || 'bitmap'),
    pendingAction: String(state.pendingAction || ''),
    suspendedAt: String(state.suspendedAt || ''),
    providerHistory: Array.isArray(state.history) ? state.history.slice(-20) : [],
    imageBlockPolicy: clone(state.imageBlockPolicy || {}),
  };
}

export function applyTaskProviderOutcome(task, { outcome = '', errorCode = '', now = Date.now(), payload = {}, result = null } = {}) {
  const st = buildTaskProviderState(task, { now });
  if (!st) return { ok: false, reason: 'no-provider-plan' };
  // 0.12.0 复审 P1-1：结果必须携带匹配的 epoch+attemptId，旧/迟到结果一律丢弃
  if (result && (result.epoch !== undefined || result.attemptId !== undefined)) {
    const sameEpoch = Number(result.epoch) === Number(st.epoch);
    const sameAttempt = String(result.attemptId || '') === String(st.attemptId || '');
    if (!sameEpoch || !sameAttempt) {
      return { ok: false, reason: 'stale_attempt', expected: { epoch: st.epoch, attemptId: st.attemptId }, got: { epoch: result.epoch, attemptId: result.attemptId } };
    }
  }
  const prevEpoch = st.epoch;
  const prevAttemptId = st.attemptId;
  const res = advanceOutcome(st, { outcome, errorCode, now, payload });
  if (res.action === 'ignored') return { ok: false, reason: res.reason || 'state-not-running', state: res.state };
  const patch = basePatchFromState(res.state);
  const action = res.action;
  if (action === 'return_svg') {
    patch.status = 'suspended';
    patch.phase = 'suspended';
    patch.suspendReason = 'IMAGE_BLOCKED';
    patch.errorCode = 'IMAGE_BLOCKED';
    patch.pendingAction = 'RENDER_SVG_REDELEGATE';
    patch.nextAction = '图+文服务器阻塞且所有图片 Provider 已尝试：请委托方将图片用 SVG 渲染后重新委托（RENDER_SVG_REDELEGATE）；照片/复杂截图请压缩或改文字描述';
  } else if (action === 'cancelled') {
    patch.status = 'canceled';
    patch.phase = 'canceled';
    patch.reason = 'provider-cancelled';
  } else if (action === 'suspended') {
    patch.status = 'suspended';
    patch.phase = 'suspended';
    patch.reason = String(task.reason || 'suspended');
  } else if (action === 'dead_letter') {
    patch.status = 'failed';
    patch.phase = 'failed';
    patch.errorCode = 'provider-exhausted';
    patch.error = String(res.reason || 'all provider candidates exhausted');
    patch.nextAction = 'Provider/模型候选已耗尽或图片阻塞达到上限；请检查日志或重新委托';
  } else if (action === 'next_model' || action === 'switch_provider' || action === 'retry_page_lost' || action === 'remove_model' || action === 'image_block_switch_provider') {
    patch.status = 'queued';
    patch.phase = 'queued';
    patch.reason = 'provider-' + action;
    patch.errorCode = '';
    patch.error = '';
    patch.eligibleAt = new Date(now).toISOString();
  } else if (action === 'commit') {
    patch.pendingAction = '';
  }
  return { ok: true, action, patch, state: res.state, previous: { epoch: prevEpoch, attemptId: prevAttemptId } };
}

// 0.12.0 复审 P1-2：SVG 委托超时 → dead_letter（delegator_timeout）
export function expireSvgTask(task, { now = Date.now() } = {}) {
  const st = buildTaskProviderState(task, { now });
  if (!st) return { ok: false, reason: 'no-provider-plan' };
  const res = expireSvgRedelegation(st, { now });
  if (!res.ok) return { ok: false, reason: res.reason || res.action };
  const patch = basePatchFromState(res.state);
  patch.status = 'failed';
  patch.phase = 'failed';
  patch.errorCode = 'delegator_timeout';
  patch.error = '委托方 SVG 重委托超时（delegatorTimeoutMs）';
  patch.pendingAction = '';
  patch.nextAction = 'SVG 重委托超时：任务已终止；请确认 SVG 图片后重新委托';
  return { ok: true, action: 'dead_letter', errorCode: 'delegator_timeout', patch, state: res.state };
}

export function applySvgRedelegation(task, { now = Date.now() } = {}) {
  const st = buildTaskProviderState(task, { now });
  if (!st) return { ok: false, error: 'no-provider-plan' };
  const res = redelegateWithSvg(st, { now });
  if (!res.ok) return { ok: false, error: (res.errors || []).join('; ') };
  const patch = basePatchFromState(res.state);
  patch.status = 'queued';
  patch.phase = 'queued';
  patch.reason = 'svg-redelegate';
  patch.errorCode = '';
  patch.error = '';
  patch.pendingAction = '';
  patch.imageCooldown = {};
  patch.eligibleAt = new Date(now).toISOString();
  return { ok: true, patch, state: res.state };
}
