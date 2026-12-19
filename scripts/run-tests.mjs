// 0.10.0：npm test 隔离运行器。
// 每个测试在系统临时目录的独立副本中运行，不把 output/ 等测试产物写进当前包根；
// 副本不含运行时配置、既有输出、历史归档与回收站，测试结束即清理。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CASES = [
  { name: 'test-0.8.10-repair.mjs' },
  { name: 'test-0.8.10-lock.mjs' },
  { name: 'test-0.8.10-p1-regressions.mjs', args: ['--no-real'] },
  { name: 'test-0.8.10-sending.mjs' },
  { name: 'test-0.8.10-p3.mjs' },
  { name: 'test-0.8.10-security.mjs' },
  { name: 'test-0.8.10-review-reuse.mjs' },
  { name: 'test-0.8.10-profile.mjs' },
  { name: 'test-0.8.10-instance-guard.mjs' },
  { name: 'test-0.8.10-autonomy.mjs' },
  { name: 'test-0.8.10-monitor.mjs' },
  { name: 'test-0.8.10-monitor-unknown.mjs' },
  { name: 'test-0.8.10-guard.mjs' },
  { name: 'test-0.9.0-collab.mjs', noPrecreateOutput: true },
  { name: 'test-0.10.0-scheduler.mjs' },
  { name: 'test-0.10.0-installer.mjs' },
];
const SKIP_TOP = new Set(['.git', 'output', 'config.json', 'node_modules', 'history', 'trash']);

const base = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-tests-'));
let failed = 0;
try {
  for (let i = 0; i < CASES.length; i++) {
    const item = CASES[i];
    const sandbox = path.join(base, item.name.replace(/\.mjs$/, ''));
    fs.mkdirSync(sandbox, { recursive: true });
    for (const ent of fs.readdirSync(ROOT, { withFileTypes: true })) {
      if (SKIP_TOP.has(ent.name)) continue;
      fs.cpSync(path.join(ROOT, ent.name), path.join(sandbox, ent.name), { recursive: true });
    }
    if (!item.noPrecreateOutput) fs.mkdirSync(path.join(sandbox, 'output', 'tmp'), { recursive: true });
    console.log('\n[run-tests] (' + (i + 1) + '/' + CASES.length + ') ' + item.name);
    const r = spawnSync(process.execPath, [path.join('scripts', item.name), ...(item.args || [])], {
      cwd: sandbox,
      stdio: 'inherit',
    });
    try { fs.rmSync(sandbox, { recursive: true, force: true }); } catch { /* ignore */ }
    if (r.error) {
      failed++;
      console.error('[run-tests] ERROR ' + item.name + ': ' + r.error.message);
      break;
    }
    if (r.status !== 0) {
      failed++;
      console.error('[run-tests] FAIL ' + item.name + ' exit=' + r.status);
      break;
    }
  }
} finally {
  try { fs.rmSync(base, { recursive: true, force: true }); } catch { /* ignore */ }
}
if (failed) {
  process.exitCode = 1;
} else {
  console.log('\n[run-tests] ALL PASS (' + CASES.length + ' files)');
}
