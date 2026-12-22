// fixed-v4 会话复用治理 + 标题长度回归（无 Chrome，无真实 GLM）。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { configureTaskStorage, getTask } from './lib/task-store.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TMP = path.join(ROOT, 'output', 'tmp', 'review-reuse-' + process.pid);
fs.mkdirSync(TMP, { recursive: true });
configureTaskStorage({ file: path.join(TMP, 'tasks.json'), logFile: path.join(TMP, 'scheduler.log') });
let pass = 0;
let fail = 0;
const ok = (name, cond, extra = '') => { if (cond) { pass++; console.log('PASS', name); } else { fail++; console.log('FAIL', name, extra); } };
const writeProj = (name, extra = {}) => {
  const dir = path.join(TMP, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name, ...extra }), 'utf8');
  const f = path.join(dir, 'PLAN.md');
  fs.writeFileSync(f, '# plan\n', 'utf8');
  return f;
};

const { reviewSessionAgentId, buildSessionTitle, runTool, configureReviewReuseTest } = await import('./lib/server-tools.mjs');
const srvSrc = fs.readFileSync(path.join(ROOT, 'scripts', 'lib', 'server-tools.mjs'), 'utf8');
const projA = writeProj('proj-a');
const projB = writeProj('proj-b');
const a4 = reviewSessionAgentId([projA], '0.8.10', 'project');
const a4b = reviewSessionAgentId([projA], '0.8.10', 'project');
const a3 = reviewSessionAgentId([projA], '0.8.10-fixed-v3', 'project');
const a11 = reviewSessionAgentId([projA], '0.9.0', 'project');
const b4 = reviewSessionAgentId([projB], '0.8.10', 'project');
ok('canonical-stable', a4 === a4b && /^plugin-review-[0-9a-f]{6}-[0-9a-f]{4}$/.test(a4), a4);
ok('canonical-version-normalized', a4 === a3, a4 + ' vs ' + a3);
ok('canonical-version-diff', a4 !== a11, a4 + ' vs ' + a11);
ok('canonical-project-diff', a4 !== b4, a4 + ' vs ' + b4);
ok('mode-agent-empty', reviewSessionAgentId([projA], '0.8.10', 'agent') === '', 'agent');
ok('mode-fixed', reviewSessionAgentId([projA], '0.8.10', 'fixed') === 'plugin-review-fixed', 'fixed');

const t1 = buildSessionTitle('M-0482', '锁统一测试', { version: '0.8.10', date: '1215' });
ok('title-v4-format', t1 === 'M-0482 0.8.10 锁统一测试 1215', t1);
ok('title-v4-len', [...t1].length <= 30, String([...t1].length));
const t2 = buildSessionTitle('M-10000', '十个字的摘要内容测试', { version: '0.8.10', date: '1215' });
ok('title-5digit-len', [...t2].length <= 30 && t2.startsWith('M-10000 0.8.10 '), t2 + ' len=' + [...t2].length);
const t3 = buildSessionTitle('M-0482', '锁统一测试', { version: '0.8.10', date: '1215', suffix: '-1830' });
ok('title-suffix-len', [...t3].length <= 30 && t3.includes('1215'), t3 + ' len=' + [...t3].length);
ok('title-legacy-compat', buildSessionTitle('M-10000', 'x') === 'M-10000 x', buildSessionTitle('M-10000', 'x'));

// 0.10.1：校验/无可执行内容不创建任务（v0.5）；canonical 归并规则由 reviewSessionAgentId 单测覆盖。
const r1 = await runTool('caller-a', 'glm_review', { version: '0.8.10-fixed-v4', files: ['does-not-exist.md'], instruction: '', done: true, isolate: true, async: true });
const r2 = await runTool('caller-b', 'glm_review', { version: '0.8.10-fixed-v4', files: ['does-not-exist.md'], instruction: '', done: true, async: true });
const rc = await runTool('caller-a', 'glm_review', { requestedAgentId: 'caller-a', version: '0.8.10-fixed-v4', files: ['does-not-exist.md'], instruction: '', async: true });
ok('run-review-validation-no-task', r1.ok === false && r1.accepted === false && r1.pending === false && r1.errorCode === 'no-content' && r1.result === null && !('taskId' in r1) && r2.accepted === false && rc.accepted === false, JSON.stringify({ r1, r2, rc }));
const a4b2 = reviewSessionAgentId([projA], '0.8.10', 'project');
ok('run-review-canonical-same', a4 === a4b2 && /^plugin-review-/.test(a4), JSON.stringify({ a1: a4, a2: a4b2 }));
const agentMode = reviewSessionAgentId([projA], '0.8.10', 'agent');
ok('run-review-agent-mode', agentMode === '' && a4 !== reviewSessionAgentId([projB], '0.8.10', 'project'), JSON.stringify({ agentMode, a4 }));
ok('static-batch-exempt', srvSrc.includes("&& !/^plugin-review-/.test(agentId)) reason = 'batch-changed'"), 'batch strict exempt');
ok('static-reopen', /review-reopen/.test(srvSrc) && /reopened: true/.test(srvSrc), 'review reopen audit');
ok('static-resume-requested', /requestedAgentId: String\(merged\.requestedAgentId/.test(srvSrc), 'task create carries requestedAgentId');
ok('static-reserved-prefix', /reviewReuse=agent 时禁止调用方使用该前缀/.test(srvSrc), 'reserved prefix fail-closed');
ok('static-done-reopen-title', srvSrc.includes("pn.done && pn.code === rec.code"), 'Done title reopen guard');
ok('static-agent-limit-exempt', srvSrc.includes("!/^plugin-review-/.test(id)"), 'checkAgentLimit exempt');
ok('static-review-stale-auto-rotate', /async function rotateStaleReviewSession\(/.test(srvSrc) && srvSrc.includes('review-session-auto-rotated') && /guard = await rotateStaleReviewSession\(agentId, guard, page, ws\)/.test(srvSrc) && srvSrc.includes('review-session-rotate-failed'), 'stale review session auto rotate');
const storeSrc = fs.readFileSync(path.join(ROOT, 'scripts', 'lib', 'task-store.mjs'), 'utf8');
ok('static-retry-scheduled-dedupe', storeSrc.includes('taskStoreLastRetrySig') && /taskStoreLastRetrySig\.get\(taskId\) !== sig/.test(storeSrc), 'retry-scheduled dedupe');

console.log(JSON.stringify({ pass, fail }));
try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ }
process.exitCode = fail ? 1 : 0;
