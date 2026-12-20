// 0.10.1 限制预检：instruction 截断/单文件 20MiB/21 文件/总 64MiB/重复 (basename,size)/__ 保留前缀（零副作用）。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { configureTaskStorage, readTasks } from './lib/task-store.mjs';
import { configureDiagnosticsStorage } from './lib/task-diagnostics.mjs';
import { runTool, configureKickTest, configureLaunchTest } from './lib/server-tools.mjs';
import { repairTaskInput } from './lib/task-repair.mjs';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-0101-limits-'));
let pass = 0, fail = 0;
const ok = (name, cond, extra = '') => { if (cond) { pass++; console.log('PASS ' + name); } else { fail++; console.log('FAIL ' + name + (extra ? ' :: ' + String(extra).slice(0, 800) : '')); } };
configureTaskStorage({ file: path.join(TMP, 'tasks.json'), logFile: path.join(TMP, 'scheduler.log') });
configureDiagnosticsStorage({ dir: path.join(TMP, 'diagnostics'), lockFile: path.join(TMP, 'diagnostics.lock'), logFile: path.join(TMP, 'scheduler.log') });
configureKickTest({ disabled: true });
configureLaunchTest(() => {});

function smallFile(name, bytes) {
  const p = path.join(TMP, name);
  fs.writeFileSync(p, 'a'.repeat(bytes), 'utf8');
  return p;
}
function sparseFile(name, bytes) {
  const p = path.join(TMP, name);
  const fd = fs.openSync(p, 'w');
  try { fs.ftruncateSync(fd, bytes); } finally { fs.closeSync(fd); }
  return p;
}

try {
  // instruction 75001 → 截断 + inputRepairs
  const rep = repairTaskInput({ name: 'glm_review', agentId: 'agent-lim', args: { instruction: 'a'.repeat(75001), version: '3.11.7', batch: 'R7' }, serverVersion: '0.10.1', code: '', fileExists: () => false });
  ok('instruction-75001-truncated', rep.ok === true && String(rep.args.instruction).length === 75000 && rep.repairs.some((r) => r.field === 'instruction' && r.action === 'truncated'), JSON.stringify({ len: String(rep.args.instruction || '').length, repairs: rep.repairs }));

  // __ 保留前缀 agentId → invalid-agent（零写入）
  const ra = await runTool('__probe__', 'glm_ask', { prompt: 'hello', async: true });
  ok('reserved-agentid-invalid', ra.ok === false && ra.errorCode === 'invalid-agent' && Object.keys(readTasks().tasks || {}).length === 0, JSON.stringify(ra));

  // 21 文件 → files-too-many（默认 maxUploadFiles=20）
  const many = Array.from({ length: 21 }, (_, i) => smallFile('many-' + i + '.txt', 10 + i));
  const r21 = await runTool('agent-lim', 'glm_ask', { prompt: 'x', files: many, async: true });
  ok('files-too-many-21', r21.ok === false && r21.errorCode === 'invalid-files' && /files-too-many: 21 > 20/.test(String(r21.detail)) && r21.limits && r21.limits.maxUploadFiles === 20 && Object.keys(readTasks().tasks || {}).length === 0, JSON.stringify(r21));

  // 重复 (basename,size)：不同路径、同名同大小 → duplicate-file-entry
  const dupDir1 = path.join(TMP, 'd1'); const dupDir2 = path.join(TMP, 'd2');
  fs.mkdirSync(dupDir1, { recursive: true }); fs.mkdirSync(dupDir2, { recursive: true });
  const d1 = path.join(dupDir1, 'dup.txt'); const d2 = path.join(dupDir2, 'dup.txt');
  fs.writeFileSync(d1, 'b'.repeat(100)); fs.writeFileSync(d2, 'c'.repeat(100));
  const rdup = await runTool('agent-lim', 'glm_ask', { prompt: 'x', files: [d1, d2], async: true });
  ok('duplicate-file-entry', rdup.ok === false && rdup.errorCode === 'invalid-files' && /duplicate-file-entry/.test(String(rdup.detail)) && Object.keys(readTasks().tasks || {}).length === 0, JSON.stringify(rdup));

  // 单文件 20MiB+1 → invalid-files
  const big = sparseFile('too-big.bin', 20 * 1024 * 1024 + 1);
  const rbig = await runTool('agent-lim', 'glm_ask', { prompt: 'x', files: [big], async: true });
  ok('single-file-over-20mb', rbig.ok === false && rbig.errorCode === 'invalid-files' && /20MB/.test(String(rbig.detail)) && Object.keys(readTasks().tasks || {}).length === 0, JSON.stringify(rbig));

  // 总大小 > 64MiB（4 × 17MiB，单文件合法）→ files-total-too-large
  const sparse4 = [1, 2, 3, 4].map((i) => sparseFile('total-' + i + '.bin', 17 * 1024 * 1024));
  const rtotal = await runTool('agent-lim', 'glm_ask', { prompt: 'x', files: sparse4, async: true });
  ok('total-over-64mb', rtotal.ok === false && rtotal.errorCode === 'invalid-files' && /files-total-too-large: \d+ > 67108864/.test(String(rtotal.detail)) && Object.keys(readTasks().tasks || {}).length === 0, JSON.stringify(rtotal));
} finally {
  configureKickTest(null);
  configureLaunchTest(null);
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ }
}
console.log(JSON.stringify({ pass, fail }));
process.exitCode = fail ? 1 : 0;
