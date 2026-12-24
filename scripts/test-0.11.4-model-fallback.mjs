// 0.11.4 模型自动降级：选择器分类与失败计数/降级/暂停状态机测试
import { MODEL_TIERS, modelTierOf, isModelTierText } from './lib/glm-page.mjs';
import { nextModelTierOnFailure, MODEL_PAUSE_MS, classifyTaskFailure } from './lib/server-tools.mjs';
let pass = 0, fail = 0;
const ok = (name, cond, detail = '') => { if (cond) { pass++; console.log('PASS', name); } else { fail++; console.log('FAIL', name, detail); } };
ok('tier-list-order', MODEL_TIERS.length === 3 && MODEL_TIERS[0].label === 'GLM-5.4 深度' && MODEL_TIERS[1].label === 'GLM-5.3 极致' && MODEL_TIERS[2].label === 'GLM-5.3-Flash 极致', JSON.stringify(MODEL_TIERS.map((x) => x.label)));
ok('tier0-glm54-deep', modelTierOf('GLM-5.4\n深度') === 0 && modelTierOf('GLM-5.4\n深度思考') === 0);
ok('tier1-glm53-extreme', modelTierOf('GLM-5.3\n极致') === 1 && modelTierOf('GLM-5.3\n极致全力推理') === 1 && modelTierOf('GLM-5.3-Flash\n极致') === 2, JSON.stringify({ t1: modelTierOf('GLM-5.3\n极致'), flash: modelTierOf('GLM-5.3-Flash\n极致') }));
ok('tier2-glm53-flash-extreme', modelTierOf('GLM-5.3-Flash\n极致') === 2 && modelTierOf('GLM-5.3 Flash\n极致') === 2 && isModelTierText('GLM-5.3-Flash\n极致', 2) === true);
ok('invalid-model', modelTierOf('GLM-4') === -1 && modelTierOf('') === -1 && isModelTierText('GLM-5.4\n深度', 2) === false);
let st = { tier: 0, streak: 0 };
const seq = [];
for (let i = 0; i < 3; i++) { const r = nextModelTierOnFailure(st.tier, st.streak); seq.push(r); st = { tier: r.tier, streak: r.streak }; }
ok('three-failures-degrade-to-tier1', seq[2].action === 'degrade' && seq[2].tier === 1 && seq[2].streak === 0, JSON.stringify(seq));
st = { tier: 1, streak: 0 };
for (let i = 0; i < 3; i++) { const r = nextModelTierOnFailure(st.tier, st.streak); seq.push(r); st = { tier: r.tier, streak: r.streak }; }
ok('tier1-three-failures-degrade-to-tier2', st.tier === 2 && st.streak === 0 && seq[seq.length - 1].action === 'degrade', JSON.stringify(st));
st = { tier: 2, streak: 0 };
let last = null;
for (let i = 0; i < 3; i++) { last = nextModelTierOnFailure(st.tier, st.streak); st = { tier: last.tier, streak: last.streak }; }
ok('tier2-three-failures-pause', last.action === 'pause' && last.tier === 2 && last.streak === 3 && MODEL_PAUSE_MS === 300000, JSON.stringify(last));
const busyCls = classifyTaskFailure(new Error('模型繁忙：服务器被挤爆了，请稍后重试'), { phase: 'sent', cid: 'c1' });
ok('busy-message-classified-model-busy', busyCls.action === 'retry' && busyCls.errorCode === 'model-busy' && busyCls.recoveryAction === 'model-degrade', JSON.stringify(busyCls));
const pausedCls = classifyTaskFailure(Object.assign(new Error('model-paused：三档模型均不可用'), { code: 'model-paused' }), { phase: 'preparing' });
ok('model-paused-classified-blocked-model', pausedCls.action === 'blocked' && pausedCls.phase === 'blocked_model' && pausedCls.errorCode === 'model-paused', JSON.stringify(pausedCls));
console.log(JSON.stringify({ pass, fail }));
process.exitCode = fail ? 1 : 0;
