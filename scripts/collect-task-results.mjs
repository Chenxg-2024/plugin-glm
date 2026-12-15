// 0.8.8 任务结果缓存收集：把 tasks.json 中 TTL 内的结果回填到 task-results-cache.json。
import fs from 'node:fs';
import { readTasks } from './lib/task-store.mjs';
import { putResult, listResults, cacheInfo } from './lib/task-result-cache.mjs';

const ttlSec = Math.max(60, Number(process.argv[2]) || 900);
const now = Date.now();
let n = 0;
for (const t of Object.values(readTasks().tasks || {})) {
  const ts = Date.parse(t.updatedAt || t.finishedAt || t.createdAt || '') || 0;
  if (String(t.result || '').trim() && ts && now - ts <= ttlSec * 1000) {
    putResult(t, { ttlSec });
    n++;
  }
}
console.log(JSON.stringify({ collected: n, ttlSec, cache: cacheInfo(), current: listResults({ ttlSec, limit: 20 }).length }, null, 2));
