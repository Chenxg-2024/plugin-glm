// 0.11.1：Done/改名可靠性回归（重复 Done 应用、错会话防护、弹窗清理、失败留痕）。
// 离线：CDP 指向死端口，仅用测试代理存储 + 标题 hooks，不接触真实 Chrome/GLM。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  configureTitleTest, markAgentDone, resumeDoneApplies, callTool, processPendingTitleRepairs, autoRenameSession,
} from './lib/server-tools.mjs';
import {
  configureTaskStorage, createTask, mutateTasks, getTask, finalizeTask,
} from './lib/task-store.mjs';
import { configureTestStorage, seedTestAgent, listAgentRecords, syncAgentSession } from './lib/agent-sessions.mjs';
import { configureCdpTest } from './lib/cdp.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const TMP = fs.mkdtempSync(path.join(ROOT, 'output', 'tmp', 'test-0111-'));
const AGENTS_FILE = path.join(TMP, 'agents.json');
const TASKS_FILE = path.join(TMP, 'tasks.json');
const LOG_FILE = path.join(TMP, 'scheduler.log');
const NEW_CID = '6b2900000000000000000111';
const CID_B = '6b2900000000000000000112';
const CID_C = '6b2900000000000000000113';
const CID_D = '6b2900000000000000000114';
const CID_E = '6b2900000000000000000115';
const CID_F = '6b2900000000000000000116';
const CID_G = '6b2900000000000000000117';
const CID_H = '6b2900000000000000000118';
const CID_I = '6b2900000000000000000119';
const CID_J = '6b2900000000000000000120';
const CID_K = '6b2900000000000000000121';
const CID_L = '6b2900000000000000000122';
const CID_M = '6b2900000000000000000123';
const CID_N = '6b2900000000000000000124';
const OLD_CID = '6b2900000000000000000001';

let pass = 0;
let fail = 0;
const ok = (name, cond, extra = '') => {
  if (cond) { pass++; console.log('PASS', name); }
  else { fail++; console.log('FAIL', name, extra); }
};
const doneTitleOf = (rec) => {
  const fromTitle = String(rec.title || '').replace(/^(?:【Done-|Done-)?(?:M|A|T)-\d{4,5}\s+/i, '').trim();
  const body = [...String(fromTitle || rec.originalTitle || rec.title || rec.code || '').replace(/\s+/g, ' ').trim()].slice(0, 10).join('');
  return 'Done-' + String(rec.code || 'M-0000') + ' ' + body;
};

configureTestStorage({ file: AGENTS_FILE, noLock: true });
configureTaskStorage({ file: TASKS_FILE, logFile: LOG_FILE });
configureCdpTest({ port: 1 });

try {
  // 1) static：Done 只允许应用一次；必须绑定 expectedCid
  const server = read('scripts/lib/server-tools.mjs');
  const taskStore = read('scripts/lib/task-store.mjs');
  const glmPage = read('scripts/lib/glm-page.mjs');
  ok('static-done-applied-once',
    /claimDoneApply\(task\.taskId,\s*nonce\)/.test(server)
    && /doneAppliedAt/.test(server)
    && /!t\.doneAppliedAt/.test(server)
    && /markDoneApplied\(/.test(server)
    && /doneAppliedAt/.test(taskStore)
    && /markDoneApplied/.test(taskStore),
    'done apply idempotency markers missing');
  ok('static-done-binds-expected-cid',
    /expectedCid/.test(server)
    && /callTool\('glm_mark_done', \{ agentId: task\.agentId, expectedCid/.test(server)
    && /session-moved/.test(server),
    'done apply session binding missing');
  const renameSlice = glmPage.slice(glmPage.indexOf('export async function renameSession'), glmPage.indexOf('export async function deleteSessionByCid'));
  ok('static-rename-modal-cleanup',
    renameSlice.includes('closeOwnedRenameModal')
    && renameSlice.includes('rename-target-mismatch')
    && renameSlice.includes('scan-timeout')
    && /finally\s*\{[\s\S]*closeOwnedRenameModal[\s\S]*\}/.test(renameSlice)
    && !/window\.__glmRenameOwned = false/.test(renameSlice),
    'renameSession cleanup/selection/modal guards missing');
  ok('static-patrol-runs-title-repair',
    /processPendingTitleRepairs\(\{ now \}\)/.test(server)
    && /stats\.titleRepairChecked/.test(server)
    && /titleRepair:\s*repair/.test(server)
    && /keepRepairPending/.test(server),
    'patrol/repair integration markers missing');
  ok('static-rename-verifies-selected-row',
    renameSlice.includes('selectedRow()')
    && renameSlice.includes('modalInitial')
    && renameSlice.includes('save-failed')
    && !renameSlice.includes('|| [...document.querySelectorAll(\'.sidebar-recent__row\')][idx >= 0 ? idx : 0]'),
    'renameSession still trusts fallback selected row');

  // 2) markAgentDone：3 次失败要留痕、不抛、仍完成 Done 标记
  const a1 = 'reg-rename-0111a';
  seedTestAgent(a1, {
    code: 'T-0301', version: '0.11.1', conversationId: NEW_CID, title: '旧标题',
    originalTitle: 'M 守卫连通测试', createdBy: 'mcp', done: false,
    bindings: [{ seq: 1, cid: NEW_CID, code: 'T-0301', title: '旧标题', status: 'active', createdBy: 'mcp' }],
  });
  const rec1 = listAgentRecords()[a1];
  const doneTitle1 = doneTitleOf(rec1);
  let renameCalls1 = [];
  const audits1 = [];
  configureTitleTest({
    readUrl: async () => 'https://chatglm.cn/chat/general/' + NEW_CID,
    renameImpl: async (ws, title, cid) => { renameCalls1.push({ ws, title, cid }); return { ok: false, error: 'no-confirm' }; },
    titleIsSameImpl: async () => false,
    audit: (e) => audits1.push(e),
    retryDelayMs: 1,
  });
  let md1 = false;
  let err1 = '';
  try { md1 = await markAgentDone(a1, 'ws://127.0.0.1:1/dead', 'target-0111a', NEW_CID); } catch (e) { err1 = String((e && e.message) || e); }
  const after1 = listAgentRecords()[a1];
  ok('mark-done-failure-audited',
    err1 === '' && md1 === true
    && renameCalls1.length === 3
    && renameCalls1.every((c) => c.cid === NEW_CID && c.title === doneTitle1)
    && audits1.some((e) => e && e.action === 'rename-failed' && e.cid === NEW_CID && /no-confirm/.test(String(e.error || '')) && e.source === 'mark-done')
    && audits1.some((e) => e && e.action === 'mark-done' && e.titleChanged === false)
    && after1.done === true && after1.title === '旧标题'
    && after1.titleRepair && after1.titleRepair.cid === NEW_CID && after1.titleRepair.title === doneTitle1
    && after1.titleRepair.fromTitle === '旧标题' && after1.titleRepair.kind === 'done',
    JSON.stringify({ md1, err1, calls: renameCalls1.length, audits: audits1.map((e) => e && e.action), after1: { done: after1.done, title: after1.title, titleRepair: after1.titleRepair } }));
  syncAgentSession(a1, { titleRepair: null }, {});

  // 3) 页面标题已是 Done：不再打开改名弹窗，直接读回成功
  const a2 = 'reg-rename-0111b';
  seedTestAgent(a2, {
    code: 'T-0302', version: '0.11.1', conversationId: CID_B, title: '', originalTitle: 'M 守卫连通测试',
    createdBy: 'mcp', done: false,
    bindings: [{ seq: 1, cid: CID_B, code: 'T-0302', title: '', status: 'active', createdBy: 'mcp' }],
  });
  const rec2 = listAgentRecords()[a2];
  const doneTitle2 = doneTitleOf(rec2);
  let renameCalls2 = 0;
  const audits2 = [];
  configureTitleTest({
    readUrl: async () => 'https://chatglm.cn/chat/general/' + CID_B,
    renameImpl: async () => { renameCalls2++; return { ok: true, title: doneTitle2 }; },
    titleIsSameImpl: async () => true,
    audit: (e) => audits2.push(e),
    retryDelayMs: 1,
  });
  let err2 = '';
  try { await markAgentDone(a2, 'ws://127.0.0.1:1/dead', 'target-0111b', CID_B); } catch (e) { err2 = String((e && e.message) || e); }
  const after2 = listAgentRecords()[a2];
  ok('mark-done-title-already-no-extra-modal',
    err2 === '' && renameCalls2 === 0
    && after2.done === true && after2.title === doneTitle2
    && !after2.titleRepair
    && audits2.some((e) => e && e.action === 'mark-done' && e.titleChanged === true)
    && !audits2.some((e) => e && e.action === 'rename-failed'),
    JSON.stringify({ err2, renameCalls2, audits: audits2.map((e) => e && e.action), after2: { done: after2.done, title: after2.title, titleRepair: after2.titleRepair }, doneTitle2 }));

  // 4) 当前会话已切走：markAgentDone 不得给错会话改名
  const a3 = 'reg-rename-0111c';
  seedTestAgent(a3, {
    code: 'T-0303', version: '0.11.1', conversationId: CID_C, title: '新会话标题', originalTitle: 'M 守卫连通测试',
    createdBy: 'mcp', done: false,
    bindings: [{ seq: 1, cid: CID_C, code: 'T-0303', title: '新会话标题', status: 'active', createdBy: 'mcp' }],
  });
  let renameCalls3 = 0;
  const audits3 = [];
  configureTitleTest({
    readUrl: async () => 'https://chatglm.cn/chat/general/' + CID_C,
    renameImpl: async () => { renameCalls3++; return { ok: true, title: 'x' }; },
    titleIsSameImpl: async () => false,
    audit: (e) => audits3.push(e),
    retryDelayMs: 1,
  });
  let md3 = true;
  let err3 = '';
  try { md3 = await markAgentDone(a3, 'ws://127.0.0.1:1/dead', 'target-0111c', OLD_CID); } catch (e) { err3 = String((e && e.message) || e); }
  const after3 = listAgentRecords()[a3];
  ok('mark-done-session-moved-guard',
    err3 === '' && md3 === false && renameCalls3 === 0
    && after3.done === false && after3.title === '新会话标题'
    && audits3.some((e) => e && /session-moved/.test(String(e.reason || e.error || e.action || ''))),
    JSON.stringify({ md3, err3, renameCalls3, after3: { done: after3.done, title: after3.title }, audits: audits3 }));

  // 5) glm_mark_done 带 expectedCid：不匹配直接跳过，不触页/不改台账
  const a4 = 'reg-rename-0111d';
  seedTestAgent(a4, {
    code: 'T-0304', version: '0.11.1', conversationId: CID_D, title: '仍在使用', originalTitle: 'M 守卫连通测试',
    createdBy: 'mcp', done: false,
    bindings: [{ seq: 1, cid: CID_D, code: 'T-0304', title: '仍在使用', status: 'active', createdBy: 'mcp' }],
  });
  let skipRes = null;
  let err4 = '';
  try { skipRes = await callTool('glm_mark_done', { agentId: a4, expectedCid: OLD_CID, note: 'test' }); } catch (e) { err4 = String((e && e.message) || e); }
  const after4 = listAgentRecords()[a4];
  ok('glm-mark-done-expected-cid-guard',
    err4 === '' && skipRes && skipRes.skipped === 'session-moved'
    && after4.done === false && after4.title === '仍在使用',
    JSON.stringify({ err4, skipRes, after4: { done: after4.done, title: after4.title } }));

  // 6) resumeDoneApplies 幂等：旧任务不得再打当前会话；应用一次后不再扫描
  configureTitleTest(null);
  configureTaskStorage({ file: TASKS_FILE, logFile: LOG_FILE });
  const a5 = 'reg-done-0111';
  seedTestAgent(a5, {
    code: 'T-0305', version: '0.11.1', conversationId: CID_E, title: '当前会话', originalTitle: 'M 守卫连通测试',
    createdBy: 'mcp', done: false,
    bindings: [{ seq: 1, cid: CID_E, code: 'T-0305', title: '当前会话', status: 'active', createdBy: 'mcp' }],
  });
  await createTask({ taskId: 'task-old-done-0111', agentId: a5, kind: 'ask', status: 'running', phase: 'sent', conversationId: OLD_CID, doneRequested: true });
  await mutateTasks((d) => {
    const t = d.tasks['task-old-done-0111'];
    t.status = 'done'; t.phase = 'completed'; t.result = 'old result'; t.doneRequested = true;
  });
  let res1 = null; let err5 = '';
  try { res1 = await resumeDoneApplies(); } catch (e) { err5 = String((e && e.message) || e); }
  const oldTask = getTask('task-old-done-0111');
  const after5 = listAgentRecords()[a5];
  let res2 = null; let err6 = '';
  try { res2 = await resumeDoneApplies(); } catch (e) { err6 = String((e && e.message) || e); }
  ok('resume-done-skip-moved-and-idempotent',
    err5 === '' && err6 === ''
    && Array.isArray(res1) && Array.isArray(res2)
    && res1.includes('task-old-done-0111')
    && res2.length === 0
    && !!oldTask.doneAppliedAt
    && oldTask.doneApplyResult === 'skipped-session-moved'
    && after5.done === false && after5.title === '当前会话',
    JSON.stringify({ err5, err6, res1, res2, task: { doneAppliedAt: oldTask.doneAppliedAt, doneApplyResult: oldTask.doneApplyResult, warning: oldTask.doneApplyWarning }, after5: { done: after5.done, title: after5.title } }));

  // 7) 已应用过的 Done 任务不再重复应用（alreadyDone 场景）
  const a6 = 'reg-done-0111b';
  seedTestAgent(a6, {
    code: 'T-0306', version: '0.11.1', conversationId: CID_F, title: 'Done-T-0306 x', originalTitle: 'x',
    createdBy: 'mcp', done: true,
    bindings: [{ seq: 1, cid: CID_F, code: 'T-0306', title: 'Done-T-0306 x', status: 'active', createdBy: 'mcp', done: true }],
  });
  await createTask({ taskId: 'task-same-done-0111', agentId: a6, kind: 'ask', status: 'running', phase: 'sent', conversationId: CID_F, doneRequested: true });
  await mutateTasks((d) => {
    const t = d.tasks['task-same-done-0111'];
    t.status = 'done'; t.phase = 'completed'; t.result = 'same result'; t.doneRequested = true;
  });
  let res3 = null; let err7 = '';
  try { res3 = await resumeDoneApplies(); } catch (e) { err7 = String((e && e.message) || e); }
  const sameTask = getTask('task-same-done-0111');
  let res4 = null;
  try { res4 = await resumeDoneApplies(); } catch { /* ignore */ }
  ok('resume-done-already-applied-once',
    err7 === '' && Array.isArray(res3) && res3.includes('task-same-done-0111')
    && !!sameTask.doneAppliedAt && sameTask.doneApplyResult === 'applied'
    && Array.isArray(res4) && res4.length === 0,
    JSON.stringify({ err7, res3, res4, task: { doneAppliedAt: sameTask.doneAppliedAt, doneApplyResult: sameTask.doneApplyResult, warning: sameTask.doneApplyWarning } }));

  // 8) 标题修复闭环：失败落盘 titleRepair → patrol 同 cid 重试成功 → 清空并释放保护
  const a7 = 'reg-repair-0111a';
  const target7 = 'Done-T-0307 新标题';
  seedTestAgent(a7, {
    code: 'T-0307', version: '0.11.1', conversationId: CID_G, title: '旧标题', originalTitle: '新标题',
    createdBy: 'mcp', done: true,
    bindings: [{ seq: 1, cid: CID_G, code: 'T-0307', title: '新标题', status: 'active', createdBy: 'mcp' }],
    titleRepair: { cid: CID_G, title: target7, fromTitle: '旧标题', kind: 'done', attempts: 0, maxAttempts: 3, pageId: 'page-g', nextAt: '2000-01-01T00:00:00.000Z' },
  });
  const repairCalls7 = [];
  const audits7 = [];
  const pr7 = await processPendingTitleRepairs({
    now: Date.now(),
    findPage: async () => ({ target: { id: 'page-g', webSocketDebuggerUrl: 'ws://fake-g' }, meta: {} }),
    readTitle: async () => '旧标题',
    rename: async (ws, title, cid) => { repairCalls7.push({ ws, title, cid }); return { ok: true, title }; },
    audit: (e) => audits7.push(e),
  });
  const after7 = listAgentRecords()[a7];
  ok('title-repair-success-clears',
    pr7.checked === 1 && pr7.repaired === 1 && pr7.failed === 0
    && repairCalls7.length === 1 && repairCalls7[0].cid === CID_G && repairCalls7[0].title === target7
    && after7.title === target7 && after7.renamed === true && !after7.titleRepair
    && audits7.some((e) => e && e.action === 'title-repair-ok' && e.mode === 'renamed' && e.cid === CID_G),
    JSON.stringify({ pr7, repairCalls7, after7: { title: after7.title, renamed: after7.renamed, titleRepair: after7.titleRepair }, audits7 }));

  // 9) 页面标题已是目标：读回即成功，不再开改名弹窗
  const a8 = 'reg-repair-0111b';
  seedTestAgent(a8, {
    code: 'T-0308', version: '0.11.1', conversationId: CID_H, title: '', originalTitle: '新标题',
    createdBy: 'mcp', done: true,
    bindings: [{ seq: 1, cid: CID_H, code: 'T-0308', title: '', status: 'active', createdBy: 'mcp' }],
    titleRepair: { cid: CID_H, title: 'Done-T-0308 新标题', fromTitle: '', kind: 'done', attempts: 0, maxAttempts: 3, pageId: 'page-h', nextAt: '2000-01-01T00:00:00.000Z' },
  });
  let renameCalls8 = 0;
  const audits8 = [];
  const pr8 = await processPendingTitleRepairs({
    now: Date.now(),
    findPage: async () => ({ target: { id: 'page-h', webSocketDebuggerUrl: 'ws://fake-h' }, meta: {} }),
    readTitle: async () => 'Done-T-0308 新标题',
    rename: async () => { renameCalls8++; return { ok: true }; },
    audit: (e) => audits8.push(e),
  });
  const after8 = listAgentRecords()[a8];
  ok('title-repair-readback-no-modal',
    pr8.repaired === 1 && renameCalls8 === 0
    && after8.title === 'Done-T-0308 新标题' && !after8.titleRepair
    && audits8.some((e) => e && e.action === 'title-repair-ok' && e.mode === 'readback'),
    JSON.stringify({ pr8, renameCalls8, after8: { title: after8.title, titleRepair: after8.titleRepair }, audits8 }));

  // 10) 改名失败重试有上限；达到上限放弃并留痕，不再无限循环
  const a9 = 'reg-repair-0111c';
  seedTestAgent(a9, {
    code: 'T-0309', version: '0.11.1', conversationId: CID_I, title: '旧标题', originalTitle: '新标题',
    createdBy: 'mcp', done: true,
    bindings: [{ seq: 1, cid: CID_I, code: 'T-0309', title: '旧标题', status: 'active', createdBy: 'mcp' }],
    titleRepair: { cid: CID_I, title: 'Done-T-0309 新标题', fromTitle: '旧标题', kind: 'done', attempts: 0, maxAttempts: 2, pageId: 'page-i', nextAt: '2000-01-01T00:00:00.000Z' },
  });
  const audits9 = [];
  const failOpts9 = {
    findPage: async () => ({ target: { id: 'page-i', webSocketDebuggerUrl: 'ws://fake-i' }, meta: {} }),
    readTitle: async () => '旧标题',
    rename: async () => ({ ok: false, error: 'no-confirm' }),
    audit: (e) => audits9.push(e),
  };
  const pr9a = await processPendingTitleRepairs({ ...failOpts9, now: Date.now() });
  const mid9 = listAgentRecords()[a9];
  const nextAt9 = Date.parse((mid9.titleRepair && mid9.titleRepair.nextAt) || '') || 0;
  const pr9b = await processPendingTitleRepairs({ ...failOpts9, now: nextAt9 + 1 });
  const after9 = listAgentRecords()[a9];
  const pr9c = await processPendingTitleRepairs({ ...failOpts9, now: nextAt9 + 100000 });
  ok('title-repair-bounded-abandon',
    pr9a.failed === 1 && mid9.titleRepair && Number(mid9.titleRepair.attempts) === 1 && nextAt9 > Date.now() - 1000
    && pr9b.failed === 1 && !after9.titleRepair && after9.title === '旧标题'
    && pr9c.checked === 0
    && audits9.some((e) => e && e.action === 'title-repair-failed' && e.attempts === 1)
    && audits9.some((e) => e && e.action === 'title-repair-abandoned' && e.attempts === 2),
    JSON.stringify({ pr9a, mid9: mid9.titleRepair, pr9b, after9: { title: after9.title, titleRepair: after9.titleRepair }, pr9c, audits9 }));

  // 11) 会话已移走/用户外部改标题：修复直接放弃，绝不误改
  const a10 = 'reg-repair-0111d';
  seedTestAgent(a10, {
    code: 'T-0310', version: '0.11.1', conversationId: CID_J, title: '新会话', originalTitle: '新标题',
    createdBy: 'mcp', done: false,
    bindings: [{ seq: 1, cid: CID_J, code: 'T-0310', title: '新会话', status: 'active', createdBy: 'mcp' }],
    titleRepair: { cid: CID_K, title: 'Done-T-0310 旧会话', fromTitle: '旧标题', kind: 'done', attempts: 0, maxAttempts: 3, pageId: 'page-k', nextAt: '2000-01-01T00:00:00.000Z' },
  });
  let renameCalls10 = 0;
  const audits10 = [];
  const pr10 = await processPendingTitleRepairs({
    now: Date.now(),
    findPage: async () => ({ target: { id: 'page-k', webSocketDebuggerUrl: 'ws://fake-k' }, meta: {} }),
    readTitle: async () => '旧标题',
    rename: async () => { renameCalls10++; return { ok: true, title: 'x' }; },
    audit: (e) => audits10.push(e),
  });
  const after10 = listAgentRecords()[a10];
  ok('title-repair-session-moved-dropped',
    pr10.dropped === 1 && renameCalls10 === 0 && !after10.titleRepair
    && after10.title === '新会话' && after10.conversationId === CID_J
    && audits10.some((e) => e && e.action === 'title-repair-dropped' && e.reason === 'session-moved'),
    JSON.stringify({ pr10, renameCalls10, after10: { title: after10.title, titleRepair: after10.titleRepair, cid: after10.conversationId }, audits10 }));

  // 12) autoRenameSession 失败也会落 titleRepair；成功则清除（不改新会话）
  const a11 = 'reg-repair-0111e';
  seedTestAgent(a11, {
    code: 'T-0311', version: '0.11.1', conversationId: CID_K, title: '', originalTitle: 'M 守卫连通测试',
    createdBy: 'mcp', done: false,
    bindings: [{ seq: 1, cid: CID_K, code: 'T-0311', title: '', status: 'active', createdBy: 'mcp' }],
  });
  const bgAudits = [];
  configureTitleTest({
    visibleTitles: [],
    readSelectedTitle: async () => '旧标题',
    renameImpl: async () => ({ ok: false, error: 'save-failed' }),
    titleIsSameImpl: async () => false,
    retryDelayMs: 1,
    audit: (e) => bgAudits.push(e),
    sync: (id, patch) => syncAgentSession(id, patch, {}),
  });
  const ar1 = await autoRenameSession(a11, 'ws://fake-bg', '新标题摘要', CID_K, false, { currentTitle: '旧标题', pageId: 'page-bg' });
  const after11a = listAgentRecords()[a11];
  configureTitleTest({
    visibleTitles: [],
    readSelectedTitle: async () => '旧标题',
    renameImpl: async (ws, title) => ({ ok: true, title }),
    titleIsSameImpl: async () => false,
    audit: (e) => bgAudits.push(e),
    sync: (id, patch) => syncAgentSession(id, patch, {}),
  });
  const ar2 = await autoRenameSession(a11, 'ws://fake-bg', '新标题摘要', CID_K, false, { currentTitle: '旧标题', pageId: 'page-bg' });
  const after11b = listAgentRecords()[a11];
  ok('auto-rename-failure-queues-repair',
    ar1 && ar1.ok === false
    && after11a.titleRepair && after11a.titleRepair.cid === CID_K && after11a.titleRepair.kind === 'name'
    && !!after11a.titleRepair.title && after11a.titleRepair.title !== '旧标题'
    && ar2 && ar2.ok === true
    && after11b.title && after11b.title !== '旧标题' && !after11b.titleRepair
    && bgAudits.some((e) => e && e.action === 'rename-failed')
    && bgAudits.some((e) => e && e.action === 'rename-ok'),
    JSON.stringify({ ar1, after11a: { title: after11a.title, titleRepair: after11a.titleRepair }, ar2, after11b: { title: after11b.title, titleRepair: after11b.titleRepair }, bgAudits: bgAudits.map((e) => e && e.action) }));

  // 13) 重名：Done 标题与侧栏已有会话重名时，先加唯一后缀，不硬撞
  const a12 = 'reg-rename-0111f';
  seedTestAgent(a12, {
    code: 'T-0312', version: '0.11.1', conversationId: CID_L, title: '旧标题', originalTitle: 'M 守卫连通测试',
    createdBy: 'mcp', done: false,
    bindings: [{ seq: 1, cid: CID_L, code: 'T-0312', title: '旧标题', status: 'active', createdBy: 'mcp' }],
  });
  const rec12 = listAgentRecords()[a12];
  const baseDone12 = doneTitleOf(rec12);
  const calls12 = [];
  configureTitleTest({
    records: undefined,
    readUrl: async () => 'https://chatglm.cn/chat/general/' + CID_L,
    visibleTitles: [baseDone12],
    readSelectedTitle: async () => '旧标题',
    renameImpl: async (ws, title, cid) => { calls12.push({ title, cid }); return { ok: true, title }; },
    titleIsSameImpl: async () => false,
    retryDelayMs: 1,
    audit: () => {},
  });
  let err12 = '';
  try { await markAgentDone(a12, 'ws://127.0.0.1:1/dead', 'target-0111f', CID_L); } catch (e) { err12 = String((e && e.message) || e); }
  const after12 = listAgentRecords()[a12];
  ok('mark-done-title-collision-unique',
    err12 === '' && calls12.length === 1 && calls12[0].cid === CID_L
    && calls12[0].title !== baseDone12 && calls12[0].title.startsWith(baseDone12) && /-\d{4}$/.test(calls12[0].title)
    && after12.title === calls12[0].title && after12.done === true,
    JSON.stringify({ err12, baseDone12, calls12, title: after12.title }));

  // 14) 外部/用户既有会话绝不能被插件改名为 Done
  const a13 = 'reg-rename-0111g';
  seedTestAgent(a13, {
    code: 'T-0313', version: '0.11.1', conversationId: CID_M, title: '用户既有标题', originalTitle: '用户既有标题',
    createdBy: 'external', done: false,
    bindings: [{ seq: 1, cid: CID_M, code: 'T-0313', title: '用户既有标题', status: 'active', createdBy: 'external' }],
  });
  let externalCalls = 0;
  const audits13 = [];
  configureTitleTest({
    readUrl: async () => 'https://chatglm.cn/chat/general/' + CID_M,
    visibleTitles: [],
    readSelectedTitle: async () => '用户既有标题',
    renameImpl: async () => { externalCalls++; return { ok: true }; },
    titleIsSameImpl: async () => false,
    retryDelayMs: 1,
    audit: (e) => audits13.push(e),
  });
  let md13 = true;
  try { md13 = await markAgentDone(a13, 'ws://127.0.0.1:1/dead', 'target-0111g', CID_M); } catch { /* ignore */ }
  const after13 = listAgentRecords()[a13];
  ok('mark-done-external-never-renamed',
    md13 === false && externalCalls === 0 && after13.done === false && after13.title === '用户既有标题'
    && audits13.some((e) => e && e.action === 'mark-done-skipped' && e.reason === 'external-session'),
    JSON.stringify({ md13, externalCalls, after13: { done: after13.done, title: after13.title }, audits13 }));

  // 15) 修复期间用户已手动改标题：不覆盖用户标题，放弃修复
  const a14 = 'reg-repair-0111f';
  seedTestAgent(a14, {
    code: 'T-0314', version: '0.11.1', conversationId: CID_N, title: '旧标题', originalTitle: '新标题',
    createdBy: 'mcp', done: true,
    bindings: [{ seq: 1, cid: CID_N, code: 'T-0314', title: '旧标题', status: 'active', createdBy: 'mcp' }],
    titleRepair: { cid: CID_N, title: 'Done-T-0314 新标题', fromTitle: '旧标题', kind: 'done', attempts: 0, maxAttempts: 3, pageId: 'page-n', nextAt: '2000-01-01T00:00:00.000Z' },
  });
  let repairCalls14 = 0;
  const audits14 = [];
  const pr14 = await processPendingTitleRepairs({
    now: Date.now(),
    findPage: async () => ({ target: { id: 'page-n', webSocketDebuggerUrl: 'ws://fake-n' }, meta: {} }),
    readTitle: async () => '用户手动标题',
    rename: async () => { repairCalls14++; return { ok: true }; },
    audit: (e) => audits14.push(e),
  });
  const after14 = listAgentRecords()[a14];
  ok('title-repair-user-title-changed-dropped',
    pr14.dropped === 1 && repairCalls14 === 0 && !after14.titleRepair
    && after14.title === '用户手动标题'
    && audits14.some((e) => e && e.action === 'title-repair-dropped' && e.reason === 'title-changed'),
    JSON.stringify({ pr14, repairCalls14, after14: { title: after14.title, titleRepair: after14.titleRepair }, audits14 }));

  // 16) 非重试错误（目标会话不匹配/选中错误）不再连续二次打开弹窗
  const a15 = 'reg-rename-0111h';
  seedTestAgent(a15, {
    code: 'T-0315', version: '0.11.1', conversationId: OLD_CID, title: '旧标题', originalTitle: 'M 守卫连通测试',
    createdBy: 'mcp', done: false,
    bindings: [{ seq: 1, cid: OLD_CID, code: 'T-0315', title: '旧标题', status: 'active', createdBy: 'mcp' }],
  });
  let calls15 = 0;
  const audits15 = [];
  configureTitleTest({
    readUrl: async () => 'https://chatglm.cn/chat/general/' + OLD_CID,
    visibleTitles: [],
    readSelectedTitle: async () => '旧标题',
    renameImpl: async () => { calls15++; return { ok: false, error: 'rename-target-mismatch' }; },
    titleIsSameImpl: async () => false,
    retryDelayMs: 1,
    audit: (e) => audits15.push(e),
  });
  let err15 = '';
  try { await markAgentDone(a15, 'ws://127.0.0.1:1/dead', 'target-0111h', OLD_CID); } catch (e) { err15 = String((e && e.message) || e); }
  ok('mark-done-nonretryable-single-attempt',
    err15 === '' && calls15 === 1
    && audits15.some((e) => e && e.action === 'rename-failed' && /rename-target-mismatch/.test(String(e.error || ''))),
    JSON.stringify({ err15, calls15, audits: audits15.map((e) => ({ a: e && e.action, e: e && e.error })) }));
  configureTitleTest(null);
} finally {
  configureTitleTest(null);
  configureCdpTest({ port: 0 });
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ }
}

console.log(JSON.stringify({ pass, fail }));
process.exitCode = fail ? 1 : 0;
