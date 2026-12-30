// Author: Ansel · Chen
// 0.12.0 Provider 运行时桥接：保存配置迁移/有效配置/执行计划解析（供 server-tools/task-store 接入）。
import { buildDefaultProviderConfig, migrateProviderConfig, validateProviderConfig } from './provider-config.mjs';
import { buildExecutionPlan } from './provider-plan.mjs';

export function effectiveProviderConfig(rawConfig = {}) {
  const cfg = rawConfig && typeof rawConfig === 'object' ? rawConfig : {};
  const hasProvider = cfg.providerConfig && Array.isArray(cfg.providerConfig.providers) && cfg.providerConfig.providers.length > 0;
  const merged = migrateProviderConfig(cfg);
  const providerConfig = merged.providerConfig || buildDefaultProviderConfig({ memoryPolicy: 'sticky' });
  return { migrated: !hasProvider, providerConfig, config: merged };
}

export function validateEffectiveProviderConfig(providerConfig) {
  return validateProviderConfig(providerConfig);
}

export function resolveExecutionPlan(rawConfig = {}, { taskOverrides = {}, hasImages = false } = {}) {
  const eff = effectiveProviderConfig(rawConfig);
  const val = validateProviderConfig(eff.providerConfig);
  if (!val.ok) return { ok: false, errors: val.errors, providerConfig: eff.providerConfig };
  const built = buildExecutionPlan(eff.providerConfig, { taskOverrides, hasImages });
  if (!built.ok) return { ok: false, errors: built.errors, providerConfig: eff.providerConfig };
  const first = built.value.candidates[0] || {};
  return {
    ok: true,
    errors: [],
    providerConfig: eff.providerConfig,
    migrated: eff.migrated,
    plan: built.value,
    profile: {
      providerId: first.providerId || '',
      model: first.model || '',
      thinking: first.thinking || '',
      workMode: first.workMode || '',
      memoryPolicy: built.value.memoryPolicy || 'fresh',
    },
  };
}
