// Author: Ansel · Chen
// 0.12.0 Provider manifest / config / plan / image-block / memory / fencing tests (TDD)
import * as manifest from './lib/provider-manifest.mjs';
import * as cfg from './lib/provider-config.mjs';
import * as plan from './lib/provider-plan.mjs';
import * as runtime from './lib/provider-runtime.mjs';
import * as store from './lib/task-store.mjs';
import { TOOLS } from './lib/server-tools.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

let pass = 0, fail = 0;
const ok = (n, c, x = '') => { if (c) { pass++; console.log('PASS ' + n); } else { fail++; console.log('FAIL ' + n + ' :: ' + String(x).slice(0, 700)); } };

try {
  const glm = manifest.getProviderManifest('glm');
  ok('glm-manifest', glm && glm.pageUrl === 'https://chatglm.cn/' && ['GLM-5.4', 'GLM-5.3', 'GLM-5.3-flash'].every((m) => glm.models.some((x) => x.id === m)) && ['快速', '深度', '极致'].every((t) => glm.thinking.options.some((x) => x.label === t)) && glm.workModes.some((w) => w.label === '对话模式') && glm.workModes.some((w) => w.label === '任务模式') && glm.defaults.workMode === 'chat' && manifest.isModelThinkingSupported('glm', 'GLM-5.4', '深度') === true && manifest.isModelThinkingSupported('glm', 'GLM-5.4', '快速') === false && manifest.clampThinkingForModel('glm', 'GLM-5.4', '快速') === '深度', JSON.stringify(glm));
  const qwen = manifest.getProviderManifest('qwen');
  ok('qwen-manifest', qwen && qwen.pageUrl === 'https://www.qianwen.com/' && ['qwen-3.8-flash', 'qwen-快速'].every((m) => qwen.models.some((x) => x.id === m)) && qwen.thinking.options.some((x) => x.value === 'on') && qwen.thinking.options.some((x) => x.value === 'off') && qwen.workModes.some((w) => w.label === '千问go') && qwen.defaults.model === 'qwen-3.8-flash' && qwen.defaults.thinking === 'off' && qwen.defaults.workMode === 'chat' && qwen.webMemory && qwen.webMemory.crossSession === true && qwen.webMemory.toggleSupported === false && qwen.webMemory.detectable === false && qwen.image && qwen.image.upload === false && manifest.isModelThinkingSupported('qwen', 'qwen-3.8-flash', 'on') === false && manifest.isModelThinkingSupported('qwen', 'qwen-3.8-flash', 'off') === true && manifest.isModelThinkingSupported('qwen', 'qwen-快速', 'on') === true, JSON.stringify(qwen));
  ok('selection-validate', manifest.validateManifestSelection('glm', { model: 'GLM-5.4', thinking: '深度', workMode: 'chat' }).ok === true && manifest.validateManifestSelection('qwen', { model: 'qwen-快速', thinking: 'off', workMode: 'task' }).ok === true && manifest.validateManifestSelection('glm', { model: 'nope', thinking: '深度', workMode: 'chat' }).ok === false && manifest.validateManifestSelection('qwen', { model: 'qwen-快速', thinking: 'bad', workMode: 'chat' }).ok === false);

  const def = cfg.buildDefaultProviderConfig();
  ok('default-config', def.schemaVersion === 1 && def.providers.length === 2 && def.providers[0].providerId === 'glm' && def.providers[0].priority === 1 && def.providers[1].providerId === 'qwen' && def.providers[1].priority === 2 && def.providers.every((p) => p.memoryPolicy === 'fresh') && def.providers.every((p) => p.imageBlockPolicy.onImageBlock === 'switch_then_svg' && p.imageBlockPolicy.maxSvgRounds === 1), JSON.stringify(def));
  ok('validate-default', cfg.validateProviderConfig(def).ok === true, JSON.stringify(cfg.validateProviderConfig(def)));

  const mig = cfg.migrateProviderConfig({ model: 'legacy-model', taskResultCacheSec: 86400, mcpPort: 9030 });
  ok('migrate-legacy', mig.providerConfig && Array.isArray(mig.providerConfig.providers) && mig.providerConfig.providers.find((p) => p.providerId === 'glm').memoryPolicy === 'sticky' && mig.model === 'legacy-model' && mig.taskResultCacheSec === 86400, JSON.stringify(mig));

  const dup = JSON.parse(JSON.stringify(def));
  dup.providers[1].priority = 1;
  ok('validate-duplicate-priority', cfg.validateProviderConfig(dup).ok === false && /priority/i.test(cfg.validateProviderConfig(dup).errors.join(';')), JSON.stringify(cfg.validateProviderConfig(dup)));

  const dis = JSON.parse(JSON.stringify(def));
  dis.providers[0].enabled = false;
  const norm = cfg.normalizeProviderConfig(dis);
  ok('normalize-disable-renumber', norm.ok === true && norm.config.providers.find((p) => p.providerId === 'qwen').priority === 1 && cfg.validateProviderConfig(norm.config).ok === true, JSON.stringify(norm));

  const badModel = cfg.resolveTaskOverrides(def, { providerId: 'glm', model: 'bad-model' });
  ok('override-invalid-model-rejected', badModel.ok === false && /model/i.test(badModel.errors.join(';')), JSON.stringify(badModel));
  const ov = cfg.resolveTaskOverrides(def, { providerId: 'qwen', model: 'qwen-快速', thinking: 'off', workMode: 'task', memoryPolicy: 'sticky' });
  ok('override-valid', ov.ok === true && ov.value.providerId === 'qwen' && ov.value.model === 'qwen-快速' && ov.value.thinking === 'off' && ov.value.workMode === 'task' && ov.value.memoryPolicy === 'sticky', JSON.stringify(ov));

  // 0.12.0 复审 P1-3：fresh 下 Qwen webMemory 不可控默认不可选；allowProviderWebMemory=true 放行并标记 on-uncontrolled；sticky 不受限
  const p1 = plan.buildExecutionPlan(def, { taskOverrides: {} });
  ok('plan-priority-chain', p1.ok === true && p1.value.candidates.length === 3 && p1.value.candidates[0].providerId === 'glm' && p1.value.candidates[0].model === 'GLM-5.4' && p1.value.candidates[1].model === 'GLM-5.3' && p1.value.candidates[2].model === 'GLM-5.3-flash' && !p1.value.candidates.some((c) => c.providerId === 'qwen') && (p1.value.skippedProviders || []).some((s) => s.providerId === 'qwen' && s.reason === 'web-memory-uncontrolled'), JSON.stringify(p1));
  const defAllow = JSON.parse(JSON.stringify(def));
  defAllow.providers.find((p) => p.providerId === 'qwen').allowProviderWebMemory = true;
  const defStickyAllow = JSON.parse(JSON.stringify(defAllow));
  for (const p of defStickyAllow.providers) p.memoryPolicy = 'sticky';
  const pAllow = plan.buildExecutionPlan(defAllow, { taskOverrides: {} });
  ok('plan-priority-chain-allow', pAllow.ok === true && pAllow.value.candidates.length === 5 && pAllow.value.candidates[3].providerId === 'qwen' && pAllow.value.candidates[3].model === 'qwen-3.8-flash' && pAllow.value.candidates[3].memoryPolicy === 'fresh' && pAllow.value.candidates[3].webMemoryUncontrolled === true && pAllow.value.candidates[3].webMemoryStatus === 'on-uncontrolled' && pAllow.value.candidates[4].model === 'qwen-快速', JSON.stringify(pAllow));
  const pSticky = plan.buildExecutionPlan(cfg.buildDefaultProviderConfig({ memoryPolicy: 'sticky' }), { taskOverrides: {} });
  ok('plan-sticky-includes-qwen', pSticky.ok === true && pSticky.value.candidates.length === 5 && pSticky.value.candidates[3].providerId === 'qwen' && pSticky.value.candidates[3].webMemoryUncontrolled === false, JSON.stringify(pSticky));
  const p2 = plan.buildExecutionPlan(def, { taskOverrides: { providerId: 'qwen', model: 'qwen-快速', thinking: 'off', workMode: 'task', memoryPolicy: 'sticky' } });
  ok('plan-task-override', p2.ok === true && p2.value.candidates.length === 1 && p2.value.candidates[0].providerId === 'qwen' && p2.value.candidates[0].model === 'qwen-快速' && p2.value.memoryPolicy === 'sticky', JSON.stringify(p2));
  ok('plan-default-memory-fresh', p1.value.memoryPolicy === 'fresh');
  const cfgOn = JSON.parse(JSON.stringify(defAllow));
  cfgOn.providers.find((p) => p.providerId === 'qwen').thinking = 'on';
  const pOn = plan.buildExecutionPlan(cfgOn, { taskOverrides: {} });
  ok('plan-qwen-thinking-clamp', pOn.ok === true && pOn.value.candidates[3].model === 'qwen-3.8-flash' && pOn.value.candidates[3].thinking === 'off' && pOn.value.candidates[3].thinkingClamped === true && pOn.value.candidates[4].model === 'qwen-快速' && pOn.value.candidates[4].thinking === 'on' && !pOn.value.candidates[4].thinkingClamped, JSON.stringify(pOn));
  const ovUnsupported = cfg.resolveTaskOverrides(def, { providerId: 'qwen', model: 'qwen-3.8-flash', thinking: 'on' });
  ok('override-qwen-thinking-unsupported-rejected', ovUnsupported.ok === false && ovUnsupported.errors.some((e) => /不支持 thinking/.test(e)), JSON.stringify(ovUnsupported));
  // 0.12.0 复审 P1-4：Qwen image.upload=false → 图片任务过滤跳过 Qwen；文本任务（sticky）可选
  const pImg = plan.buildExecutionPlan(defAllow, { taskOverrides: {}, hasImages: true });
  ok('plan-image-filters-qwen', pImg.ok === true && pImg.value.candidates.length === 3 && !pImg.value.candidates.some((c) => c.providerId === 'qwen') && (pImg.value.skippedProviders || []).some((s) => s.providerId === 'qwen' && s.reason === 'image-upload-unsupported'), JSON.stringify(pImg));
  const pImgQwen = plan.buildExecutionPlan(defStickyAllow, { taskOverrides: { providerId: 'qwen' }, hasImages: true });
  ok('plan-image-qwen-rejected', pImgQwen.ok === false && (pImgQwen.errors || []).some((e) => /no eligible provider candidates|image-upload-unsupported/.test(e)), JSON.stringify(pImgQwen));

  ok('image-block-trigger', plan.isImageBlocked({ hasImages: true, hasText: true, outcome: 'IMAGE_BLOCKED', textPathHealthy: true }) === true && plan.isImageBlocked({ hasImages: false, hasText: true, outcome: 'IMAGE_BLOCKED', textPathHealthy: true }) === false && plan.isImageBlocked({ hasImages: true, hasText: false, outcome: 'IMAGE_BLOCKED', textPathHealthy: true }) === false && plan.isImageBlocked({ hasImages: true, hasText: true, outcome: 'blocked', textPathHealthy: true }) === false);
  ok('image-block-actions', plan.decideImageBlockAction({ policy: 'switch_then_svg', hasCapableProvider: true, svgRound: 0 }) === 'switch_provider' && plan.decideImageBlockAction({ policy: 'switch_then_svg', hasCapableProvider: false, svgRound: 0 }) === 'return_svg' && plan.decideImageBlockAction({ policy: 'svg_then_switch', hasCapableProvider: true, svgRound: 0 }) === 'return_svg' && plan.decideImageBlockAction({ policy: 'switch_only', hasCapableProvider: false, svgRound: 0 }) === 'dead_letter' && plan.decideImageBlockAction({ policy: 'svg_only', hasCapableProvider: true, svgRound: 0 }) === 'return_svg' && plan.decideImageBlockAction({ policy: 'switch_then_svg', hasCapableProvider: false, svgRound: 1 }) === 'dead_letter');
  ok('cooldown-modality-key', plan.imageCooldownKey('glm', 'bitmap') !== plan.imageCooldownKey('glm', 'svg') && plan.imageCooldownKey('glm', 'bitmap') === 'glm::bitmap');

  ok('fencing-commit', plan.canCommitAttempt({ epoch: 3, attemptId: 'a3' }, { epoch: 3, attemptId: 'a3' }) === true && plan.canCommitAttempt({ epoch: 3, attemptId: 'a3' }, { epoch: 2, attemptId: 'a3' }) === false && plan.canCommitAttempt({ epoch: 3, attemptId: 'a3' }, { epoch: 3, attemptId: 'a2' }) === false);
  const k1 = plan.cacheProfileKey({ providerId: 'glm', model: 'GLM-5.4', thinking: '深度', workMode: 'chat', memoryPolicy: 'fresh' });
  const k2 = plan.cacheProfileKey({ providerId: 'qwen', model: 'qwen-3.8-flash', thinking: 'on', workMode: 'chat', memoryPolicy: 'fresh' });
  const k3 = plan.cacheProfileKey({ providerId: 'glm', model: 'GLM-5.4', thinking: '深度', workMode: 'chat', memoryPolicy: 'sticky' });
  ok('cache-profile-key', k1 !== k2 && k1 !== k3 && k1 === plan.cacheProfileKey({ providerId: 'glm', model: 'GLM-5.4', thinking: '深度', workMode: 'chat', memoryPolicy: 'fresh' }) && /glm/.test(k1));
  ok('failure-actions', plan.failureAction('stall') === 'in_provider_model' && plan.failureAction('page_lost') === 'page_lost_retry' && plan.failureAction('auth_expired') === 'switch_provider' && plan.failureAction('model_unavailable') === 'remove_model' && plan.failureAction('unknown') === 'in_provider_blocked' && plan.failureAction('IMAGE_BLOCKED') === 'image_blocked' && plan.failureAction('cancelled') === 'cancel');

  // runtime integration: legacy config object → effective providerConfig + execution plan
  const eff = runtime.effectiveProviderConfig({ model: 'legacy', providerConfig: undefined });
  ok('runtime-effective-legacy', eff.migrated === true && eff.providerConfig.providers.find((p) => p.providerId === 'glm').memoryPolicy === 'sticky' && runtime.validateEffectiveProviderConfig(eff.providerConfig).ok === true, JSON.stringify(eff));
  const rtPlan = runtime.resolveExecutionPlan({ providerConfig: def }, { taskOverrides: { providerId: 'qwen', model: 'qwen-快速', memoryPolicy: 'sticky' } });
  ok('runtime-resolve-plan', rtPlan.ok === true && rtPlan.plan.candidates.length === 1 && rtPlan.profile.providerId === 'qwen' && rtPlan.profile.model === 'qwen-快速' && rtPlan.profile.memoryPolicy === 'sticky', JSON.stringify(rtPlan));
  const rtBad = runtime.resolveExecutionPlan({ providerConfig: def }, { taskOverrides: { providerId: 'nope' } });
  ok('runtime-resolve-invalid', rtBad.ok === false && rtBad.errors.length > 0, JSON.stringify(rtBad));

  // task-store fields: new provider fields + legacy defaults
  const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const stamp = process.pid + '-' + Date.now();
  const relT = path.join('output', 'tmp', 'test-012-task-' + stamp + '.json');
  const relL = path.join('output', 'tmp', 'test-012-task-' + stamp + '.log');
  store.configureTaskStorage({ file: relT, logFile: relL });
  const tNew = await store.createTask({ taskId: 't-012-qwen', agentId: 'a1', kind: 'ask', prompt: 'p', status: 'queued', providerId: 'qwen', providerModel: 'qwen-3.8-flash', providerThinking: 'on', providerWorkMode: 'chat', memoryPolicy: 'fresh', attemptId: 'att-1', epoch: 1, providerPlan: { candidates: [] } });
  ok('task-provider-fields', tNew.providerId === 'qwen' && tNew.providerModel === 'qwen-3.8-flash' && tNew.providerThinking === 'on' && tNew.providerWorkMode === 'chat' && tNew.memoryPolicy === 'fresh' && tNew.attemptId === 'att-1' && tNew.epoch === 1 && tNew.providerPlan && Array.isArray(tNew.providerPlan.candidates), JSON.stringify(tNew));
  const tLegacy = await store.createTask({ taskId: 't-012-legacy', agentId: 'a2', kind: 'ask', prompt: 'p', status: 'queued' });
  ok('task-legacy-defaults', tLegacy.providerId === 'glm' && tLegacy.memoryPolicy === 'sticky' && tLegacy.epoch === 1 && tLegacy.attemptId === '' && tLegacy.providerModel === '' && tLegacy.providerPlan === null, JSON.stringify(tLegacy));
  // MCP tool schemas accept optional provider params on ask/review/self_review
  const byName = Object.fromEntries(TOOLS.map((t) => [t.name, t]));
  const hasProviderProps = (n) => {
    const p = byName[n] && byName[n].inputSchema && byName[n].inputSchema.properties || {};
    return ['provider', 'model', 'thinking', 'workMode', 'memoryPolicy', 'imageBlockPolicy'].every((k) => !!p[k]);
  };
  ok('tools-provider-params-schema', hasProviderProps('glm_ask') && hasProviderProps('glm_review') && hasProviderProps('glm_self_review'), JSON.stringify(['glm_ask','glm_review','glm_self_review'].map((n) => Object.keys((byName[n] && byName[n].inputSchema && byName[n].inputSchema.properties) || {}))));
  // cleanup test temp files
  try { fs.rmSync(path.join(ROOT, relT), { force: true }); fs.rmSync(path.join(ROOT, relL), { force: true }); } catch { /* ignore */ }
} finally {
  console.log(JSON.stringify({ pass, fail }));
  process.exit(fail ? 1 : 0);
}
