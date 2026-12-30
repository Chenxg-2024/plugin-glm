// Author: Ansel · Chen
// 0.12.0 Provider 调度策略纯函数：执行计划、失败分类、图片阻塞策略、fencing 与缓存画像。
import { getProviderManifest, isModelThinkingSupported, clampThinkingForModel } from './provider-manifest.mjs';
import { validateProviderConfig, resolveTaskOverrides, DEFAULT_IMAGE_BLOCK_POLICY } from './provider-config.mjs';

export function buildExecutionPlan(providerConfig, { taskOverrides = {}, hasImages = false } = {}) {
  const val = validateProviderConfig(providerConfig);
  if (!val.ok) return { ok: false, errors: val.errors };
  const ovRes = resolveTaskOverrides(providerConfig, taskOverrides);
  if (!ovRes.ok) return { ok: false, errors: ovRes.errors };
  const ov = ovRes.value;
  const enabled = providerConfig.providers.filter((p) => p && p.enabled !== false).sort((a, b) => a.priority - b.priority);
  const candidates = [];
  const skipped = [];
  // 0.12.0 复审 P1-3/P1-4：Provider 能力过滤（图片能力、fresh 下不可控 webMemory 需显式 allowProviderWebMemory 放行）
  const providerEligible = (p, memoryPolicy) => {
    const mf = getProviderManifest(p.providerId);
    if (hasImages && mf && mf.image && mf.image.upload !== true) { skipped.push({ providerId: p.providerId, reason: 'image-upload-unsupported' }); return false; }
    const wm = mf && mf.webMemory;
    if (wm && wm.crossSession === true && wm.toggleSupported !== true && memoryPolicy === 'fresh' && p.allowProviderWebMemory !== true) {
      skipped.push({ providerId: p.providerId, reason: 'web-memory-uncontrolled' });
      return false;
    }
    return true;
  };
  const pushProvider = (p, onlyModel, onlyThinking, onlyWorkMode, memoryPolicy) => {
    const mf = getProviderManifest(p.providerId);
    const effMemory = memoryPolicy || p.memoryPolicy;
    if (!providerEligible(p, effMemory)) return;
    const webMemoryUncontrolled = !!(mf && mf.webMemory && mf.webMemory.crossSession === true && mf.webMemory.toggleSupported !== true && effMemory === 'fresh');
    const chain = onlyModel ? [onlyModel] : p.modelChain;
    for (const model of chain) {
      const requestedThinking = onlyThinking !== undefined ? onlyThinking : p.thinking;
      const thinkingClamped = !isModelThinkingSupported(p.providerId, model, requestedThinking);
      const thinking = thinkingClamped ? clampThinkingForModel(p.providerId, model, requestedThinking) : requestedThinking;
      candidates.push({
        providerId: p.providerId,
        model,
        thinking,
        thinkingClamped,
        workMode: onlyWorkMode !== undefined ? onlyWorkMode : p.workMode,
        memoryPolicy: effMemory,
        webMemoryUncontrolled,
        webMemoryStatus: webMemoryUncontrolled ? 'on-uncontrolled' : 'controlled',
        attemptIndex: candidates.length,
        deadline: { stallTimeoutMs: p.budget.stallTimeoutMs, totalMs: p.budget.attemptTimeoutMs },
      });
    }
  };
  if (ov.providerId || ov.model) {
    const p = ov.providerId ? enabled.find((x) => x.providerId === ov.providerId) : enabled.find((x) => x.modelChain.includes(ov.model));
    if (!p) return { ok: false, errors: ['no candidate provider for overrides'] };
    pushProvider(p, ov.model, ov.thinking, ov.workMode, ov.memoryPolicy || p.memoryPolicy);
  } else if (ov.thinking !== undefined || ov.workMode !== undefined || ov.memoryPolicy !== undefined) {
    const p0 = enabled[0];
    for (const p of enabled) pushProvider(p, null, ov.thinking !== undefined ? ov.thinking : p.thinking, ov.workMode !== undefined ? ov.workMode : p.workMode, ov.memoryPolicy || p.memoryPolicy);
  } else {
    for (const p of enabled) pushProvider(p, null, undefined, undefined, p.memoryPolicy);
  }
  if (!candidates.length) {
    const reasons = skipped.map((s) => `${s.providerId}:${s.reason}`).join('; ');
    return { ok: false, errors: ['no eligible provider candidates' + (reasons ? ' (' + reasons + ')' : '')], skipped };
  }
  const firstProvider = enabled[0];
  const firstCfg = firstProvider || {};
  const imageBlockPolicy = { ...DEFAULT_IMAGE_BLOCK_POLICY, ...(firstCfg.imageBlockPolicy || {}) };
  return {
    ok: true,
    errors: [],
    value: {
      planVersion: 1,
      revision: 1,
      candidates,
      memoryPolicy: ov.memoryPolicy || (candidates[0] && candidates[0].memoryPolicy) || 'fresh',
      imageBlockPolicy,
      budget: {
        maxProviderRounds: firstCfg.budget ? firstCfg.budget.maxProviderRounds : 2,
        maxAttemptsPerProvider: firstCfg.budget ? firstCfg.budget.maxAttemptsPerProvider : 3,
      },
      imageBlockPolicyByProvider: Object.fromEntries(providerConfig.providers.map((p) => [p.providerId, { ...DEFAULT_IMAGE_BLOCK_POLICY, ...(p.imageBlockPolicy || {}) }])),
      skippedProviders: skipped,
    },
  };
}

export function isImageBlocked({ hasImages, hasText, outcome, textPathHealthy } = {}) {
  return !!(hasImages === true && hasText === true && outcome === 'IMAGE_BLOCKED' && textPathHealthy !== false);
}

export function decideImageBlockAction({ policy = 'switch_then_svg', hasCapableProvider = false, svgRound = 0 } = {}) {
  const p = String(policy || 'switch_then_svg');
  if (p === 'svg_only') return svgRound >= 1 ? 'dead_letter' : 'return_svg';
  if (p === 'svg_then_switch') return svgRound >= 1 ? (hasCapableProvider ? 'switch_provider' : 'dead_letter') : 'return_svg';
  if (p === 'switch_only') return hasCapableProvider ? 'switch_provider' : 'dead_letter';
  // switch_then_svg (default)
  if (hasCapableProvider) return 'switch_provider';
  return svgRound >= 1 ? 'dead_letter' : 'return_svg';
}

export function imageCooldownKey(providerId, modality) {
  return `${String(providerId || '')}::${String(modality || 'bitmap')}`;
}

export function canCommitAttempt(current, candidate) {
  if (!current || !candidate) return false;
  return Number(current.epoch) === Number(candidate.epoch) && String(current.attemptId || '') === String(candidate.attemptId || '');
}

export function cacheProfileKey({ providerId, model, thinking, workMode, memoryPolicy } = {}) {
  return JSON.stringify([String(providerId || ''), String(model || ''), String(thinking || ''), String(workMode || ''), String(memoryPolicy || '')]);
}

export function failureAction(outcome) {
  const map = {
    stall: 'in_provider_model',
    blocked: 'in_provider_model',
    bad_output: 'in_provider_model',
    unknown: 'in_provider_blocked',
    page_lost: 'page_lost_retry',
    auth_expired: 'switch_provider',
    model_unavailable: 'remove_model',
    IMAGE_BLOCKED: 'image_blocked',
    cancelled: 'cancel',
    suspended: 'suspend',
  };
  return map[String(outcome || '')] || 'in_provider_blocked';
}
