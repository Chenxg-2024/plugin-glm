// 0.8.10-fixed 接受层单测：格式不对自动修复，不直接退回。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { repairTaskInput, normalizeVersionString, sanitizeTitle, sanitizeAgentId, sanitizeBatch, redactLocalPaths } from './lib/task-repair.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
fs.mkdirSync(path.join(ROOT, 'output', 'tmp'), { recursive: true });
const TMP = fs.mkdtempSync(path.join(ROOT, 'output', 'tmp', 'test-repair-'));
const realFile = path.join(TMP, 'a.txt');
fs.writeFileSync(realFile, 'hello', 'utf8');

let pass = 0;
let fail = 0;
const ok = (name, cond, extra = '') => {
  if (cond) { pass++; console.log('PASS', name); } else { fail++; console.log('FAIL', name, extra); }
};

ok('version-suffix', normalizeVersionString('0.8.10-fixed', '9.9.9').version === '0.8.10', normalizeVersionString('0.8.10-fixed', '9.9.9').version);
ok('version-v1-fallback', normalizeVersionString('v1', '0.8.10').version === '0.8.10', normalizeVersionString('v1', '0.8.10').version);
ok('agent-normalized', sanitizeAgentId('a b@c').agentId === 'a-b-c', sanitizeAgentId('a b@c').agentId);
ok('agent-generated', /^agent-/.test(sanitizeAgentId('').agentId), sanitizeAgentId('').agentId);
ok('batch-normalized', sanitizeBatch('D 1/2!').batch === 'D-1-2-', sanitizeBatch('D 1/2!').batch);
ok('title-wrong-code-dropped', sanitizeTitle('T-9001 自检', 'M-0008').title === '自检', sanitizeTitle('T-9001 自检', 'M-0008').title);
ok('title-done-stripped', sanitizeTitle('Done-M-0008 收尾', 'M-0008').title === 'M-0008 收尾', sanitizeTitle('Done-M-0008 收尾', 'M-0008').title);
ok('title-truncated', sanitizeTitle('x'.repeat(80), '').title.length === 30, String(sanitizeTitle('x'.repeat(80), '').title.length));
ok('path-redacted', !/D:\\/.test(redactLocalPaths('见 D:\\work\\a.txt').text), redactLocalPaths('见 D:\\work\\a.txt').text);

const r1 = repairTaskInput({
  name: 'glm_ask', agentId: 'agent bad', serverVersion: '0.8.10', code: 'M-0008',
  args: { version: '0.8.10-fixed', batch: 'D 1', title: 'T-9001 自检', prompt: '看 D:\\x\\y.txt 并回复', timeoutSec: 9999, async: 'true' },
  fileExists: (p) => fs.existsSync(p),
});
ok('ask-repaired-ok', r1.ok === true, JSON.stringify(r1.fatal));
ok('ask-version', r1.args.version === '0.8.10', r1.args.version);
ok('ask-agent', r1.agentId === 'agent-bad', r1.agentId);
ok('ask-title', r1.args.title === '自检', r1.args.title);
ok('ask-path', !/D:\\/.test(r1.args.prompt) && /已移除/.test(r1.args.prompt), r1.args.prompt);
ok('ask-timeout-clamped', r1.args.timeoutSec === 1800, String(r1.args.timeoutSec));
ok('ask-async-coerced', r1.args.async === true, String(r1.args.async));
ok('ask-repairs-not-empty', r1.repairs.length >= 5, String(r1.repairs.length));

const r2 = repairTaskInput({ name: 'glm_ask', agentId: 'a1', serverVersion: '0.8.10', args: {} });
ok('ask-no-content-fatal', r2.ok === false && r2.fatal === 'no-content', JSON.stringify({ ok: r2.ok, fatal: r2.fatal }));

const r3 = repairTaskInput({ name: 'glm_review', agentId: 'a1', serverVersion: '0.8.10', args: { instruction: '审核这段文字', files: ['D:\\no\\such.txt'] }, fileExists: (p) => fs.existsSync(p) });
ok('review-missing-file-filtered', r3.ok === true && r3.args.files.length === 0, JSON.stringify(r3.args.files));
ok('review-as-text-continues', /文字评审/.test(JSON.stringify(r3.repairs)), JSON.stringify(r3.repairs));

const r4 = repairTaskInput({ name: 'glm_review', agentId: 'a1', serverVersion: '0.8.10', args: { instruction: '审核', files: realFile }, fileExists: (p) => fs.existsSync(p) });
ok('review-real-file-kept', r4.ok === true && r4.args.files.length === 1 && r4.args.files[0] === realFile, JSON.stringify(r4.args.files));
ok('review-array-from-string', Array.isArray(r4.args.files), typeof r4.args.files);

const longText = 'x'.repeat(80000);
const r5 = repairTaskInput({ name: 'glm_ask', agentId: 'a1', serverVersion: '0.8.10', args: { prompt: longText } });
ok('long-text-clipped', r5.ok === true && r5.args.prompt.length === 75000, String(r5.args.prompt.length));

const r6 = repairTaskInput({ name: 'glm_new_chat', agentId: 'a1', serverVersion: '0.8.10', args: { title: '换话题', reason: 'new-topic' } });
ok('non-dedup-tool-ok', r6.ok === true && r6.args.title === '换话题', JSON.stringify(r6.args));

const r7 = repairTaskInput({ name: 'glm_status', agentId: '', serverVersion: '0.8.10', args: {} });
ok('status-agent-default', r7.agentId === 'default', r7.agentId);
const r8 = repairTaskInput({ name: 'glm_ask', agentId: '', serverVersion: '0.8.10', args: { prompt: 'x' } });
ok('ask-agent-generated', /^agent-/.test(r8.agentId), r8.agentId);
const r9 = repairTaskInput({ name: 'glm_ask', agentId: 'a1', serverVersion: '0.8.10', args: { prompt: 'x', async: 'false', done: 'maybe' } });
ok('bool-false', r9.args.async === false, String(r9.args.async));
ok('bool-invalid-dropped', r9.args.done === undefined, String(r9.args.done));

console.log(JSON.stringify({ pass, fail }));
if (fail > 0) process.exitCode = 1;
