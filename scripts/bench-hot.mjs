// 0.10.1 热路径基准：TaskStore 缓存收益 / computeRequestHash / 写盘 p95（输出 JSON + 写入 docs/reviews/v0.10.1/bench-hot.log）。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { configureTaskStorage, readTasks, getTask, mutateTasks, taskCacheStats, invalidateTaskCache } from './lib/task-store.mjs';
import { computeRequestHash } from './lib/request-dedup.mjs';
import { fastCoreStatus } from './lib/fast-digest.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-bench-'));
const now = () => Number(process.hrtime.bigint()) / 1e6;

async function main() {
  const srcTasks = path.join(ROOT, 'output', 'tasks.json');
  const benchTasks = path.join(TMP, 'tasks.json');
  if (fs.existsSync(srcTasks)) fs.copyFileSync(srcTasks, benchTasks);
  else {
    const tasks = {};
    for (let i = 0; i < 330; i++) tasks['bench-task-' + i] = { taskId: 'bench-task-' + i, agentId: 'bench-agent-' + (i % 12), kind: 'review', status: i % 7 === 0 ? 'blocked' : (i % 5 === 0 ? 'queued' : 'done'), phase: i % 7 === 0 ? 'blocked_login' : (i % 5 === 0 ? 'received' : 'completed'), prompt: 'p'.repeat(200), result: i % 5 === 0 ? '' : 'r'.repeat(2000), createdAt: new Date(1700000000000 + i * 1000).toISOString(), updatedAt: new Date(1700000000000 + i * 1000).toISOString() };
    fs.writeFileSync(benchTasks, JSON.stringify({ schemaVersion: 2, tasks }, null, 2), 'utf8');
  }
  configureTaskStorage({ file: benchTasks, logFile: path.join(TMP, 'scheduler.log'), cache: true });
  invalidateTaskCache();
  const all = readTasks();
  const ids = Object.keys(all.tasks || {});
  const first = readTasks(); // warm cache
  const cacheBefore = taskCacheStats().hits;

  // getTask（热缓存）
  const nGet = 500;
  let t0 = now();
  for (let i = 0; i < nGet; i++) getTask(ids[i % ids.length]);
  const getTaskMs = (now() - t0) / nGet;

  // readTasks（缓存命中，O(1) 同对象）
  const nRead = 500;
  t0 = now();
  let sameRef = true;
  for (let i = 0; i < nRead; i++) { const r = readTasks(); if (r !== first) sameRef = false; }
  const readTasksMs = (now() - t0) / nRead;

  // 冷读（invalidate 后单次解析）
  invalidateTaskCache();
  t0 = now();
  const cold = readTasks();
  const coldReadMs = now() - t0;

  // computeRequestHash（16 文件）
  const files = [];
  const fxDir = path.join(TMP, 'files');
  fs.mkdirSync(fxDir, { recursive: true });
  for (let i = 0; i < 16; i++) {
    const p = path.join(fxDir, 'r7-attach-' + i + '.txt');
    fs.writeFileSync(p, ('附件内容 ' + i + '\n').repeat(120 + i * 7), 'utf8');
    files.push(p);
  }
  const hashArgs = { tool: 'glm_self_review', agentId: 'plugin-self-review-bench', kind: 'self-review', root: ROOT, version: '3.11.7', batch: 'R7', title: 'bench', instruction: '评审以下附件', files, done: false, model: 'GLM-5.4', allowExternal: false };
  await computeRequestHash(hashArgs); // warm require/native
  const nHash = 10;
  t0 = now();
  for (let i = 0; i < nHash; i++) await computeRequestHash(hashArgs);
  const hashMs = (now() - t0) / nHash;

  // mutateTasks 写盘 p95（临时副本，20 次，丢弃前 2 次预热）
  const mutSamples = [];
  for (let i = 0; i < 20; i++) {
    const s = now();
    await mutateTasks((d) => { if (d.tasks[ids[0]]) d.tasks[ids[0]].updatedAt = new Date().toISOString(); });
    mutSamples.push(now() - s);
  }
  mutSamples.splice(0, 2);
  mutSamples.sort((a, b) => a - b);
  const mutP95 = mutSamples[Math.min(mutSamples.length - 1, Math.ceil(mutSamples.length * 0.95) - 1)];

  const cacheAfter = taskCacheStats();
  const result = {
    at: new Date().toISOString(), version: '0.10.1',
    tasksFileBytes: fs.statSync(benchTasks).size, taskCount: ids.length,
    getTaskAvgMs: Number(getTaskMs.toFixed(3)),
    readTasksHitAvgMs: Number(readTasksMs.toFixed(4)),
    readTasksColdMs: Number(coldReadMs.toFixed(2)),
    sameRefOnCacheHit: sameRef,
    computeRequestHash16AvgMs: Number(hashMs.toFixed(2)),
    mutateTasksP95Ms: Number(mutP95.toFixed(2)),
    cache: { hits: cacheAfter.hits - cacheBefore, misses: cacheAfter.misses, parses: cacheAfter.parses },
    fastCore: fastCoreStatus(),
    targets: { getTaskAvgMs: 0.5, readTasksHitAvgMs: 1, computeRequestHash16AvgMs: 5, mutateTasksP95Ms: 80 },
  };
  result.pass = result.getTaskAvgMs <= 0.5 && result.readTasksHitAvgMs <= 1 && result.computeRequestHash16AvgMs <= 5 && result.mutateTasksP95Ms <= 80 && sameRef === true;
  console.log(JSON.stringify(result, null, 2));
  try {
    const logDir = path.join(ROOT, 'docs', 'reviews', 'v0.10.1');
    fs.mkdirSync(logDir, { recursive: true });
    fs.appendFileSync(path.join(logDir, 'bench-hot.log'), JSON.stringify(result) + '\n', 'utf8');
  } catch { /* ignore */ }
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ }
  process.exitCode = result.pass ? 0 : 1;
}
main().catch((e) => { console.error(String(e && e.stack || e)); process.exitCode = 1; });
