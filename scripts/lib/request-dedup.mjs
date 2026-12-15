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

export function resolveRequestFile(file) {
  const raw = String(file || '').trim();
  if (!raw) throw new Error('文件路径为空');
  const p = path.isAbsolute(raw) ? raw : path.resolve(ROOT, raw);
  let st;
  try { st = fs.statSync(p); } catch { throw new Error('文件不存在：' + p); }
  if (!st.isFile()) throw new Error('不是文件：' + p);
  if (st.size > 20 * 1024 * 1024) throw new Error('单文件超过 20MB：' + p);
  return { path: p, size: st.size, name: path.basename(p) };
}

export function fileContentDigest(file) {
  const info = resolveRequestFile(file);
  const hash = crypto.createHash('sha256').update(fs.readFileSync(info.path)).digest('hex');
  return { name: info.name, size: info.size, sha256: hash };
}

export async function computeRequestHash({
  agentId = '', kind = 'ask', version = '', batch = '', title = '',
  prompt = '', instruction = '', files = [], done = false, model = '', allowExternal = false,
} = {}) {
  const fileDigests = [];
  for (const f of Array.isArray(files) ? files : []) fileDigests.push(fileContentDigest(f));
  const canonical = {
    agentId: String(agentId || ''),
    kind: String(kind || 'ask'),
    version: String(version || ''),
    batch: String(batch || ''),
    prompt: normalizeRequestText(prompt),
    instruction: normalizeRequestText(instruction),
    files: fileDigests.sort((a, b) => a.name.localeCompare(b.name) || a.sha256.localeCompare(b.sha256) || a.size - b.size),
    model: String(model || ''),
    allowExternal: !!allowExternal,
  };
  const json = JSON.stringify(canonical);
  return 'sha256:' + crypto.createHash('sha256').update(json).digest('hex');
}

export function requestHashInputs(meta = {}) {
  return {
    agentId: meta.agentId,
    kind: meta.kind,
    version: meta.version,
    batch: meta.batch,
    prompt: meta.prompt,
    instruction: meta.instruction,
    files: meta.files,
    done: meta.done,
    model: meta.model,
  };
}
