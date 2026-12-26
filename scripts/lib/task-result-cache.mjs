// 0.8.8 任务结果缓存：只缓存已完成且带 result 的任务；0.11.6 默认 TTL 86400 秒（24h），
// 完成即写由调用方 cacheDoneResult 承担，patrol/reconcile 回填为兜底；按 requestHash 可直接命中（tasks 记录缺失仍可回退）。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
let FILE = path.join(ROOT, 'output', 'task-results-cache.json');
export const DEFAULT_TTL_SEC = 86400; // 24h（用户拍板：缓存仅保留 24 小时）
export const CACHE_SIZE_WARN_BYTES = 20 * 1024 * 1024;
export const CACHE_COUNT_WARN = 5000;
let MEM = { sig: '', data: null };
let LAST_CORRUPT = '';

export function configureResultCacheStorage({ file = '' } = {}) {
  if (file) FILE = path.resolve(ROOT, file);
  MEM = { sig: '', data: null };
  LAST_CORRUPT = '';
}
export function resultCachePath() { return FILE; }

function fileSig() {
  try { const st = fs.statSync(FILE); return st.size + ':' + st.mtimeMs; } catch { return 'missing'; }
}
function emptyData() { return { version: 1, results: {} }; }
function read() {
  const sig = fileSig();
  if (MEM.data && MEM.sig === sig) return MEM.data;
  try {
    const d = JSON.parse(fs.readFileSync(FILE, 'utf8').replace(/^\uFEFF/, ''));
    if (!d || typeof d !== 'object' || !d.results || typeof d.results !== 'object') {
      MEM = { sig, data: emptyData() };
      return MEM.data;
    }
    MEM = { sig, data: d };
    return d;
  } catch (e) {
    if (sig === 'missing') { MEM = { sig, data: emptyData() }; return MEM.data; }
    // 损坏文件改名 .corrupt-<ts> 后重建空表（原文件保留）
    try {
      const bad = FILE + '.corrupt-' + Date.now();
      fs.renameSync(FILE, bad);
      LAST_CORRUPT = bad;
    } catch { /* ignore */ }
    const empty = emptyData();
    MEM = { sig: fileSig(), data: empty };
    try { write(empty); } catch { /* ignore */ }
    return empty;
  }
}
function write(d) {
  fs.mkdirSync(path.dirname(FILE), { recursive: true });
  const tmp = FILE + '.' + process.pid + '.' + Math.random().toString(36).slice(2, 8) + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(d, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, FILE);
  MEM = { sig: fileSig(), data: d };
}
function normalizeTtl(ttlSec) { return Math.max(60, Number(ttlSec) || readConfigTtl()); }
function readConfigTtl() {
  try {
    const c = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8').replace(/^\uFEFF/, ''));
    const n = Number(c.taskResultCacheSec);
    return n && n >= 60 ? n : DEFAULT_TTL_SEC;
  } catch { return DEFAULT_TTL_SEC; }
}
function prune(d, now = Date.now()) {
  let changed = false;
  let removed = 0;
  for (const [id, r] of Object.entries(d.results || {})) {
    const exp = Number(r && r.expiresAt) || 0;
    if (!exp || exp < now) { delete d.results[id]; changed = true; removed++; }
  }
  if (changed) write(d);
  return { removed, changed };
}

export function putResult(task = {}, { ttlSec = undefined, now = Date.now() } = {}) {
  if (!task || !task.taskId || !String(task.result || '').trim() || String(task.status || '') !== 'done') return null;
  const ttl = normalizeTtl(ttlSec);
  const d = read();
  prune(d, now);
  const nowIso = new Date(now).toISOString();
  // B-01：已有同结果条目保留原 cachedAt/expiresAt（多次回填不续期，24h 到期仍生效）
  const prev = d.results[task.taskId];
  const sameResult = !!(prev && String(prev.result) === String(task.result) && Number(prev.expiresAt) > now);
  d.results[task.taskId] = {
    taskId: String(task.taskId),
    agentId: String(task.agentId || ''),
    kind: String(task.kind || ''),
    requestHash: String(task.requestHash || ''),
    title: String(task.title || ''),
    status: 'done',
    phase: String(task.phase || 'completed'),
    conversationId: String(task.conversationId || ''),
    result: String(task.result),
    updatedAt: String(task.updatedAt || nowIso),
    cachedAt: sameResult ? prev.cachedAt : nowIso,
    deliveryState: String(task.deliveryState || (sameResult ? prev.deliveryState : '') || ''),
    deliveredAt: String(task.deliveredAt || (sameResult ? prev.deliveredAt : '') || ''),
    expiresAt: sameResult ? Number(prev.expiresAt) : now + ttl * 1000,
  };
  write(d);
  return d.results[task.taskId];
}

export function cleanupExpired(now = Date.now()) {
  const d = read();
  return prune(d, now);
}

export function listResults({ agentId = '', ttlSec = DEFAULT_TTL_SEC, limit = 50, now = Date.now() } = {}) {
  const d = read();
  prune(d, now);
  const id = String(agentId || '');
  return Object.values(d.results || {})
    .filter((r) => !id || String(r.agentId || '') === id)
    .sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')))
    .slice(0, Math.max(1, Number(limit) || 50));
}

export function cacheInfo() {
  const d = read();
  let bytes = 0;
  try { bytes = fs.statSync(FILE).size; } catch { /* ignore */ }
  const count = Object.keys(d.results || {}).length;
  return { file: FILE, ttlSec: readConfigTtl(), defaultTtlSec: DEFAULT_TTL_SEC, count, bytes, overSizeWarn: bytes > CACHE_SIZE_WARN_BYTES || count > CACHE_COUNT_WARN, lastCorrupt: LAST_CORRUPT };
}

export function getResult(taskId, { ttlSec = DEFAULT_TTL_SEC, now = Date.now() } = {}) {
  const id = String(taskId || '');
  if (!id) return null;
  const d = read();
  prune(d, now);
  return d.results && d.results[id] ? { ...d.results[id] } : null;
}

// 0.11.6：按 requestHash 命中（同 agent+kind；24h 内）；多条取 cachedAt 最新
export function findResultByRequestHash(requestHash, { agentId = '', kind = '', now = Date.now() } = {}) {
  const h = String(requestHash || '');
  if (!h) return null;
  const d = read();
  prune(d, now);
  const hits = Object.values(d.results || {}).filter((r) => r && r.requestHash === h && String(r.agentId || '') === String(agentId || '') && String(r.kind || '') === String(kind || '') && Number(r.expiresAt || 0) > now);
  if (!hits.length) return null;
  hits.sort((a, b) => String(b.cachedAt || '').localeCompare(String(a.cachedAt || '')));
  return { ...hits[0] };
}

export function markDelivered(taskId, at = new Date().toISOString()) {
  const id = String(taskId || '');
  if (!id) return null;
  const d = read();
  prune(d);
  const r = d.results && d.results[id];
  if (!r) return null;
  if (r.deliveryState !== 'delivered') {
    r.deliveryState = 'delivered';
    r.deliveredAt = String(at || new Date().toISOString());
    write(d);
  }
  return { ...r };
}
