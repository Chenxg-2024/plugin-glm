// 0.8.9 请求幂等：把 agent/版本/批次/文字/文件内容一起哈希，供任务去重与结果回放。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

export function normalizeRequestText(text) {
  return String(text == null ? '' : text)
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .trim();
}

function canonicalFsPath(p) {
  let real = path.resolve(String(p));
  try { real = fs.realpathSync.native ? fs.realpathSync.native(real) : fs.realpathSync(real); } catch { /* keep resolved */ }
  let s = real.replace(/\\/g, '/');
  if (/^[A-Za-z]:/.test(s)) s = s[0].toLowerCase() + s.slice(1);
  return s;
}

const ROOT_CANON_CACHE = new Map();
export function normalizeRootDir(root = '') {
  const raw = String(root || ROOT);
  const hit = ROOT_CANON_CACHE.get(raw);
  if (hit) return hit;
  const out = canonicalFsPath(raw);
  if (ROOT_CANON_CACHE.size < 200) ROOT_CANON_CACHE.set(raw, out);
  return out;
}

// self-review 的 isolate 随机后缀不参与重复判定；其它工具使用原 agentId。
export function dedupAgentScope(agentId = '', kind = '') {
  const id = String(agentId || '').trim();
  if (String(kind || '') === 'self-review') {
    const m = id.match(/^(.*)-([0-9a-f]{4})$/i);
    if (m && /^plugin-self-review-/i.test(id)) return m[1];
  }
  return id;
}

export function resolveRequestFile(file) {
  const raw = String(file || '').trim();
  if (!raw) throw new Error('文件路径为空');
  const p = path.isAbsolute(raw) ? raw : path.resolve(ROOT, raw);
  let st;
  try { st = fs.statSync(p); } catch { throw new Error('文件不存在：' + p); }
  if (!st.isFile()) throw new Error('不是文件：' + p);
  if (st.size > 20 * 1024 * 1024) throw new Error('单文件超过 20MB：' + p);
  let realPath = p;
  try { realPath = fs.realpathSync.native ? fs.realpathSync.native(p) : fs.realpathSync(p); } catch { /* keep */ }
  return { path: p, realPath, canonicalPath: canonicalFsPath(p), size: st.size, name: path.basename(p) };
}

export function fileContentDigest(file) {
  const info = resolveRequestFile(file);
  const hash = crypto.createHash('sha256').update(fs.readFileSync(info.realPath)).digest('hex');
  return { name: info.name, size: info.size, sha256: hash, path: info.canonicalPath };
}

import { digestFiles } from './fast-digest.mjs';

export async function computeRequestHash({
  tool = '', agentId = '', kind = 'ask', root = '', version = '', batch = '', title = '',
  prompt = '', instruction = '', files = [], done = false, model = '', allowExternal = false, fileDigests = null,
  executionProfile = '',
} = {}) {
  let fileDigestsRows = [];
  if (Array.isArray(fileDigests) && fileDigests.length) {
    // P2-4：fileDigests 为内部性能参数（仅 runTool 由 digestFiles(rawFiles) 结果透传）；仍做 (name,size,sha256) 对齐校验，
    // 不与 files 对齐/摘要格式非法直接拒绝。
    const list = Array.isArray(files) ? files : [];
    if (!list.length || list.length !== fileDigests.length) throw new Error('fileDigests 与 files 数量不一致');
    fileDigestsRows = fileDigests.map((d, i) => {
      const raw = String(list[i] || '').trim();
      if (!raw) throw new Error('文件路径为空');
      const p = path.isAbsolute(raw) ? raw : path.resolve(ROOT, raw);
      let st;
      try { st = fs.statSync(p); } catch { throw new Error('文件不存在：' + p); }
      if (!st.isFile()) throw new Error('不是文件：' + p);
      if (st.size > 20 * 1024 * 1024) throw new Error('单文件超过 20MB：' + p);
      if (!d || Number(d.size) !== Number(st.size) || String(d.name || '') !== path.basename(p) || !/^[0-9a-f]{64}$/i.test(String(d.sha256 || ''))) {
        throw new Error('fileDigests 与 files 不对齐（name/size/sha256 校验失败）：' + p);
      }
      return { path: d.path, name: d.name, size: Number(d.size), sha256: String(d.sha256) };
    });
  } else {
    const list = await digestFiles(Array.isArray(files) ? files : []);
    for (const d of list) {
      fileDigestsRows.push({ path: d.path, name: d.name, size: d.size, sha256: d.sha256 });
    }
  }
  const fileDigestsCanonical = fileDigestsRows;
  const toolName = String(tool || (kind === 'review' ? 'glm_review' : (kind === 'self-review' ? 'glm_self_review' : 'glm_ask')));
  const canonical = {
    tool: toolName,
    kind: String(kind || 'ask'),
    agentScope: dedupAgentScope(agentId, kind),
    root: normalizeRootDir(root || ROOT),
    version: String(version || ''),
    batch: String(batch || ''),
    title: normalizeRequestText(title),
    prompt: normalizeRequestText(prompt),
    instruction: normalizeRequestText(instruction),
    files: fileDigestsCanonical.sort((a, b) => a.path.localeCompare(b.path) || a.name.localeCompare(b.name) || a.sha256.localeCompare(b.sha256) || a.size - b.size),
    model: String(model || ''),
    allowExternal: !!allowExternal,
    done: !!done,
  };
  if (String(executionProfile || '')) canonical.executionProfile = String(executionProfile);
  const json = JSON.stringify(canonical);
  return 'sha256:' + crypto.createHash('sha256').update(json).digest('hex');
}

export function requestHashInputs(meta = {}) {
  return {
    tool: meta.tool,
    agentId: meta.agentId,
    kind: meta.kind,
    root: meta.root,
    version: meta.version,
    batch: meta.batch,
    title: meta.title,
    prompt: meta.prompt,
    instruction: meta.instruction,
    files: meta.files,
    done: meta.done,
    model: meta.model,
    allowExternal: meta.allowExternal,
  };
}

function clip(s, n) {
  const str = String(s || '').replace(/\s+/g, ' ').trim();
  return str.length > n ? str.slice(0, n) + '…' : str;
}

export function candidateSummary(task = {}, { requestHash = '', relation = 'exact' } = {}) {
  const st = String(task.status || '');
  const done = st === 'done' && String(task.result || '').trim();
  const files = Array.isArray(task.requestFiles) ? task.requestFiles : (Array.isArray(task.files) ? task.files : []);
  return {
    taskId: String(task.taskId || ''),
    relation: relation === 'similar' ? 'similar' : 'exact',
    createdAt: String(task.createdAt || ''),
    updatedAt: String(task.updatedAt || ''),
    finishedAt: String(task.finishedAt || ''),
    status: st,
    phase: String(task.phase || ''),
    version: String(task.version || ''),
    batch: String(task.batch || ''),
    title: String(task.title || ''),
    instructionSummary: clip(task.instruction || task.prompt || '', 120),
    files: files.map((f) => ({ name: String((f && f.name) || ''), size: Number((f && f.size) || 0), sha256: String((f && f.sha256) || '') })).slice(0, 20),
    resultAvailable: !!done,
    resultPreview: done ? clip(task.result, 200) : '',
    requestHash: String(task.requestHash || ''),
    sameAsRequest: !!(requestHash && String(task.requestHash || '') === requestHash),
    awaitingDecision: String(task.phase || '') === 'awaiting-duplicate-decision',
    errorCode: String(task.errorCode || ''),
    diagId: task.diagnostics && task.diagnostics.lastDiagId ? String(task.diagnostics.lastDiagId) : '',
  };
}

function gramSet(text) {
  const s = normalizeRequestText(text).toLowerCase();
  const out = new Set();
  for (let i = 0; i < s.length - 1; i++) out.add(s.slice(i, i + 2));
  return out;
}

export function similarityRatio(a, b) {
  const A = gramSet(a);
  const B = gramSet(b);
  if (!A.size && !B.size) return 1;
  if (!A.size || !B.size) return 0;
  let inter = 0;
  for (const x of A) if (B.has(x)) inter++;
  return inter / (A.size + B.size - inter);
}

// 可选相似候选（默认关闭）：同 kind/version/batch，文件摘要集合相同或 instruction 相似度达到阈值。
export function findSimilarCandidates(tasks = [], {
  kind = '', version = '', batch = '', instruction = '', prompt = '', files = [], threshold = 0.8, excludeIds = [], agentId = '', root = '',
} = {}) {
  const exclude = new Set((excludeIds || []).map(String));
  const wantAgent = agentId ? dedupAgentScope(agentId, kind) : '';
  const wantRoot = root ? normalizeRootDir(root) : '';
  const wantFiles = (files || []).map((f) => [f.sha256, f.name, f.size].join(':')).sort().join('|');
  const text = String(instruction || prompt || '');
  const out = [];
  for (const t of Array.isArray(tasks) ? tasks : []) {
    if (!t || exclude.has(String(t.taskId))) continue;
    if (String(t.kind || '') !== String(kind || '') || String(t.version || '') !== String(version || '') || String(t.batch || '') !== String(batch || '')) continue;
    if (wantAgent && dedupAgentScope(t.agentId || '', t.kind || kind) !== wantAgent) continue;
    if (wantRoot && String(t.root || '') !== wantRoot) continue;
    const tf = (Array.isArray(t.requestFiles) ? t.requestFiles : []).map((f) => [f.sha256, f.name, f.size].join(':')).sort().join('|');
    const sameFiles = wantFiles && tf && wantFiles === tf;
    const similar = sameFiles || similarityRatio(text, String(t.instruction || t.prompt || '')) >= Math.max(0.5, Math.min(1, Number(threshold) || 0.8));
    if (similar) out.push(t);
  }
  return out;
}
