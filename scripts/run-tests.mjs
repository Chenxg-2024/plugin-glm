// 0.10.1：并行 + 内容寻址测试缓存的全量回归运行器。
// - 每次运行前对测试相关输入（scripts、programfiles、dev 目录与根级发布文件）做内容摘要作为缓存指纹；
// - 输入未变（如仅改 docs/progress）→ 秒级命中缓存并返回上次全绿结果；
// - 输入变化或 --fresh/--full → 真实全量并行执行（每测试独立临时沙箱，不写项目根 output/）；
// - 不缓存失败：任一测试失败即 exit 1，不写缓存。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { digestFiles } from './lib/fast-digest.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ARGS = process.argv.slice(2);
const FRESH = ARGS.includes('--fresh') || ARGS.includes('--full') || ARGS.includes('--no-cache');
const SERIAL = ARGS.includes('--serial');
const CONC_ARG = ARGS.find((a) => a.startsWith('--concurrency='));
const RUNNER_VERSION = '0.11.3-fixed-r1-fast-parallel-v1';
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
  { name: 'test-0.10.1-auto-run.mjs' },
  { name: 'test-0.10.1-page-budget.mjs' },
  { name: 'test-0.10.1-upload.mjs' },
  { name: 'test-0.10.1-limits.mjs' },
  { name: 'test-0.10.1-migration.mjs' },
  { name: 'test-0.10.1-cid-adopt.mjs' },
  { name: 'test-0.10.1-auto-recovery.mjs' },
  { name: 'test-0.10.1-page-probe.mjs' },
  { name: 'test-0.10.1-consistency.mjs' },
  { name: 'test-0.11.0-alm-v14.mjs' },
  { name: 'test-0.11.1-rename-recovery.mjs' },
  { name: 'test-0.11.2-window-control.mjs' },
  { name: 'test-0.11.4-model-fallback.mjs' },
  { name: 'test-0.11.4-model-degrade-flow.mjs' },
  { name: 'test-0.11.4-scheduler-hardening.mjs' },
  { name: 'test-0.11.5-install-resilience.mjs' },
  { name: 'test-0.11.5-rename-refresh-verify.mjs' },
  { name: 'test-0.11.5-alm-detect-adopt.mjs' },
  { name: 'test-0.11.5-scope-addendum.mjs' },
  { name: 'test-0.11.6-session-rebind.mjs' },
  { name: 'test-0.11.6-suspend-resume.mjs' },
  { name: 'test-0.11.6-result-cache-24h.mjs' },
  { name: 'test-0.11.6-blank-tab-sweep.mjs' },
  { name: 'test-0.11.6-fixed-r1-install.mjs' },
  { name: 'test-0.11.6-fixed-r1-flow.mjs' },
  { name: 'test-0.12.0-provider.mjs' },
  { name: 'test-0.12.0-provider-orchestrator.mjs' },
  { name: 'test-0.12.0-provider-adapters.mjs' },
  { name: 'test-0.12.0-provider-task-state.mjs' },
  { name: 'test-0.12.0-qwen-page.mjs' },
  { name: 'test-0.12.0-provider-flow.mjs' },
];
const SKIP_TOP = new Set(['.git', 'output', 'config.json', 'node_modules', 'history', 'trash', 'docs']);
const COPY_DIRS = ['scripts', 'programfiles', 'dev'];
const CACHE_DIR = path.join(os.tmpdir(), 'pg-test-cache');
const CACHE_TAG = String(ROOT).replace(/[^A-Za-z0-9]+/g, '_').slice(-72);
const CACHE_FILE = path.join(CACHE_DIR, CACHE_TAG + '.cache.json');
const INPUT_MAP_FILE = path.join(CACHE_DIR, CACHE_TAG + '.input-map.json');
const now = () => Number(process.hrtime.bigint()) / 1e6;

// 与 prepareSandbox 完全同一枚举来源：COPY_DIRS 递归文件 + 根级非 SKIP 文件（CHANGELOG/LICENSE/MANIFEST/package-lock 等自动纳入）。
function collectSandboxFiles() {
  const files = [];
  for (const d of COPY_DIRS) {
    const abs = path.join(ROOT, d);
    if (!fs.existsSync(abs)) continue;
    for (const rel of listFilesRec(abs)) files.push(path.join(abs, rel));
  }
  for (const ent of fs.readdirSync(ROOT, { withFileTypes: true })) {
    if (!ent.isFile() || SKIP_TOP.has(ent.name)) continue;
    files.push(path.join(ROOT, ent.name));
  }
  return files.sort();
}

function listFilesRec(dir, base = dir, out = []) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (ent.name === 'node_modules' || ent.name === '.git') continue;
    const p = path.join(dir, ent.name);
    if (ent.isDirectory()) listFilesRec(p, base, out);
    else if (ent.isFile()) out.push(path.relative(base, p).replace(/\\/g, '/'));
  }
  return out;
}

async function inputFingerprint() {
  const files = collectSandboxFiles();
  const envTag = process.version + ':' + process.platform + ':' + RUNNER_VERSION;
  const entries = files.map((p) => {
    const st = fs.statSync(p);
    return { p, rel: path.relative(ROOT, p).replace(/\\/g, '/'), size: st.size, mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs, sig: st.size + ':' + st.mtimeMs + ':' + st.ctimeMs };
  });
  let prev = null;
  try { prev = JSON.parse(fs.readFileSync(INPUT_MAP_FILE, 'utf8')); } catch { prev = null; }
  const prevFiles = prev && prev.files && typeof prev.files === 'object' ? prev.files : null;
  if (prevFiles && prev.envTag === envTag && prev.count === entries.length && entries.every((e) => prevFiles[e.rel] && prevFiles[e.rel].sig === e.sig && prevFiles[e.rel].sha256)) {
    // 所有可复制入沙箱的文件 stat 三元（size+mtimeMs+ctimeMs）未变：复用上次内容摘要（--fresh 强制重算）。
    return prev.fingerprint;
  }
  const need = entries.filter((e) => !(prevFiles && prevFiles[e.rel] && prevFiles[e.rel].sig === e.sig && prevFiles[e.rel].sha256));
  const got = await digestFiles(need.map((e) => e.p), { jsOnly: true });
  const shaByRel = {};
  const needSet = new Set(need.map((n) => n.rel));
  for (const e of entries) if (!needSet.has(e.rel) && prevFiles && prevFiles[e.rel] && prevFiles[e.rel].sig === e.sig && prevFiles[e.rel].sha256) shaByRel[e.rel] = prevFiles[e.rel].sha256;
  need.forEach((e, i) => { shaByRel[e.rel] = got[i].sha256; });
  const manifest = entries.map((e) => e.rel + ':' + e.size + ':' + shaByRel[e.rel]).join('\n');
  const tmp = path.join(os.tmpdir(), 'pg-inputhash-' + process.pid + '-' + Date.now() + '.txt');
  fs.writeFileSync(tmp, manifest, 'utf8');
  try {
    const out = await digestFiles([tmp], { jsOnly: true });
    const fingerprint = out[0].sha256 + ':' + entries.length + ':' + envTag;
    const filesMap = {};
    for (const e of entries) filesMap[e.rel] = { sig: e.sig, sha256: shaByRel[e.rel] };
    try { fs.mkdirSync(CACHE_DIR, { recursive: true }); fs.writeFileSync(INPUT_MAP_FILE, JSON.stringify({ envTag, count: entries.length, fingerprint, files: filesMap }), 'utf8'); } catch { /* ignore */ }
    return fingerprint;
  } finally { try { fs.unlinkSync(tmp); } catch { /* ignore */ } }
}

function readCache() {
  try { return JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8')); } catch { return null; }
}
function writeCache(obj) {
  try { fs.mkdirSync(CACHE_DIR, { recursive: true }); fs.writeFileSync(CACHE_FILE, JSON.stringify(obj, null, 2) + '\n', 'utf8'); } catch { /* ignore */ }
}

function prepareSandbox(base, item) {
  const sandbox = path.join(base, item.name.replace(/[^a-z0-9._-]/gi, '_'));
  fs.mkdirSync(sandbox, { recursive: true });
  // 打包树（含 MANIFEST.sha256）中 test-0.9.0-collab 会调用 install.ps1 自检并逐项核对 MANIFEST（含 docs/ 文件）；
  // 开发根无 MANIFEST 不需复制 docs/（保持 25 测试沙箱轻量），仅打包树运行该测试时补复制 docs/。
  const needDocs = fs.existsSync(path.join(ROOT, 'MANIFEST.sha256')) && item.name === 'test-0.9.0-collab.mjs';
  for (const ent of fs.readdirSync(ROOT, { withFileTypes: true })) {
    const isDocs = ent.name === 'docs';
    if (SKIP_TOP.has(ent.name) && !(isDocs && needDocs)) continue;
    const src = path.join(ROOT, ent.name);
    const dst = path.join(sandbox, ent.name);
    if (ent.isDirectory()) {
      if (!COPY_DIRS.includes(ent.name) && !(isDocs && needDocs)) continue;
      fs.cpSync(src, dst, { recursive: true });
    } else if (ent.isFile()) {
      fs.cpSync(src, dst);
    }
  }
  if (!item.noPrecreateOutput) fs.mkdirSync(path.join(sandbox, 'output', 'tmp'), { recursive: true });
  return sandbox;
}

function runCase(base, item) {
  return new Promise((resolve) => {
    const started = now();
    let sandbox;
    try { sandbox = prepareSandbox(base, item); }
    catch (e) { resolve({ name: item.name, ok: false, ms: Math.round(now() - started), out: 'sandbox-error: ' + String(e && e.message || e) }); return; }
    const child = spawn(process.execPath, [path.join('scripts', item.name), ...(item.args || [])], { cwd: sandbox, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let done = false;
    const finish = (code, signal) => {
      if (done) return; done = true;
      clearTimeout(timer);
      try { fs.rmSync(sandbox, { recursive: true, force: true }); } catch { /* ignore */ }
      resolve({ name: item.name, ok: code === 0, code: code == null ? -1 : code, signal: signal || '', ms: Math.round(now() - started), out });
    };
    const timer = setTimeout(() => { try { child.kill(); } catch { /* ignore */ } finish(-1, 'timeout'); }, 240000);
    child.stdout.on('data', (b) => { out += String(b); });
    child.stderr.on('data', (b) => { out += String(b); });
    child.on('error', (e) => { out += '\nspawn-error: ' + String(e && e.message || e); finish(-1, 'error'); });
    child.on('close', (code, signal) => finish(code, signal));
  });
}

async function main() {
  const total0 = now();
  const cpus = (() => { try { return os.cpus().length; } catch { return 4; } })();
  const concurrency = SERIAL ? 1 : Math.max(1, Math.min(CASES.length, Number(CONC_ARG ? CONC_ARG.split('=')[1] : 0) || Math.min(8, Math.max(2, cpus - 1))));
  const modeTag = SERIAL ? 'serial' : ('parallel:' + concurrency);
  let fingerprint = '';
  if (!FRESH) {
    try {
      fingerprint = await inputFingerprint();
      const cache = readCache();
      if (cache && cache.ok === true && cache.fingerprint === fingerprint && cache.tests === CASES.length && cache.modeTag === modeTag) {
        console.log('[run-tests] CACHE HIT（输入内容未变：沙箱文件集 scripts、programfiles、dev 目录与根发布文件）tests=' + CASES.length + ' mode=' + modeTag + ' ALL PASS ok=true fail=0 cachedAt=' + cache.at + ' lastRealRunMs=' + cache.elapsedMs + ' retriedLastRun=' + JSON.stringify(cache.retried || []) + ' fingerprint=' + fingerprint.slice(0, 16) + ' totalMs=' + Math.round(now() - total0));
        return;
      }
    } catch (e) { console.error('[run-tests] fingerprint failed, fallback fresh run: ' + String(e && e.message || e)); }
  }
  if (!fingerprint) { try { fingerprint = await inputFingerprint(); } catch { fingerprint = 'nofp:' + Date.now(); } }
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-tests-'));
  const results = new Array(CASES.length);
  const retried = [];
  let next = 0;
  const startedReal = now();
  try {
    const worker = async () => {
      for (;;) {
        const i = next++;
        if (i >= CASES.length) return;
        let r = await runCase(base, CASES[i]);
        if (!r.ok) {
          console.log('[run-tests] WARN first-run-failed → RETRY ' + (i + 1) + '/' + CASES.length + ' ' + r.name + ' (独立沙箱重跑一次以排除环境抖动；通过亦记 flaky)');
          const r2 = await runCase(base, CASES[i]);
          if (r2.ok) { r2.retried = true; r2.firstFailure = (r.out || '').slice(-500); console.log('[run-tests] flaky-first-failure-tail :: ' + String(r.out || '').replace(/\s+/g, ' ').slice(-700)); r = r2; retried.push(r.name); console.log('[run-tests] WARN retry-pass(flaky): ' + r.name); }
          else { r.out = (r.out || '') + '\n--- retry ---\n' + (r2.out || ''); r.ms = r.ms + r2.ms; }
        }
        results[i] = r;
        console.log((r.ok ? '[run-tests] PASS ' : '[run-tests] FAIL ') + (i + 1) + '/' + CASES.length + ' ' + r.name + ' (' + r.ms + 'ms' + (r.retried ? ', retry-pass' : '') + ')');
      }
    };
    await Promise.all(Array.from({ length: concurrency }, () => worker()));
  } finally {
    try { fs.rmSync(base, { recursive: true, force: true }); } catch { /* ignore */ }
  }
  const failed = results.filter((r) => !r || !r.ok);
  const elapsedMs = Math.round(now() - startedReal);
  if (failed.length) {
    for (const r of failed) {
      console.error('\n[run-tests] ===== FAILED ' + (r && r.name) + ' exit=' + (r && r.code) + ' =====');
      console.error(String((r && r.out) || '').slice(-1800));
    }
    console.error('\n[run-tests] FAILED ' + failed.length + '/' + CASES.length + ' files (parallel=' + concurrency + ')');
    process.exitCode = 1;
    return;
  }
  const rec = { fingerprint, ok: true, tests: CASES.length, pass: CASES.length, fail: 0, modeTag, concurrency, retried, flaky: retried.length > 0, elapsedMs, at: new Date().toISOString(), runner: RUNNER_VERSION };
  writeCache(rec);
  console.log('\n[run-tests] ALL PASS (' + CASES.length + ' files) parallel=' + concurrency + ' elapsedMs=' + elapsedMs + ' totalMs=' + Math.round(now() - total0) + ' retried=' + JSON.stringify(retried));
}
main().catch((e) => { console.error('[run-tests] fatal ' + String(e && e.stack || e)); process.exitCode = 1; });
