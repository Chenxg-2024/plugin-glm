// 0.10.1 快速批量文件摘要：JS 并行实现 + 可选 rust-anything native addon（scripts/lib/native/fast-core.node）。
// 缺 addon/加载失败自动回退 JS，不影响正确性；输出字段与 fileContentDigest 对齐。
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { hash as nodeHash } from 'node:crypto';

const HASH_ALGO = 'sha256';
const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');
const NATIVE_CANDIDATES = [path.join(HERE, 'native', 'fast-core.node'), path.join(HERE, 'native', 'fast-core', 'fast-core.node')];
let native = null;
let nativeError = '';

function hashHex(buf) {
  return nodeHash(HASH_ALGO, buf, 'hex');
}

function tryLoadNative() {
  if (native) return native;
  try {
    const req = createRequire(import.meta.url);
    for (const p of NATIVE_CANDIDATES) {
      if (fs.existsSync(p)) {
        const mod = req(p);
        if (mod && typeof mod.digestFiles === 'function') { native = mod; return native; }
        nativeError = 'native module loaded but digestFiles missing: ' + p;
      }
    }
  } catch (e) { nativeError = String((e && e.message) || e); }
  return null;
}

export function fastCoreStatus() {
  const n = tryLoadNative();
  return { enabled: !!n, native: !!n, nativeError: nativeError || '', candidates: NATIVE_CANDIDATES.slice() };
}

const DIR_REAL_CACHE = new Map();
const DIGEST_CACHE = new Map();
function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }
function realPathFast(p) {
  try {
    const st = fs.lstatSync(p);
    if (st.isSymbolicLink()) return fs.realpathSync.native ? fs.realpathSync.native(p) : fs.realpathSync(p);
  } catch { /* keep */ }
  const dir = path.dirname(p);
  let rd = DIR_REAL_CACHE.get(dir);
  if (rd === undefined) {
    try { rd = fs.realpathSync.native ? fs.realpathSync.native(dir) : fs.realpathSync(dir); } catch { rd = dir; }
    DIR_REAL_CACHE.set(dir, rd);
  }
  return path.join(rd, path.basename(p));
}
function canonicalFromReal(real) {
  let s = String(real).replace(/\\/g, '/');
  if (/^[A-Za-z]:/.test(s)) s = s[0].toLowerCase() + s.slice(1);
  return s;
}
function canonicalFsPath(p) {
  return canonicalFromReal(realPathFast(path.resolve(String(p))));
}

function resolveFileStrict(file) {
  const raw = String(file || '').trim();
  if (!raw) throw new Error('文件路径为空');
  const p = path.isAbsolute(raw) ? raw : path.resolve(ROOT, raw);
  let st;
  let isLink = false;
  try {
    st = fs.lstatSync(p);
    isLink = st.isSymbolicLink();
    if (isLink) st = fs.statSync(p);
  } catch { throw new Error('文件不存在：' + p); }
  if (!st.isFile()) throw new Error('不是文件：' + p);
  if (st.size > 20 * 1024 * 1024) throw new Error('单文件超过 20MB：' + p);
  let realPath;
  if (isLink) {
    try { realPath = fs.realpathSync.native ? fs.realpathSync.native(p) : fs.realpathSync(p); } catch { realPath = p; }
  } else {
    const dir = path.dirname(p);
    let rd = DIR_REAL_CACHE.get(dir);
    if (rd === undefined) {
      try { rd = fs.realpathSync.native ? fs.realpathSync.native(dir) : fs.realpathSync(dir); } catch { rd = dir; }
      DIR_REAL_CACHE.set(dir, rd);
    }
    realPath = path.join(rd, path.basename(p));
  }
  return { path: p, realPath, canonicalPath: canonicalFromReal(realPath), size: st.size, name: path.basename(p) };
}

// JS 回退：Promise.all 并行读取 + 摘要（不改变字段/顺序语义；path 与 fileContentDigest 的 canonicalPath 一致）。
export async function digestFilesJs(files = []) {
  const list = Array.isArray(files) ? files : [];
  const metas = list.map((f) => resolveFileStrict(f));
  const out = await Promise.all(metas.map(async (m) => {
    const buf = await fsp.readFile(m.realPath);
    const sha256 = hashHex(buf);
    return { path: m.canonicalPath, name: m.name, size: m.size, sha256 };
  }));
  return out;
}

export async function digestFiles(files = [], opts = {}) {
  const rawList = Array.isArray(files) ? files : [];
  if (!rawList.length) return [];
  const n = opts && opts.jsOnly ? null : tryLoadNative();
  // 小批量纯 JS 快路径：先 stat 汇总总字节（不读内容），总字节 ≤512KiB 时才同步读取（P2-3：避免 ≤32 个大文件同步读阻塞事件循环）；
  // 免 per-file realpath（目录 realpath 缓存 + basename）；错误语义与 resolveFileStrict 一致（缺失/不是文件/单文件超过 20MB）。
  if (!n && rawList.length <= 32) {
    const pre = rawList.map((f) => {
      const raw = String(f || '').trim();
      if (!raw) throw new Error('文件路径为空');
      const p = path.isAbsolute(raw) ? raw : path.resolve(ROOT, raw);
      let st;
      try { st = fs.statSync(p); } catch { throw new Error('文件不存在：' + p); }
      if (!st.isFile()) throw new Error('不是文件：' + p);
      if (st.size > 20 * 1024 * 1024) throw new Error('单文件超过 20MB：' + p);
      return { p, st };
    });
    const totalBytes = pre.reduce((a, m) => a + m.st.size, 0);
    if (totalBytes <= 512 * 1024) {
      return pre.map(({ p, st }) => {
        let rd = DIR_REAL_CACHE.get(path.dirname(p));
        if (rd === undefined) {
          try { rd = fs.realpathSync.native ? fs.realpathSync.native(path.dirname(p)) : fs.realpathSync(path.dirname(p)); } catch { rd = path.dirname(p); }
          DIR_REAL_CACHE.set(path.dirname(p), rd);
        }
        const realPath = path.join(rd, path.basename(p));
        const canonical = canonicalFromReal(realPath);
        const ck = realPath + '|' + st.size + '|' + st.mtimeMs + '|' + st.ctimeMs;
        const hit = DIGEST_CACHE.get(ck);
        if (hit) return { path: canonical, name: path.basename(p), size: hit.size, sha256: hit.sha256 };
        const buf = fs.readFileSync(realPath);
        const sha256 = hashHex(buf);
        if (DIGEST_CACHE.size > 2000) DIGEST_CACHE.clear();
        DIGEST_CACHE.set(ck, { size: buf.length, sha256 });
        return { path: canonical, name: path.basename(p), size: buf.length, sha256 };
      });
    }
  }
  // 先做与 JS 相同的存在/类型/大小校验（native 失败时语义一致）
  const metas = rawList.map((f) => resolveFileStrict(f));
  if (n && typeof n.digestFiles === 'function') {
    try {
      const abs = metas.map((m) => m.realPath);
      const res = n.digestFiles(abs);
      const arr = typeof res === 'string' ? JSON.parse(res) : res;
      if (Array.isArray(arr) && arr.length === metas.length) {
        return arr.map((r, i) => ({ path: metas[i].canonicalPath, name: metas[i].name, size: metas[i].size, sha256: String(r.sha256 || '') }));
      }
    } catch { /* fallback to JS */ }
  }
  const totalBytes = metas.reduce((a, m) => a + m.size, 0);
  if (metas.length <= 32 && totalBytes <= 512 * 1024) {
    // 小批量快路径：同步读取+摘要，避免 16+ 次异步线程池往返开销（与异步路径输出完全一致）。
    return metas.map((m) => {
      const buf = fs.readFileSync(m.realPath);
      return { path: m.canonicalPath, name: m.name, size: m.size, sha256: hashHex(buf) };
    });
  }
  return Promise.all(metas.map(async (m) => {
    const buf = await fsp.readFile(m.realPath);
    return { path: m.canonicalPath, name: m.name, size: m.size, sha256: hashHex(buf) };
  }));
}

// 批量扫描树：返回 [{ rel, size, sha256 }]，JS 回退并行实现。
export async function scanTreeJs(root, rels = []) {
  const base = path.resolve(String(root || '.'));
  const list = Array.isArray(rels) ? rels : [];
  const out = await Promise.all(list.map(async (rel) => {
    const p = path.join(base, rel);
    const st = await fsp.stat(p);
    const buf = await fsp.readFile(p);
    const sha256 = hashHex(buf);
    return { rel: String(rel).replace(/\\/g, '/'), size: buf.length, sha256, mtimeMs: Math.round(st.mtimeMs) };
  }));
  return out;
}

export async function scanTree(root, rels = [], opts = {}) {
  const base = path.resolve(String(root || '.'));
  const list = Array.isArray(rels) ? rels : [];
  if (!list.length) return [];
  const n = opts && opts.jsOnly ? null : tryLoadNative();
  if (n && typeof n.scanTree === 'function') {
    try {
      const res = n.scanTree(base, list);
      const arr = typeof res === 'string' ? JSON.parse(res) : res;
      if (Array.isArray(arr) && arr.length === list.length) {
        return arr.map((r) => ({ rel: String(r.rel || r.path || '').replace(/\\/g, '/'), size: Number(r.size) || 0, sha256: String(r.sha256 || ''), mtimeMs: Number(r.mtimeMs) || 0 }));
      }
    } catch { /* fallback */ }
  }
  return scanTreeJs(base, list);
}
