// Author: Ansel · Chen
// 0.12.0 Provider 任务状态桥接：task(providerPlan/epoch/attemptId) → orchestrator outcome → task patch
import * as cfg from './lib/provider-config.mjs';
import * as plan from './lib/provider-plan.mjs';
import * as pts from './lib/provider-task-state.mjs';
import * as store from './lib/task-store.mjs';
import { applyProviderOutcomeToTask, redelegateSvgTask, providerOutcomeFromError } from './lib/server-tools.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

let pass = 0, fail = 0;
const ok = (n, c, x = '') => { if (c) { pass++; console.log('PASS ' + n); } else { fail++; console.log('FAIL ' + n + ' :: ' + String(x).slice(0, 700)); } };
const def = cfg.buildDefaultProviderConfig();
def.providers.find((p) => p.providerId === 'qwen').allowProviderWebMemory = true;
const built = plan.buildExecutionPlan(def, { taskOverrides: {} });
const T0 = Date.parse('2026-12-30T00:00:00Z');
const mkTask = (extra = {}) => ({
  taskId: 't-pts-1', agentId: 'a1', kind: 'ask', status: 'running', phase: 'claimed',
  providerId: 'glm', providerModel: 'GLM-5.4', providerThinking: '深度', providerWorkMode: 'chat', memoryPolicy: 'fresh',
  providerPlan: built.value, attemptId: 'att-1-0', epoch: 1, files: [], ...extra,
});
try {
  const leg = pts.applyTaskProviderOutcome({ taskId: 'legacy', status: 'running', phase: 'claimed' }, { outcome: 'stall', now: T0 });
  ok('legacy-no-plan-ignored', leg.ok === false && leg.reason === 'no-provider-plan', JSON.stringify(leg));
  const st1 = pts.applyTaskProviderOutcome(mkTask(), { outcome: 'stall', now: T0 + 1000 });
  ok('task-stall-next-model-patch', st1.ok && st1.action === 'next_model' && st1.patch.providerId === 'glm' && st1.patch.providerModel === 'GLM-5.3' && st1.patch.epoch === 2 && st1.patch.attemptId !== 'att-1-0' && Array.isArray(st1.patch.providerHistory) && st1.patch.providerHistory.length >= 2, JSON.stringify(st1));
  // exhaust glm chain from state after first switch
  const t2 = { ...mkTask(), ...st1.patch };
  const s2 = pts.applyTaskProviderOutcome(t2, { outcome: 'blocked', now: T0 + 2000 });
  const t3 = { ...t2, ...s2.patch };
  const s3 = pts.applyTaskProviderOutcome(t3, { outcome: 'unknown', now: T0 + 3000 });
  ok('task-glm-exhausted-switch-qwen-patch', s2.action === 'next_model' && s3.action === 'switch_provider' && s3.patch.providerId === 'qwen' && s3.patch.providerModel === 'qwen-3.8-flash' && s3.patch.providerThinking === 'off' && s3.patch.providerWorkMode === 'chat', JSON.stringify({ s2, s3 }));
  const imgTask = mkTask({ files: ['a.png'] });
  const i1 = pts.applyTaskProviderOutcome(imgTask, { outcome: 'IMAGE_BLOCKED', now: T0 + 100, payload: { hasImages: true, hasText: true, textPathHealthy: true } });
  ok('task-image-block-switch-patch', i1.ok && i1.action === 'switch_provider' && i1.patch.providerId === 'qwen' && i1.patch.providerModel === 'qwen-3.8-flash' && i1.patch.imageCooldown && i1.patch.imageCooldown['glm::bitmap'] === T0 + 100 + 300000, JSON.stringify(i1));
  const i2 = pts.applyTaskProviderOutcome({ ...imgTask, ...i1.patch }, { outcome: 'IMAGE_BLOCKED', now: T0 + 200, payload: { hasImages: true, hasText: true, textPathHealthy: true } });
  ok('task-image-block-return-svg-patch', i2.ok && i2.action === 'return_svg' && i2.patch.status === 'suspended' && i2.patch.phase === 'suspended' && i2.patch.suspendReason === 'IMAGE_BLOCKED' && i2.patch.pendingAction === 'RENDER_SVG_REDELEGATE' && i2.patch.suspendedAt === new Date(T0 + 200).toISOString() && i2.patch.nextAction && /SVG/i.test(i2.patch.nextAction) && i2.patch.revision === 2 && i2.patch.epoch === 3, JSON.stringify(i2));
  // 0.12.0 复审 P1-1：旧 attempt/epoch 的失败结果必须丢弃；挂起后迟到结果必须拒绝
  const staleRes = pts.applyTaskProviderOutcome({ ...imgTask, ...i1.patch }, { outcome: 'stall', now: T0 + 250, result: { epoch: 1, attemptId: 'att-1-0' } });
  ok('task-stale-attempt-dropped', staleRes.ok === false && staleRes.reason === 'stale_attempt' && staleRes.expected.epoch === 2, JSON.stringify(staleRes));
  const staleAfterSuspend = pts.applyTaskProviderOutcome({ ...imgTask, ...i1.patch, ...i2.patch }, { outcome: 'stall', now: T0 + 260, result: { epoch: 2, attemptId: i1.patch.attemptId } });
  ok('task-stale-after-suspend-dropped', staleAfterSuspend.ok === false && staleAfterSuspend.reason === 'stale_attempt', JSON.stringify(staleAfterSuspend));
  const lateOnSuspend = pts.applyTaskProviderOutcome({ ...imgTask, ...i1.patch, ...i2.patch }, { outcome: 'cancelled', now: T0 + 270, result: { epoch: i2.patch.epoch, attemptId: i2.patch.attemptId } });
  ok('task-suspended-late-outcome-ignored', lateOnSuspend.ok === false && lateOnSuspend.reason === 'state-not-running', JSON.stringify(lateOnSuspend));
  // 0.12.0 复审 P1-2：SVG 委托超时（delegatorTimeoutMs=600000）
  const suspendedTask = { ...imgTask, ...i1.patch, ...i2.patch };
  const expPending = pts.expireSvgTask(suspendedTask, { now: T0 + 200 + 600000 - 1 });
  const expDead = pts.expireSvgTask(suspendedTask, { now: T0 + 200 + 600000 });
  ok('task-delegator-timeout-dead-letter', expPending.ok === false && expDead.ok === true && expDead.action === 'dead_letter' && expDead.errorCode === 'delegator_timeout' && expDead.patch.status === 'failed' && expDead.patch.phase === 'failed' && expDead.patch.errorCode === 'delegator_timeout' && expDead.patch.pendingAction === '' && expDead.patch.epoch === suspendedTask.epoch + 1, JSON.stringify({ expPending, expDead }));
  const redelegated = pts.applySvgRedelegation({ ...imgTask, ...i1.patch, ...i2.patch }, { now: T0 + 300 });
  ok('task-svg-redelegate-patch', redelegated.ok && redelegated.patch.status === 'queued' && redelegated.patch.phase === 'queued' && redelegated.patch.providerId === 'glm' && redelegated.patch.providerModel === 'GLM-5.4' && redelegated.patch.imageModality === 'svg' && redelegated.patch.imageSvgRound === 1 && redelegated.patch.epoch === 4 && redelegated.patch.pendingAction === '' && (!redelegated.patch.imageCooldown || !redelegated.patch.imageCooldown['glm::bitmap']), JSON.stringify(redelegated));
  const cancel = pts.applyTaskProviderOutcome(mkTask(), { outcome: 'cancelled', now: T0 + 100 });
  ok('task-cancel-patch', cancel.ok && cancel.action === 'cancelled' && cancel.patch.status === 'canceled' && cancel.patch.phase === 'canceled', JSON.stringify(cancel));
  const dead = pts.applyTaskProviderOutcome({ ...mkTask(), providerPlan: { ...built.value, budget: { ...built.value.budget, maxProviderRounds: 1 } }, providerId: 'qwen', providerModel: 'qwen-快速', providerThinking: 'on', providerWorkMode: 'chat', providerRound: 1, exhaustedProviders: ['glm'] }, { outcome: 'stall', now: T0 + 100 });
  ok('task-dead-letter-patch', dead.ok && dead.action === 'dead_letter' && dead.patch.status === 'failed' && /provider/i.test(dead.patch.errorCode || ''), JSON.stringify(dead));
  // 0.12.0 复审 P1-4：IMAGE_BLOCKED 探测点（图+文服务器阻塞才触发；纯文字不触发）
  const ocImg = providerOutcomeFromError(new Error('服务器阻塞'), { files: ['a.png'] });
  const ocText = providerOutcomeFromError(new Error('服务器阻塞'), { files: [] });
  const ocAuth = providerOutcomeFromError(Object.assign(new Error('未登录'), { errorCode: 'login-required' }), {});
  const ocStall = providerOutcomeFromError(new Error('等待超时 timeout'), {});
  ok('providers-outcome-classification', ocImg.outcome === 'IMAGE_BLOCKED' && ocImg.payload && ocImg.payload.hasImages === true && ocText.outcome !== 'IMAGE_BLOCKED' && ocText.outcome === 'blocked' && ocAuth.outcome === 'auth_expired' && ocStall.outcome === 'stall', JSON.stringify({ ocImg, ocText, ocAuth, ocStall }));

  // server-tools bridge integration with persisted task-store
  const ROOT0 = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const stamp = process.pid + '-' + Date.now();
  const relT = path.join('output', 'tmp', 'test-012-pts-' + stamp + '.json');
  const relL = path.join('output', 'tmp', 'test-012-pts-' + stamp + '.log');
  store.configureTaskStorage({ file: relT, logFile: relL });
  await store.createTask({ taskId: 't-012-int', agentId: 'a1', kind: 'ask', prompt: 'p', status: 'queued', providerId: 'glm', providerModel: 'GLM-5.4', providerThinking: '深度', providerWorkMode: 'chat', memoryPolicy: 'fresh', providerPlan: built.value, attemptId: 'att-1-0', epoch: 1, files: ['a.png'] });
  const bridge1 = await applyProviderOutcomeToTask('t-012-int', { outcome: 'stall', now: T0 + 100 });
  ok('server-bridge-next-model-persisted', bridge1.ok && bridge1.action === 'next_model' && bridge1.task && bridge1.task.providerModel === 'GLM-5.3' && bridge1.task.epoch === 2, JSON.stringify({ bridge1 }));
  const bridge2 = await applyProviderOutcomeToTask('t-012-int', { outcome: 'IMAGE_BLOCKED', now: T0 + 200, payload: { hasImages: true, hasText: true, textPathHealthy: true } });
  const bridge3 = await applyProviderOutcomeToTask('t-012-int', { outcome: 'IMAGE_BLOCKED', now: T0 + 300, payload: { hasImages: true, hasText: true, textPathHealthy: true } });
  ok('server-bridge-image-suspend', bridge2.ok && bridge3.ok && bridge3.action === 'return_svg' && bridge3.task.status === 'suspended' && bridge3.task.pendingAction === 'RENDER_SVG_REDELEGATE', JSON.stringify({ bridge2, bridge3 }));
  const bridge4 = await redelegateSvgTask('t-012-int', { now: T0 + 400 });
  ok('server-bridge-svg-redelegate', bridge4.ok && bridge4.task && bridge4.task.status === 'queued' && bridge4.task.providerModel === 'GLM-5.4' && bridge4.task.imageModality === 'svg' && bridge4.task.imageSvgRound === 1, JSON.stringify({ bridge4 }));
  const bridgeStale = await applyProviderOutcomeToTask('t-012-int', { outcome: 'stall', now: T0 + 500, result: { epoch: 1, attemptId: 'old-att' } });
  ok('server-bridge-stale-dropped', bridgeStale.ok === false && bridgeStale.reason === 'stale_attempt', JSON.stringify(bridgeStale));
  try { fs.rmSync(path.join(ROOT0, relT), { force: true }); fs.rmSync(path.join(ROOT0, relL), { force: true }); } catch { /* ignore */ }
} finally {
  console.log(JSON.stringify({ pass, fail }));
  process.exit(fail ? 1 : 0);
}
