// 纯静态导入的批量文件摘要单元（rust-anything 可桥接/移植目标；与 fast-digest.mjs JS 回退语义一致）。
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { hash as hashDigest } from 'node:crypto';

function resolveOne(p) {
  const raw = String(p || '').trim();
  if (!raw) throw new Error('文件路径为空');
  const abs = path.resolve(raw);
  let st;
  try { st = fs.statSync(abs); } catch { throw new Error('文件不存在：' + abs); }
  if (!st.isFile()) throw new Error('不是文件：' + abs);
  if (st.size > 20 * 1024 * 1024) throw new Error('单文件超过 20MB：' + abs);
  return { abs, name: path.basename(abs), size: st.size };
}

export async function digestFiles(paths = []) {
  const list = Array.isArray(paths) ? paths : [];
  const metas = list.map(resolveOne);
  return Promise.all(metas.map(async (m) => {
    const buf = await fsp.readFile(m.abs);
    const sha256 = hashDigest('sha256', buf, 'hex');
    return { path: m.abs.replace(/\\/g, '/'), name: m.name, size: m.size, sha256 };
  }));
}

export async function scanTree(root, rels = []) {
  const base = path.resolve(String(root || '.'));
  const list = Array.isArray(rels) ? rels : [];
  return Promise.all(list.map(async (rel) => {
    const abs = path.join(base, String(rel));
    const st = await fsp.stat(abs);
    if (st.size > 20 * 1024 * 1024) throw new Error('单文件超过 20MB：' + abs);
    const buf = await fsp.readFile(abs);
    const sha256 = hashDigest('sha256', buf, 'hex');
    return { rel: String(rel).replace(/\\/g, '/'), size: buf.length, sha256, mtimeMs: Math.round(st.mtimeMs) };
  }));
}
