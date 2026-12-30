// Author: Ansel · Chen
// 0.12.0 Provider 保存配置、校验、迁移与任务级覆盖解析。
import { getProviderManifest, PROVIDER_MANIFESTS, validateManifestSelection, isModelThinkingSupported } from './provider-manifest.mjs';

const IMAGE_BLOCK_MODES = new Set(['switch_then_svg', 'svg_then_switch', 'switch_only', 'svg_only']);
const MEMORY_MODES = new Set(['fresh', 'sticky']);

export const DEFAULT_IMAGE_BLOCK_POLICY = Object.freeze({
  onImageBlock: 'switch_then_svg',
  imageHealthCooldownMs: 300000,
  maxSvgRounds: 1,
  delegatorTimeoutMs: 600000,
  svgHint: '仅矢量类图片转SVG；照片请压缩或改为文字描述',
  stripImageIfOptional: false,
});

function providerDefaults(providerId, priority, memoryPolicy) {
  const mf = getProviderManifest(providerId);
  return {
    providerId,
    enabled: true,
    priority,
    modelChain: mf.models.map((m) => m.id),
    defaultModel: mf.defaults.model,
    thinking: mf.defaults.thinking,
    workMode: mf.defaults.workMode,
    memoryPolicy,
    allowProviderWebMemory: false,
    budget: { stallTimeoutMs: 60000, attemptTimeoutMs: 300000, maxAttemptsPerProvider: 3, maxProviderRounds: 2 },
    pagePolicy: { poolSize: 1, prewarm: false, idleCloseMs: 300000 },
    imageBlockPolicy: { ...DEFAULT_IMAGE_BLOCK_POLICY },
  };
}

export function buildDefaultProviderConfig({ memoryPolicy = 'fresh' } = {}) {
  return {
    schemaVersion: 1,
    providers: [
      providerDefaults('glm', 1, memoryPolicy),
      providerDefaults('qwen', 2, memoryPolicy),
    ],
  };
}

export function migrateProviderConfig(oldConfig = {}) {
  const base = oldConfig && typeof oldConfig === 'object' ? { ...oldConfig } : {};
  if (!base.providerConfig || !Array.isArray(base.providerConfig.providers)) {
    const legacy = buildDefaultProviderConfig({ memoryPolicy: 'sticky' });
    // 保留旧 GLM 模型/档位映射（如旧配置有 modelTier 等不在此处理，由运行时兼容）
    base.providerConfig = legacy;
  }
  return base;
}

export function validateProviderConfig(config) {
  const errors = [];
  if (!config || typeof config !== 'object') return { ok: false, errors: ['providerConfig must be object'] };
  if (config.schemaVersion !== 1) errors.push('schemaVersion must be 1');
  if (!Array.isArray(config.providers) || config.providers.length === 0) return { ok: false, errors: errors.concat('providers must be non-empty array') };
  const enabled = config.providers.filter((p) => p && p.enabled !== false);
  const priorities = enabled.map((p) => Number(p.priority));
  const sorted = priorities.slice().sort((a, b) => a - b);
  if (priorities.some((n) => !Number.isInteger(n) || n < 1)) errors.push('priority must be positive integer');
  if (new Set(priorities).size !== priorities.length) errors.push('priority must be unique among enabled providers');
  if (prioriesContiguous(sorted) === false) errors.push('priority must be contiguous 1..N among enabled providers');
  for (const p of config.providers) {
    if (!p || typeof p !== 'object') { errors.push('provider entry must be object'); continue; }
    const mf = getProviderManifest(p.providerId);
    if (!mf) { errors.push('unknown providerId: ' + p.providerId); continue; }
    if (!Array.isArray(p.modelChain) || p.modelChain.length === 0) errors.push(p.providerId + ': modelChain must be non-empty');
    else {
      if (new Set(p.modelChain).size !== p.modelChain.length) errors.push(p.providerId + ': modelChain has duplicates');
      for (const m of p.modelChain) if (!mf.models.some((x) => x.id === m)) errors.push(p.providerId + ': modelChain model not in manifest: ' + m);
    }
    if (p.defaultModel !== undefined && !mf.models.some((m) => m.id === p.defaultModel)) errors.push(p.providerId + ': defaultModel not in manifest');
    if (p.thinking !== undefined && !mf.thinking.options.some((o) => o.value === p.thinking)) errors.push(p.providerId + ': thinking not in manifest');
    if (p.workMode !== undefined && !mf.workModes.some((w) => w.value === p.workMode)) errors.push(p.providerId + ': workMode not in manifest');
    if (!MEMORY_MODES.has(p.memoryPolicy)) errors.push(p.providerId + ': memoryPolicy must be fresh|sticky');
    if (typeof p.allowProviderWebMemory !== 'boolean') errors.push(p.providerId + ': allowProviderWebMemory must be boolean');
    const ib = p.imageBlockPolicy || {};
    if (!IMAGE_BLOCK_MODES.has(ib.onImageBlock)) errors.push(p.providerId + ': imageBlockPolicy.onImageBlock invalid');
    if (!Number.isInteger(ib.maxSvgRounds) || ib.maxSvgRounds < 1) errors.push(p.providerId + ': maxSvgRounds must be integer >= 1');
    if (!(Number(ib.imageHealthCooldownMs) > 0)) errors.push(p.providerId + ': imageHealthCooldownMs must be > 0');
    if (!(Number(ib.delegatorTimeoutMs) > 0)) errors.push(p.providerId + ': delegatorTimeoutMs must be > 0');
    if (typeof ib.stripImageIfOptional !== 'boolean') errors.push(p.providerId + ': stripImageIfOptional must be boolean');
    const b = p.budget || {};
    if (!(Number(b.stallTimeoutMs) > 0) || !(Number(b.attemptTimeoutMs) > 0) || !Number.isInteger(b.maxAttemptsPerProvider) || b.maxAttemptsPerProvider < 1 || !Number.isInteger(b.maxProviderRounds) || b.maxProviderRounds < 1) errors.push(p.providerId + ': budget invalid');
  }
  return { ok: errors.length === 0, errors };
}

function prioriesContiguous(sorted) {
  for (let i = 0; i < sorted.length; i++) if (sorted[i] !== i + 1) return false;
  return true;
}

export function normalizeProviderConfig(config) {
  if (!config || !Array.isArray(config.providers)) return { ok: false, errors: ['invalid providerConfig'] };
  const next = { ...config, providers: config.providers.map((p) => ({ ...p })) };
  const enabled = next.providers.filter((p) => p.enabled !== false).sort((a, b) => (Number(a.priority) || 0) - (Number(b.priority) || 0) || String(a.providerId).localeCompare(String(b.providerId)));
  const keep = new Set(enabled.map((p) => p.providerId));
  let prio = 1;
  for (const p of enabled) p.priority = prio++;
  for (const p of next.providers) if (!keep.has(p.providerId)) p.priority = 0;
  next.providers.sort((a, b) => (Number(b.priority) || 0) - (Number(a.priority) || 0) || String(a.providerId).localeCompare(String(b.providerId)));
  const val = validateProviderConfig(next);
  return { ok: val.ok, errors: val.errors, config: next };
}

export function resolveTaskOverrides(providerConfig, overrides = {}) {
  const errors = [];
  const ov = overrides && typeof overrides === 'object' ? overrides : {};
  const providers = Array.isArray(providerConfig && providerConfig.providers) ? providerConfig.providers.filter((p) => p && p.enabled !== false) : [];
  let chosen = null;
  if (ov.providerId) {
    chosen = providers.find((p) => p.providerId === ov.providerId) || null;
    if (!chosen) errors.push('provider not enabled/exists: ' + ov.providerId);
    else {
      const mf = getProviderManifest(chosen.providerId);
      if (ov.model && !chosen.modelChain.includes(ov.model)) errors.push('model not in provider modelChain: ' + ov.model);
      if (ov.thinking !== undefined && !mf.thinking.options.some((o) => o.value === ov.thinking)) errors.push('thinking not in manifest: ' + ov.thinking);
      if (ov.model && ov.thinking !== undefined && !isModelThinkingSupported(chosen.providerId, ov.model, ov.thinking)) errors.push(chosen.providerId + ': model ' + ov.model + ' 不支持 thinking=' + ov.thinking);
      if (ov.workMode !== undefined && !mf.workModes.some((w) => w.value === ov.workMode)) errors.push('workMode not in manifest: ' + ov.workMode);
    }
  }
  if (ov.memoryPolicy !== undefined && !MEMORY_MODES.has(ov.memoryPolicy)) errors.push('memoryPolicy must be fresh|sticky');
  if (ov.model && !ov.providerId) {
    // 未指定 providerId 时在所有启用 Provider 中查找含该模型的第一个
    chosen = providers.find((p) => Array.isArray(p.modelChain) && p.modelChain.includes(ov.model)) || null;
    if (!chosen) errors.push('model not found in enabled providers: ' + ov.model);
  }
  if (errors.length) return { ok: false, errors };
  const value = {
    providerId: ov.providerId || (chosen ? chosen.providerId : undefined),
    model: ov.model,
    thinking: ov.thinking,
    workMode: ov.workMode,
    memoryPolicy: ov.memoryPolicy,
  };
  return { ok: true, errors: [], value };
}
