// plugin-glm 0.10.2 Rust scheduler core 基准与对拍脚本（离线，临时目录自动清理）。
// 用法：node scripts/bench-scheduler-core.mjs [--tasks <tasks.json>]
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { digestFiles } from './lib/fast-digest.mjs';
import { scanFilesForRectificationAsync, rectificationScanRules } from './lib/rectification-kb.mjs';
import { selectNextTasks, computeQueueMetrics, readSchedulerConfig } from './lib/task-scheduler.mjs';
import { schedulerCoreStatus, preflightDigestScan, planScheduleRust } from './lib/scheduler-core.mjs';

const args = process.argv.slice(2);
const tasksArgIdx = args.indexOf('--tasks');
const taskFile = tasksArgIdx >= 0 && args[tasksArgIdx + 1]
  ? args[tasksArgIdx + 1]
  : path.join(process.cwd(), 'output', 'tasks.json');
const out = { at: new Date().toISOString(), node: process.version, cores: os.cpus().length, core: schedulerCoreStatus() };
try {
  const nativeFile = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), 'lib', 'native', 'scheduler-core.node');
  if (fs.existsSync(nativeFile)) out.nativeSha256 = createHash('sha256').update(fs.readFileSync(nativeFile)).digest('hex');
} catch { /* ignore */ }
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-bench-scheduler-core-'));
const rules = rectificationScanRules();

async function jsPre(files) {
  const meta = await digestFiles(files);
  await scanFilesForRectificationAsync(meta.map((m) => ({ path: m.path, name: m.name, sha256: m.sha256 })));
}
function mk(dir, n, size) {
  fs.mkdirSync(dir, { recursive: true });
  const arr = [];
  for (let i = 0; i < n; i++) {
    const p = path.join(dir, 'attach-' + i + '.txt');
    const unit = 'line ' + i + ' normal text data data data\n';
    fs.writeFileSync(p, unit.repeat(Math.ceil(size / unit.length)));
    arr.push(p);
  }
  return arr;
}
async function benchPre(label, files) {
  for (let i = 0; i < 2; i++) { await jsPre(files); await preflightDigestScan(files, rules, { minTotalBytes: 0 }); }
  const N = fs.statSync(files[0]).size < 100000 ? 20 : 5;
  let t = process.hrtime.bigint();
  for (let i = 0; i < N; i++) await jsPre(files);
  const jsMs = Number(process.hrtime.bigint() - t) / 1e6 / N;
  t = process.hrtime.bigint();
  for (let i = 0; i < N; i++) await preflightDigestScan(files, rules, { minTotalBytes: 0 });
  const rustMs = Number(process.hrtime.bigint() - t) / 1e6 / N;
  return {
    label, files: files.length, bytes: files.reduce((a, f) => a + fs.statSync(f).size, 0),
    jsMs: Number(jsMs.toFixed(3)), rustMs: Number(rustMs.toFixed(3)), speedup: Number((jsMs / rustMs).toFixed(2)),
  };
}

try {
  if (out.core.enabled) {
    out.preflight = [];
    out.preflight.push(await benchPre('16x24KB', mk(path.join(TMP, 's'), 16, 24000)));
    out.preflight.push(await benchPre('16x32KB-total512KiB', mk(path.join(TMP, 't512'), 16, 32 * 1024)));
    out.preflight.push(await benchPre('16x128KB-total2MiB', mk(path.join(TMP, 't2m'), 16, 128 * 1024)));
    out.preflight.push(await benchPre('16x1MB', mk(path.join(TMP, 'm'), 16, 1024 * 1024)));
    out.preflight.push(await benchPre('20x3MB', mk(path.join(TMP, 'l'), 20, 3 * 1024 * 1024)));
    let tasks = {};
    try { tasks = JSON.parse(fs.readFileSync(taskFile, 'utf8')).tasks || {}; } catch { tasks = {}; }
    const cfg = readSchedulerConfig({});
    const now = Date.now();
    const popts = { now, cfg, skipTaskIds: [] };
    const jsel = selectNextTasks(tasks, popts);
    const jmet = computeQueueMetrics(tasks, now, cfg);
    const key = 'bench|' + taskFile + '|' + now;
    const rp1 = planScheduleRust(tasks, { ...popts, cacheKey: key });
    const rp2 = planScheduleRust(tasks, { ...popts, cacheKey: key });
    const metricsEq = (m) => !!m && ['queueDepth', 'oldestQueuedSec', 'activeTasks', 'retryingTasks', 'blockedTasks', 'retryQueued', 'agedPromoted'].every((k) => Number(m[k]) === Number(jmet[k]));
    out.planParity = {
      tasks: Object.keys(tasks).length,
      picked: !!rp1 && rp1.picked.map((r) => r.taskId).join(',') === jsel.picked.map((r) => r.taskId).join(',') && rp2.picked.map((r) => r.taskId).join(',') === jsel.picked.map((r) => r.taskId).join(','),
      aged: !!rp1 && Number(rp1.agedPromoted) === Number(jsel.agedPromoted),
      starvation: !!rp1 && Number(rp1.starvationForced) === Number(jsel.starvationForced),
      metrics: metricsEq(rp1 && rp1.metrics) && metricsEq(rp2 && rp2.metrics),
    };
    for (let i = 0; i < 20; i++) { selectNextTasks(tasks, popts); computeQueueMetrics(tasks, now, cfg); planScheduleRust(tasks, { ...popts, cacheKey: key }); }
    let t = process.hrtime.bigint();
    for (let i = 0; i < 300; i++) { selectNextTasks(tasks, popts); computeQueueMetrics(tasks, now, cfg); }
    const jsMs = Number(process.hrtime.bigint() - t) / 1e6 / 300;
    t = process.hrtime.bigint();
    for (let i = 0; i < 300; i++) planScheduleRust(tasks, { ...popts, cacheKey: key });
    const rustSteadyMs = Number(process.hrtime.bigint() - t) / 1e6 / 300;
    const coldKey = 'bench-cold|' + taskFile + '|' + now;
    t = process.hrtime.bigint();
    planScheduleRust(tasks, { ...popts, cacheKey: coldKey });
    const rustColdMs = Number(process.hrtime.bigint() - t) / 1e6;
    out.plan = {
      tasks: Object.keys(tasks).length, jsMs: Number(jsMs.toFixed(4)), rustSteadyMs: Number(rustSteadyMs.toFixed(4)),
      speedup: Number((jsMs / rustSteadyMs).toFixed(2)), rustColdFirstMs: Number(rustColdMs.toFixed(3)),
    };
  } else {
    out.note = 'native scheduler-core.node not loaded; JS fallback active (expected for public sync)';
  }
  out.coreAfter = schedulerCoreStatus();
} finally {
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ }
}
console.log(JSON.stringify(out, null, 2));
