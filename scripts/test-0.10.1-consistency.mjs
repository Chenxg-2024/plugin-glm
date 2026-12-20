// 0.10.1 极速摘要/请求哈希兼容：fast-digest JS 回退与 fileContentDigest 完全一致；computeRequestHash 与旧算法逐字节一致。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { computeRequestHash, fileContentDigest, normalizeRootDir, normalizeRequestText, dedupAgentScope } from './lib/request-dedup.mjs';
import { digestFiles, scanTree, fastCoreStatus } from './lib/fast-digest.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-0101-cons-'));
let pass = 0, fail = 0;
const ok = (name, cond, extra = '') => { if (cond) { pass++; console.log('PASS ' + name); } else { fail++; console.log('FAIL ' + name + (extra ? ' :: ' + String(extra).slice(0, 900) : '')); } };

try {
  const fa = path.join(TMP, 'a.txt'); const fb = path.join(TMP, 'b.txt');
  fs.writeFileSync(fa, 'hello world\n'.repeat(40), 'utf8');
  fs.writeFileSync(fb, 'second file content', 'utf8');
  const oldA = fileContentDigest(fa);
  const oldB = fileContentDigest(fb);
  const jsDig = await digestFiles([fa, fb], { jsOnly: true });
  const autoDig = await digestFiles([fa, fb]);
  const sameDigest = (d) => d.path === oldB.path && d.name === 'b.txt' && d.size === oldB.size && d.sha256 === oldB.sha256;
  ok('fast-digest-js-matches-fileContentDigest', jsDig.length === 2 && jsDig[0].path === oldA.path && jsDig[0].size === oldA.size && jsDig[0].sha256 === oldA.sha256 && sameDigest(jsDig[1]), JSON.stringify(jsDig));
  ok('fast-digest-auto-fallback-equal', autoDig.length === 2 && autoDig[1].sha256 === oldB.sha256, JSON.stringify(autoDig));
  const fc = fastCoreStatus();
  ok('fast-core-status-shape', typeof fc.enabled === 'boolean' && typeof fc.native === 'boolean', JSON.stringify(fc));

  const scan = await scanTree(TMP, ['a.txt', 'b.txt']);
  ok('scanTree-js-and-auto', scan.length === 2 && scan[0].sha256 === oldA.sha256 && scan[1].sha256 === oldB.sha256 && scan[0].rel === 'a.txt', JSON.stringify(scan));

  let notFound = false;
  try { await digestFiles([path.join(TMP, 'missing.txt')]); } catch (e) { notFound = /文件不存在/.test(String(e && e.message || e)); }
  ok('digest-missing-file-error', notFound);

  // 旧 computeRequestHash 算法逐字节复算（用 fast-digest 写 canonical JSON 临时文件的摘要，避免测试内直接实现哈希）
  const params = { tool: 'glm_review', agentId: 'plugin-review-abc-1234', kind: 'review', root: ROOT, version: '3.11.7', batch: 'R7', title: 'Test Title', prompt: '', instruction: '请评审 guard  v3.11.7\r\n附件', files: [fa, fb], done: false, model: 'GLM-5.4', allowExternal: false };
  const rows = [oldA, oldB].map((d) => ({ path: d.path, name: d.name, size: d.size, sha256: d.sha256 }));
  const canonical = {
    tool: 'glm_review', kind: 'review', agentScope: dedupAgentScope(params.agentId, params.kind), root: normalizeRootDir(params.root),
    version: params.version, batch: params.batch, title: normalizeRequestText(params.title), prompt: normalizeRequestText(params.prompt), instruction: normalizeRequestText(params.instruction),
    files: rows.sort((a, b) => a.path.localeCompare(b.path) || a.name.localeCompare(b.name) || a.sha256.localeCompare(b.sha256) || a.size - b.size),
    model: params.model, allowExternal: !!params.allowExternal, done: !!params.done,
  };
  const jsonPath = path.join(TMP, 'canonical.json');
  fs.writeFileSync(jsonPath, JSON.stringify(canonical), 'utf8');
  const jsonDig = await digestFiles([jsonPath], { jsOnly: true });
  const expected = 'sha256:' + jsonDig[0].sha256;
  const h1 = await computeRequestHash(params);
  const h2 = await computeRequestHash({ ...params, fileDigests: rows });
  ok('computeRequestHash-matches-legacy-algorithm', h1 === expected && h2 === expected, JSON.stringify({ h1, h2, expected }));
  // P2-3：≤32 文件但总字节 >512KiB 不走同步快路径（回退严格解析/异步读），结果仍与 fileContentDigest 一致。
  const big = path.join(TMP, 'big.bin');
  fs.writeFileSync(big, Buffer.alloc(600 * 1024, 7));
  const bigOld = fileContentDigest(big);
  const bigDig = await digestFiles([big], { jsOnly: true });
  ok('fast-digest-large-smallbatch-fallback', bigDig.length === 1 && bigDig[0].sha256 === bigOld.sha256 && bigDig[0].size === bigOld.size && bigDig[0].path === bigOld.path, JSON.stringify({ bigDig, bigOld }));
  // P2-4：fileDigests 必须与 files 对齐（name/size/sha256），伪造/错位摘要直接拒绝。
  let forgedErr = '';
  try { await computeRequestHash({ ...params, files: [fa, fb], fileDigests: [{ ...oldA, size: oldA.size + 1 }, oldB] }); } catch (e) { forgedErr = String(e && e.message || e); }
  ok('computeRequestHash-fileDigests-misaligned-rejected', /不对齐/.test(forgedErr), forgedErr);
  let missingHashErr = false;
  try { await computeRequestHash({ ...params, files: [path.join(TMP, 'nope.txt')] }); } catch (e) { missingHashErr = /文件不存在/.test(String(e && e.message || e)); }
  ok('computeRequestHash-missing-file', missingHashErr);
} finally {
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ }
}
console.log(JSON.stringify({ pass, fail }));
process.exitCode = fail ? 1 : 0;
