// 0.10.1 RC-8：新会话 cid 过渡/采纳绑定校验（正例 + 负例：同 tab 无关会话计数巧合不采纳）。
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { evaluateCidAdoption, cidAdoptStep, buildWaitForReplyExpr, promptFingerprint } from './lib/glm-page.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
let pass = 0, fail = 0;
const ok = (name, cond, extra = '') => { if (cond) { pass++; console.log('PASS ' + name); } else { fail++; console.log('FAIL ' + name + (extra ? ' :: ' + String(extra).slice(0, 700) : '')); } };

const prompt = '请对 plugin-glm 0.10.1 方案 v2.3 做最终签字评审（逐条核验）';
const fp = promptFingerprint(prompt);
const other = promptFingerprint('无关对话：中国龙模型怎么改');
const UUID = '16f9f9b1-9538-4461-82c9-754af3d3753e';
const REAL = '6b26b16d29b346b0ecddcf0b';

try {
  const base = { expectedCid: UUID, cidNow: REAL, allowCidAdopt: true, beforeUsers: 0, beforeAnswers: 0, users: 1, answersCount: 1, promptFp: fp };
  const pos = evaluateCidAdoption({ ...base, userFingerprint: fp });
  ok('cid-adopt-positive', pos.action === 'adopt' && pos.adoptedCid === REAL, JSON.stringify(pos));

  const negMismatch = evaluateCidAdoption({ ...base, userFingerprint: other });
  ok('cid-adopt-negative-fingerprint-mismatch', negMismatch.action === 'drift' && negMismatch.reason === 'fingerprint-mismatch', JSON.stringify(negMismatch));

  const waitAnswer = evaluateCidAdoption({ ...base, users: 1, answersCount: 0, userFingerprint: fp });
  ok('cid-adopt-waits-for-answer', waitAnswer.action === 'wait' && waitAnswer.reason === 'awaiting-answer', JSON.stringify(waitAnswer));

  const waitNoUser = evaluateCidAdoption({ ...base, users: 0, userFingerprint: '' });
  ok('cid-adopt-waits-for-user-msg', waitNoUser.action === 'wait', JSON.stringify(waitNoUser));

  const negDisallowed = evaluateCidAdoption({ ...base, allowCidAdopt: false, userFingerprint: fp });
  ok('cid-adopt-disabled-drift', negDisallowed.action === 'drift', JSON.stringify(negDisallowed));

  const afterAdopt = evaluateCidAdoption({ expectedCid: '', adoptedCid: REAL, cidNow: '6b9999999999999999999999', allowCidAdopt: true, beforeUsers: 0, beforeAnswers: 0, users: 1, answersCount: 1, userFingerprint: fp, promptFp: fp });
  ok('cid-adopted-then-changed-drift', afterAdopt.action === 'drift' && afterAdopt.reason === 'adopted-cid-changed', JSON.stringify(afterAdopt));

  const noAdoptOldCompat = evaluateCidAdoption({ expectedCid: '', adoptedCid: '', cidNow: REAL, allowCidAdopt: false });
  ok('cid-empty-allows-first-cid-compat', noAdoptOldCompat.action === 'adopt' && noAdoptOldCompat.adoptedCid === REAL, JSON.stringify(noAdoptOldCompat));

  // P1-1（B 批）：强指纹（sha256 前 16 字节 + 前 64 字符 + 长度）；同前缀不同尾部必须拒绝。
  ok('fingerprint-is-sha256-16b', /^sha256-16:[0-9a-f]{32}:\d+:/.test(fp) && promptFingerprint(prompt) === fp);
  const longSamePrefix = prompt + ' —— 尾部不同内容(碰撞负例)';
  const hSamePrefix = evaluateCidAdoption({ ...base, userFingerprint: promptFingerprint(longSamePrefix) });
  ok('cid-adopt-negative-same-prefix-different-sha', hSamePrefix.action === 'drift' && hSamePrefix.reason === 'fingerprint-mismatch', JSON.stringify(hSamePrefix));
  const whitespaceNorm = evaluateCidAdoption({ ...base, userFingerprint: promptFingerprint('  ' + prompt.replace(/ /g, '   ') + '\n') });
  ok('cid-adopt-whitespace-normalized-match', whitespaceNorm.action === 'adopt', JSON.stringify(whitespaceNorm));

  // B-R3 P1：cidAdoptStep 多 tick 状态（等待分支必须可达且与 evaluateCidAdoption 同源）
  const stepBase = { expectedCid: UUID, adoptedCid: UUID, cidNow: REAL, allowCidAdopt: true, beforeUsers: 0, beforeAnswers: 0 };
  const stepWaitUser = cidAdoptStep({ ...stepBase, users: 0, answersCount: 0, match: 'missing' });
  const stepWaitAnswer = cidAdoptStep({ ...stepBase, users: 1, answersCount: 0, match: 'match' });
  const stepAdopt = cidAdoptStep({ ...stepBase, users: 1, answersCount: 1, match: 'match' });
  ok('cid-adopt-step-ticks-wait-then-adopt', stepWaitUser.action === 'wait' && stepWaitUser.reason === 'awaiting-user-message' && stepWaitAnswer.action === 'wait' && stepWaitAnswer.reason === 'awaiting-answer' && stepAdopt.action === 'adopt' && stepAdopt.adoptedCid === REAL, JSON.stringify({ stepWaitUser, stepWaitAnswer, stepAdopt }));
  const exprSample = buildWaitForReplyExpr({ timeoutMs: 60000, expectedCid: UUID, allowCidAdopt: true, bindingFp: fp, promptText: prompt, beforeUsers: 0, beforeAnswers: 0 });
  ok('cid-adopt-shared-decision-source', exprSample.includes('function cidAdoptStep') && exprSample.includes('cidAdoptStep({ expectedCid, adoptedCid, cidNow, allowCidAdopt'));

  // B-R3 P1 执行级测试：在 vm 中执行 buildWaitForReplyExpr 产出的真实页面表达式（假 DOM + 虚拟时钟）。
  // 场景：tick0 cid=UUID → tick1 页面导航为 REAL 但用户消息尚未渲染（旧实现此处立即 drift）→ tick2 用户消息强指纹匹配、回答未出
  //       → tick3 新增回答出现并稳定 3.5s → 返回 ok:true 且 adoptedCid=REAL。
  async function runWaitScenario({ mismatch }) {
    const promptText = prompt;
    let vnow = 100000;
    let tick = 0;
    const st = { href: 'https://chatglm.cn/chat/general/' + UUID, users: [], answers: [] };
    const apply = (t) => {
      if (t >= 1) st.href = 'https://chatglm.cn/chat/general/' + REAL;
      if (t >= 2) st.users = [mismatch ? '完全无关的另一条用户消息' : promptText];
      if (t >= 3) st.answers = [{ text: '最终回答（执行级 cid 采纳测试）' }];
    };
    const answerNode = (a) => ({
      innerText: a.text,
      querySelector: () => null,
      querySelectorAll: (sel) => (sel === '.markdown-body' ? [{ innerText: a.text }] : []),
    });
    const sandbox = {
      URL, TextEncoder, crypto: globalThis.crypto,
      Date: { now: () => vnow },
      location: { get href() { return st.href; } },
      document: {
        querySelectorAll: (sel) => {
          if (sel === '.user-message-item') return st.users.map((t) => ({ innerText: t }));
          if (sel === '.assistant-message-item') return st.answers.map(answerNode);
          return [];
        },
        querySelector: (sel) => {
          if (sel === 'button.send-button') return { className: '', innerText: '' };
          if (sel === 'button.think-mode-button') return { innerText: 'GLM-5.4 深度思考' };
          return null;
        },
      },
      setTimeout: (fn, ms) => { vnow += Number(ms) || 0; tick++; apply(tick); Promise.resolve().then(() => fn()); },
    };
    const expr = buildWaitForReplyExpr({ timeoutMs: 60000, expectedCid: UUID, allowCidAdopt: true, bindingFp: fp, promptText, beforeUsers: 0, beforeAnswers: 0 });
    const raw = await vm.runInNewContext(expr, sandbox);
    return { raw, parsed: JSON.parse(raw), tick };
  }
  const posExec = await runWaitScenario({ mismatch: false });
  ok('cid-adopt-exec-multi-tick-pos', posExec.parsed.ok === true && posExec.parsed.adoptedCid === REAL && /执行级 cid 采纳测试/.test(String(posExec.parsed.text || '')) && posExec.tick >= 7, JSON.stringify({ tick: posExec.tick, ok: posExec.parsed.ok, adoptedCid: posExec.parsed.adoptedCid, error: posExec.parsed.error, adoptBinding: posExec.parsed.adoptBinding }));
  const negExec = await runWaitScenario({ mismatch: true });
  ok('cid-adopt-exec-mismatch-drift', negExec.parsed.ok === false && negExec.parsed.error === 'conversation-drift-during-wait' && negExec.parsed.adoptBinding === 'fingerprint-mismatch', JSON.stringify({ tick: negExec.tick, parsed: negExec.parsed }));

  // 静态核验：服务层与页面层绑定字段/拒绝冲突迁移逻辑存在
  const serverSrc = fs.readFileSync(path.join(HERE, 'lib', 'server-tools.mjs'), 'utf8');
  const pageSrc = fs.readFileSync(path.join(HERE, 'lib', 'glm-page.mjs'), 'utf8');
  ok('cid-binding-static-fields', serverSrc.includes('sendBinding') && serverSrc.includes('allowCidAdopt') && serverSrc.includes('新 cid 已被其他 agent 绑定') && serverSrc.includes('makeSendBinding'));
  ok('cid-adopt-page-static', pageSrc.includes('adoptBinding') && pageSrc.includes('fingerprint-mismatch') && pageSrc.includes('allowCidAdopt'));
} finally { /* no temp */ }
console.log(JSON.stringify({ pass, fail }));
process.exitCode = fail ? 1 : 0;
