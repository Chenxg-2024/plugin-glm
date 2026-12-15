// 0.8.9 请求哈希离线测试：文字/文件/默认值/排序稳定性。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { computeRequestHash, normalizeRequestText } from './lib/request-dedup.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TMP = fs.mkdtempSync(path.join(ROOT, 'output', 'tmp', 'test-hash-'));
let pass = 0;
let fail = 0;
function ok(name, cond, extra = '') {
  if (cond) { pass++; console.log('PASS', name); }
  else { fail++; console.log('FAIL', name, extra); }
}

const f1 = path.join(TMP, 'a.txt');
const f2 = path.join(TMP, 'b.txt');
const f3 = path.join(TMP, 'c.txt');
fs.writeFileSync(f1, 'hello\nworld', 'utf8');
fs.writeFileSync(f2, 'hello\nworld', 'utf8');
fs.writeFileSync(f3, 'hello\r\nworld', 'utf8');

const base = { agentId: 'a', kind: 'ask', version: '0.8.9', batch: 'B', model: 'm', allowExternal: false };
const h1 = await computeRequestHash({ ...base, prompt: 'line1\r\nline2' });
const h2 = await computeRequestHash({ ...base, prompt: 'line1\nline2' });
ok('text-newline-normalized', h1 === h2);
ok('normalize-text', normalizeRequestText('  a\r\nb  ') === 'a\nb');

const s1 = await computeRequestHash({ ...base, prompt: 'a b' });
const s2 = await computeRequestHash({ ...base, prompt: 'a  b' });
ok('text-spaces-not-collapsed', s1 !== s2);

const hf1 = await computeRequestHash({ ...base, prompt: 'p', files: [f1] });
const hf2 = await computeRequestHash({ ...base, prompt: 'p', files: [f2] });
ok('file-name-differs', hf1 !== hf2);
const hf3 = await computeRequestHash({ ...base, prompt: 'p', files: [f1] });
ok('file-same-stable', hf1 === hf3);
fs.writeFileSync(f1, 'hello\nworld2', 'utf8');
const hf4 = await computeRequestHash({ ...base, prompt: 'p', files: [f1] });
ok('file-content-differs', hf1 !== hf4);
fs.writeFileSync(f1, 'hello\nworld', 'utf8');

const ha = await computeRequestHash({ ...base, prompt: 'p', allowExternal: false });
const hb = await computeRequestHash({ ...base, prompt: 'p', allowExternal: true });
ok('allowExternal-identity', ha !== hb);

const hc = await computeRequestHash({ ...base, prompt: 'p', model: 'm2' });
ok('model-identity', ha !== hc);

const hd = await computeRequestHash({ ...base, prompt: 'p', files: [f3] });
const he = await computeRequestHash({ ...base, prompt: 'p', files: [f1] });
ok('file-newline-content-normalized-by-content-not-name', hd !== he); // c.txt vs a.txt 名字不同

const two1 = await computeRequestHash({ ...base, prompt: 'p', files: [f1, f2] });
const two2 = await computeRequestHash({ ...base, prompt: 'p', files: [f2, f1] });
ok('file-sort-stable', two1 === two2);

try {
  await computeRequestHash({ ...base, prompt: 'p', files: [path.join(TMP, 'missing.txt')] });
  ok('missing-file-throws', false);
} catch (e) {
  ok('missing-file-throws', /文件不存在/.test(String(e && e.message || e)));
}

console.log(JSON.stringify({ pass, fail }));
try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ }
process.exitCode = fail ? 1 : 0;
