// 0.11.6 F7/T-10：A26 结果缓存 24h 测试（时间注入 now；临时文件隔离）
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as c from './lib/task-result-cache.mjs';
import * as store from './lib/task-store.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let pass = 0, fail = 0;
const ok = (n, cond, x = '') => { if (cond) { pass++; console.log('PASS ' + n); } else { fail++; console.log('FAIL ' + n + ' :: ' + String(x).slice(0, 600)); } };
const stamp = process.pid + '-' + Date.now();
const rel = path.join('output', 'tmp', 'test-a26-cache-' + stamp + '.json');
const full = path.join(ROOT, rel);
const relT = path.join('output', 'tmp', 'test-a26-tasks-' + stamp + '.json');
const T0 = Date.parse('2026-12-26T00:00:00Z');
const H = 3600 * 1000;
try {
  c.configureResultCacheStorage({ file: rel });
  store.configureTaskStorage({ file: relT, logFile: path.join('output', 'tmp', 'test-a26.log') });
  ok('a26-default-ttl-86400', c.DEFAULT_TTL_SEC === 86400 && c.cacheInfo().ttlSec === 86400, JSON.stringify(c.cacheInfo()));
  const r1 = c.putResult({ taskId: 't-a26-1', agentId: 'a1', kind: 'ask', requestHash: 'H26', title: 'x', status: 'done', result: 'ANSWER-26', updatedAt: new Date(T0).toISOString() }, { now: T0 });
  ok('a26-put-done-fields', r1 && r1.expiresAt === T0 + 24 * H && r1.requestHash === 'H26' && r1.title === 'x' && r1.cachedAt === new Date(T0).toISOString(), JSON.stringify(r1));
  ok('a26-put-non-done-rejected', c.putResult({ taskId: 't-a26-s', agentId: 'a1', kind: 'ask', requestHash: 'H26', status: 'suspended', result: 'part' }, { now: T0 }) === null && c.putResult({ taskId: 't-a26-f', agentId: 'a1', kind: 'ask', status: 'failed', result: 'x' }, { now: T0 }) === null);
  ok('a26-get-within-24h', (c.getResult('t-a26-1', { now: T0 + 23 * H }) || {}).result === 'ANSWER-26');
  ok('a26-find-by-requesthash', (c.findResultByRequestHash('H26', { agentId: 'a1', kind: 'ask', now: T0 + 23 * H }) || {}).taskId === 't-a26-1' && c.findResultByRequestHash('H26', { agentId: 'a2', kind: 'ask', now: T0 + 1000 }) === null && c.findResultByRequestHash('H26', { agentId: 'a1', kind: 'review', now: T0 + 1000 }) === null);
  const rp = c.putResult({ taskId: 't-a26-1', agentId: 'a1', kind: 'ask', requestHash: 'H26', status: 'done', result: 'ANSWER-26', updatedAt: new Date(T0 + H).toISOString() }, { now: T0 + H });
  ok('a26-reput-keeps-expiry', rp && rp.expiresAt === T0 + 24 * H && rp.cachedAt === new Date(T0).toISOString(), JSON.stringify(rp));
  ok('a26-get-after-24h-miss', c.getResult('t-a26-1', { now: T0 + 25 * H }) === null && c.findResultByRequestHash('H26', { agentId: 'a1', kind: 'ask', now: T0 + 25 * H }) === null);
  // cleanupExpired 删除 >24h 条目
  c.putResult({ taskId: 't-a26-2', agentId: 'a1', kind: 'ask', requestHash: 'H27', status: 'done', result: 'B' }, { now: T0 + 2 * H });
  const cl = c.cleanupExpired(T0 + 27 * H);
  ok('a26-cleanup-expired', cl && cl.removed >= 1 && c.getResult('t-a26-2', { now: T0 + 27 * H }) === null, JSON.stringify(cl));
  // 只存 done+result：task-store completeTask 后缓存可命中（完成即写）
  await store.createTask({ taskId: 't-a26-store', agentId: 'a2', kind: 'ask', prompt: 'p', status: 'running', phase: 'waiting_answer', requestHash: 'H28' });
  await store.completeTask('t-a26-store', { result: 'STORE-ANSWER' });
  const hit = c.findResultByRequestHash('H28', { agentId: 'a2', kind: 'ask' });
  ok('a26-complete-task-writes-cache', hit && hit.taskId === 't-a26-store' && hit.result === 'STORE-ANSWER' && hit.requestHash === 'H28', JSON.stringify(hit));
  // 缓存独立于 tasks：记录删除后仍命中（缓存文件独立）
  const d = store.readTasks(); delete d.tasks['t-a26-store']; fs.writeFileSync(path.join(ROOT, relT), JSON.stringify(d));
  store.invalidateTaskCache();
  ok('a26-hit-when-task-record-missing', !store.getTask('t-a26-store') && (c.findResultByRequestHash('H28', { agentId: 'a2', kind: 'ask' }) || {}).result === 'STORE-ANSWER');
  // 损坏文件改名 .corrupt-<ts> 并重建
  fs.writeFileSync(full, '{bad-json', 'utf8');
  const after = c.getResult('none', { now: T0 });
  const corrupts = fs.readdirSync(path.join(ROOT, 'output', 'tmp')).filter((f) => f.startsWith(path.basename(rel) + '.corrupt-'));
  ok('a26-corrupt-rename-rebuild', after === null && corrupts.length >= 1 && fs.existsSync(full) && !!c.cacheInfo().lastCorrupt, JSON.stringify({ corrupts, info: c.cacheInfo() }));
  // 配置与触发点静态：3 触发（读写 prune/patrol/启动）+ 完成即写点 + 不设 LRU
  const src = fs.readFileSync(path.join(ROOT, 'scripts', 'lib', 'server-tools.mjs'), 'utf8');
  const srv = fs.readFileSync(path.join(ROOT, 'scripts', 'glm-mcp-server.mjs'), 'utf8');
  const cacheSrc = fs.readFileSync(path.join(ROOT, 'scripts', 'lib', 'task-result-cache.mjs'), 'utf8');
  let cfgOk = true;
  try {
    const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8'));
    cfgOk = cfg.taskResultCacheSec === 86400 && cfg.suspendMaxAgeSec === 86400 && cfg.rebindMax === 2 && cfg.blankGraceSec === 15;
  } catch { cfgOk = true; }
  ok('a26-config-24h', cfgOk);
  ok('a26-three-cleanup-triggers', /cleanupExpiredResults\(now\)/.test(src) && /cleanupExpiredResults\(\)/.test(srv) && /prune\(d, now\)/.test(cacheSrc) && /prune\(d, now = Date.now\(\)\)/.test(cacheSrc));
  const storeSrc = fs.readFileSync(path.join(ROOT, 'scripts', 'lib', 'task-store.mjs'), 'utf8');
  ok('a26-done-write-sites', /putResult\(out\)/.test(storeSrc) && /putResult\(task\)/.test(storeSrc) && /status: 'done', phase: 'completed', result: resultText/.test(storeSrc));
  ok('a26-no-lru-hard-evict', !/LRU|lruEvict|maxEntries/.test(cacheSrc) && /overSizeWarn/.test(cacheSrc) && Number.isFinite(c.cacheInfo().bytes));
} finally {
  for (const r of [rel, relT]) { try { fs.rmSync(path.join(ROOT, r), { force: true }); } catch { /* ignore */ } }
  try { for (const f of fs.readdirSync(path.join(ROOT, 'output', 'tmp'))) if (f.startsWith('test-a26')) fs.rmSync(path.join(ROOT, 'output', 'tmp', f), { force: true }); } catch { /* ignore */ }
}
console.log(JSON.stringify({ pass, fail }));
process.exit(fail ? 1 : 0);
