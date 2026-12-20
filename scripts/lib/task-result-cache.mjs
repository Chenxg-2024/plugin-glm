// 0.8.8 任务结果缓存：只缓存已完成且带 result 的任务，默认 TTL 900 秒；落盘可跨重启查询。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const FILE = path.join(ROOT, 'output', 'task-results-cache.json');
const DEFAULT_TTL_SEC = 900;
// 0.10.2 R5 性能：结果缓存文件可达数 MB，reconcile/patrol 会对每个 done 任务读取缓存；
// 原实现每次 getResult 都 readFileSync+JSON.parse 整文件（实测 3s CPU profile 中 2.1s 在 cache read/write），
// 这里按 (size,mtimeMs) 签名做进程内缓存，写后同步更新内存；外部改写（签名变化）自动重读。
let MEM = { sig: '', data: null };

function fileSig() {
  try { const st = fs.statSync(FILE); return st.size + ':' + st.mtimeMs; } catch { return 'missing'; }
}
function read() {
  const sig = fileSig();
  if (MEM.data && MEM.sig === sig) return MEM.data;
  try {
    const d = JSON.parse(fs.readFileSync(FILE, 'utf8').replace(/^\uFEFF/, ''));
    if (!d || typeof d !== 'object' || !d.results || typeof d.results !== 'object') {
      MEM = { sig, data: { version: 1, results: {} } };
      return MEM.data;
    }
    MEM = { sig, data: d };
    return d;
  } catch {
    const empty = { version: 1, results: {} };
    if (sig === 'missing') MEM = { sig, data: empty };
    return empty;
  }
}
function write(d) {
  fs.mkdirSync(path.dirname(FILE), { recursive: true });
  const tmp = FILE + '.' + process.pid + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(d, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, FILE);
  MEM = { sig: fileSig(), data: d };
}
function prune(d, ttlSec = DEFAULT_TTL_SEC) {
  const now = Date.now();
  let changed = false;
  for (const [id, r] of Object.entries(d.results || {})) {
    const exp = Number(r.expiresAt) || 0;
    if (!exp || exp < now) { delete d.results[id]; changed = true; }
  }
  if (changed) write(d);
  return d;
}

export function putResult(task = {}, { ttlSec = DEFAULT_TTL_SEC } = {}) {
  if (!task || !task.taskId || !String(task.result || '').trim()) return null;
  const d = prune(read(), ttlSec);
  const now = new Date().toISOString();
  const ttl = Math.max(60, Number(ttlSec) || DEFAULT_TTL_SEC);
  d.results[task.taskId] = {
    taskId: String(task.taskId),
    agentId: String(task.agentId || ''),
    kind: String(task.kind || ''),
    status: String(task.status || ''),
    phase: String(task.phase || ''),
    conversationId: String(task.conversationId || ''),
    result: String(task.result),
    updatedAt: String(task.updatedAt || now),
    cachedAt: now,
    deliveryState: String(task.deliveryState || ''),
    deliveredAt: String(task.deliveredAt || ''),
    expiresAt: Date.now() + ttl * 1000,
  };
  write(d);
  return d.results[task.taskId];
}

export function listResults({ agentId = '', ttlSec = DEFAULT_TTL_SEC, limit = 50 } = {}) {
  const d = prune(read(), ttlSec);
  const id = String(agentId || '');
  return Object.values(d.results || {})
    .filter((r) => !id || String(r.agentId || '') === id)
    .sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')))
    .slice(0, Math.max(1, Number(limit) || 50));
}

export function cacheInfo() {
  const d = read();
  return { file: FILE, ttlSec: DEFAULT_TTL_SEC, count: Object.keys(d.results || {}).length };
}

export function getResult(taskId, { ttlSec = DEFAULT_TTL_SEC } = {}) {
  const id = String(taskId || '');
  if (!id) return null;
  const d = prune(read(), ttlSec);
  return d.results && d.results[id] ? { ...d.results[id] } : null;
}

// 任务记录缺失时，缓存回退取回结果即视为交付；只更新缓存自身，不伪造 tasks.json 记录。
export function markDelivered(taskId, at = new Date().toISOString()) {
  const id = String(taskId || '');
  if (!id) return null;
  const d = prune(read());
  const r = d.results && d.results[id];
  if (!r) return null;
  if (r.deliveryState !== 'delivered') {
    r.deliveryState = 'delivered';
    r.deliveredAt = String(at || new Date().toISOString());
    write(d);
  }
  return { ...r };
}
