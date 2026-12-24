// 0.11.4 模型自动降级状态机集成测试（临时任务存储 + pageStatus/ensureModelTier 注入，不依赖真实 GLM 忙）
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { configureTaskStorage, createTask, getTask, readTasks } from './lib/task-store.mjs';
import { configureDiagnosticsStorage } from './lib/task-diagnostics.mjs';
import { ensureTaskModelReady, noteModelBusyFailure, configureModelCheckTest, classifyTaskFailure, MODEL_PAUSE_MS } from './lib/server-tools.mjs';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-model-flow-'));
configureTaskStorage({ file: path.join(TMP, 'tasks.json'), logFile: path.join(TMP, 'scheduler.log') });
configureDiagnosticsStorage({ dir: path.join(TMP, 'diagnostics'), lockFile: path.join(TMP, 'diagnostics.lock'), logFile: path.join(TMP, 'scheduler.log') });
let pass = 0, fail = 0;
const ok = (name, cond, extra = '') => { if (cond) { pass++; console.log('PASS ' + name); } else { fail++; console.log('FAIL ' + name + (extra ? ' :: ' + String(extra).slice(0, 900) : '')); } };
const norm = (s) => String(s || '').replace(/\n/g, '');
let pageModel = 'GLM-4';
const switches = [];
const labels = ['GLM-5.4\n深度', 'GLM-5.3\n极致', 'GLM-5.3-Flash\n极致'];
configureModelCheckTest({
  pageStatus: async () => ({ modelButton: pageModel }),
  ensureModelTier: async (ws, tier) => { switches.push(tier); pageModel = labels[tier] || labels[0]; return { ok: true, tier }; },
});
try {
  const taskId = 'model-flow-1';
  await createTask({ taskId, agentId: 'ag-model', kind: 'ask', prompt: 'p', status: 'running', phase: 'sending' });
  // A) 起始非标模型：先按 GLM-5.4 深度初始化
  const a = await ensureTaskModelReady('ws', taskId);
  let t = getTask(taskId);
  ok('initial-selects-glm54-deep', a === true && norm(pageModel) === 'GLM-5.4深度' && switches[0] === 0 && Number(t.modelTier) === 0, JSON.stringify({ pageModel, switches, tier: t.modelTier }));
  // B) 连续忙错 3 次 → 自动降档 GLM-5.3 极致；下一次 ensureTaskModelReady 真的切换模型
  const b1 = await noteModelBusyFailure(taskId);
  await ensureTaskModelReady('ws', taskId);
  const tKeep = getTask(taskId);
  ok('busy-streak-kept-across-ready', b1.action === 'retry' && Number(tKeep.modelFailStreak) === 1, JSON.stringify({ b1, streak: tKeep.modelFailStreak }));
  const b2 = await noteModelBusyFailure(taskId);
  const b3 = await noteModelBusyFailure(taskId);
  t = getTask(taskId);
  ok('three-busy-degrade-to-glm53-extreme', b1.action === 'retry' && b2.action === 'retry' && b3.action === 'degrade' && b3.tier === 1 && Number(t.modelTier) === 1 && Number(t.modelFailStreak) === 0, JSON.stringify({ b1, b2, b3, t: { tier: t.modelTier, streak: t.modelFailStreak } }));
  const swBefore = switches.length;
  const b4 = await ensureTaskModelReady('ws', taskId);
  ok('next-ready-switches-model-to-glm53-extreme', b4 === true && pageModel === 'GLM-5.3\n极致' && switches.slice(swBefore).includes(1), JSON.stringify({ pageModel, switches }));
  // C) 再连续 3 次忙错 → GLM-5.3-Flash 极致
  for (let i = 0; i < 3; i++) await noteModelBusyFailure(taskId);
  t = getTask(taskId);
  ok('tier1-three-busy-degrade-to-glm53-flash', Number(t.modelTier) === 2, JSON.stringify({ tier: t.modelTier, streak: t.modelFailStreak }));
  const c1 = await ensureTaskModelReady('ws', taskId);
  ok('next-ready-switches-model-to-flash', c1 === true && pageModel === 'GLM-5.3-Flash\n极致', JSON.stringify({ pageModel }));
  // D) 第三档再 3 次忙错 → 暂停 5 分钟通知（blocked+blocked_model+model-paused+modelPauseUntil）
  let last = null;
  for (let i = 0; i < 3; i++) last = await noteModelBusyFailure(taskId);
  t = getTask(taskId);
  const pauseMs = Date.parse(t.modelPauseUntil || '') - Date.now();
  ok('tier2-three-busy-pauses-task', last.action === 'pause' && !!t.modelPauseUntil && pauseMs > 0 && pauseMs <= MODEL_PAUSE_MS + 1000 && Number(t.modelTier) === 2 && Number(t.modelFailStreak) === 3, JSON.stringify({ last, t: { tier: t.modelTier, streak: t.modelFailStreak, pauseUntil: t.modelPauseUntil }, pauseMs }));
  // E) 忙错误分类
  const cls = classifyTaskFailure(new Error('模型繁忙（服务器被挤爆/请稍后重试）'), { phase: 'sending' });
  ok('busy-classified-model-busy', cls.errorCode === 'model-busy' && cls.recoveryAction === 'model-degrade', JSON.stringify(cls));
  // F) 清理：读一次确认落盘
  ok('model-tier-fields-persisted', !!readTasks().tasks[taskId] && readTasks().tasks[taskId].modelTier === 2, JSON.stringify(readTasks().tasks[taskId].modelTier));
} finally {
  configureModelCheckTest(null);
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ }
}
console.log(JSON.stringify({ pass, fail }));
process.exitCode = fail ? 1 : 0;
