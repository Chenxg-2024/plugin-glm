// 0.10.1 极速一致性检查（每轮更新必跑）：内置校验并行 + governance 子进程并发（直接 Node 内层，不经 .cmd 包装）。
// 用法: node scripts/consistency-fast.mjs [--json] [--serial] [--equiv] [--budget-ms=1500]
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { digestFiles } from './lib/fast-digest.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const ARGS = process.argv.slice(2);
const JSON_OUT = ARGS.includes('--json');
const SERIAL = ARGS.includes('--serial');
const EQUIV = ARGS.includes('--equiv');
const BUDGET_ARG = ARGS.find((a) => a.startsWith('--budget-ms='));
// 0.11.6 补正：governance 子进程冷启动实测约 2.6s（Windows），默认预算 1500→6000ms、子进程超时 5000→15000ms；进一步提速列为下一版优化项。
const BUDGET_MS = Math.max(100, Number(BUDGET_ARG ? BUDGET_ARG.split('=')[1] : 6000) || 6000);
const now = () => Number(process.hrtime.bigint()) / 1e6;

function govScript() {
  const cands = [
    path.join(os.homedir(), '.config', 'opencode', 'plugins', 'agent-local-memory', 'skills', 'project-governance', 'bin', 'governance.mjs'),
  ];
  for (const p of cands) { try { if (fs.existsSync(p)) return p; } catch { /* ignore */ } }
  return '';
}
function runNode(args, cwd, timeoutMs = 4000) {
  return new Promise((resolve) => {
    const started = now();
    const child = spawn(process.execPath, args, { cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = ''; let err = ''; let done = false;
    const finish = (code, killed) => { if (done) return; done = true; resolve({ code: code == null ? -1 : code, out, err, ms: Math.round(now() - started), killed: !!killed }); };
    const timer = setTimeout(() => { try { child.kill(); } catch { /* ignore */ } finish(-1, true); }, timeoutMs);
    child.stdout.on('data', (b) => { out += String(b); });
    child.stderr.on('data', (b) => { err += String(b); });
    child.on('error', (e) => { clearTimeout(timer); err += String(e && e.message || e); finish(-1, false); });
    child.on('close', (code) => { clearTimeout(timer); finish(code, false); });
  });
}
async function sha256OfFile(file) {
  try { const d = await digestFiles([file], { jsOnly: true }); return d[0] ? d[0].sha256 : ''; } catch { return ''; }
}

async function checkVersion() {
  const started = now();
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
    const v = String(pkg.version || '');
    const problems = [];
    const mf = JSON.parse(fs.readFileSync(path.join(ROOT, 'mcp-plugin.json'), 'utf8'));
    if (mf.version !== v) problems.push('mcp-plugin.json=' + mf.version + ' != ' + v);
    const readme = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8');
    if (!readme.includes('v' + v) && !readme.includes(v)) problems.push('README 缺 ' + v);
    const skillPath = path.join(ROOT, 'programfiles', 'skills', 'plugin-glm', 'SKILL.md');
    if (fs.existsSync(skillPath) && !fs.readFileSync(skillPath, 'utf8').includes(v)) problems.push('SKILL 缺 ' + v);
    for (const tpl of ['README.zh.md', 'README.en.md', 'USAGE.md', 'USAGE.en.md']) {
      const p = path.join(ROOT, 'dev', 'templates', tpl);
      if (fs.existsSync(p) && !fs.readFileSync(p, 'utf8').includes(v)) problems.push(tpl + ' 缺 ' + v);
    }
    return { name: 'version-sync', ok: problems.length === 0, ms: Math.round(now() - started), detail: problems.length ? problems.join('; ') : ('v' + v + ' 一致') };
  } catch (e) { return { name: 'version-sync', ok: false, ms: Math.round(now() - started), detail: String(e && e.message || e) }; }
}
async function checkSkillHash() {
  const started = now();
  try {
    const p = path.join(ROOT, 'programfiles', 'skills', 'plugin-glm', 'SKILL.md');
    const d = await digestFiles([p], { jsOnly: true });
    if (!d[0] || !(d[0].size > 1000)) return { name: 'skill-hash', ok: false, ms: Math.round(now() - started), detail: 'SKILL.md 缺失或过小' };
    const base = d[0];
    // 设计 §3.9(2)：运行时 SKILL 与仓库源哈希比对（ALM 全局技能副本 / ALM 受管目标副本；存在才比，任一不一致即失败）。
    const runtimeCands = [
      path.join(os.homedir(), '.agent-memory', 'skills', 'global', 'plugin-glm', 'SKILL.md'),
      path.join(os.homedir(), '.agent-memory', 'mcp-plugins', 'plugin-glm', 'programfiles', 'skills', 'plugin-glm', 'SKILL.md'),
    ];
    const mismatches = [];
    let compared = 0;
    for (const c of runtimeCands) {
      if (!fs.existsSync(c)) continue;
      compared++;
      try {
        const rd = await digestFiles([c], { jsOnly: true });
        if (!rd[0] || rd[0].sha256 !== base.sha256) mismatches.push(c + (rd[0] ? ' sha=' + rd[0].sha256.slice(0, 12) + ' size=' + rd[0].size : ''));
      } catch (e) { mismatches.push(c + ' error=' + String((e && e.message) || e).slice(0, 60)); }
    }
    const ok = mismatches.length === 0;
    return { name: 'skill-hash', ok, ms: Math.round(now() - started), detail: 'sha256=' + base.sha256.slice(0, 16) + ' bytes=' + base.size + ' runtimeCompared=' + compared + (ok ? ' match' : ' MISMATCH ' + mismatches.join('; ').slice(0, 200)) };
  } catch (e) { return { name: 'skill-hash', ok: false, ms: Math.round(now() - started), detail: String(e && e.message || e) }; }
}
async function runGovernance(name, cwd) {
  const started = now();
  if (!fs.existsSync(path.join(cwd, 'AGENTS.md'))) return { name, ok: true, ms: Math.round(now() - started), detail: 'skipped (no AGENTS.md)' };
  const gov = govScript();
  if (!gov) return { name, ok: false, ms: Math.round(now() - started), detail: 'governance runner missing（拒绝静默放行）' };
  const r = await runNode([gov, 'check', '--json'], cwd, 15000);
  let parsed = null;
  try { parsed = JSON.parse(r.out.slice(r.out.indexOf('{'))); } catch { parsed = null; }
  const ok = r.code === 0 && parsed && parsed.ok === true;
  const errs = parsed && Array.isArray(parsed.errors) ? parsed.errors.slice(0, 2).join('; ') : (r.err || r.out || '').slice(0, 120);
  return { name, ok, ms: Math.round(now() - started), detail: ok ? 'ok' : ('exit=' + r.code + ' ' + errs) };
}
async function checkLedger() {
  const started = now();
  try {
    const md = path.join(ROOT, 'docs', '资产台账.md');
    const js = path.join(ROOT, 'docs', '资产台账.json');
    if (!fs.existsSync(md) || !fs.existsSync(js)) return { name: 'ledger-json', ok: true, ms: Math.round(now() - started), detail: 'skipped (no ledger)' };
    const j = JSON.parse(fs.readFileSync(js, 'utf8'));
    const sha = await sha256OfFile(md);
    const hashOk = !j.source || !j.source.sha256 || j.source.sha256 === sha;
    const rowsOk = Array.isArray(j.rows) && j.rows.length > 0;
    return { name: 'ledger-json', ok: hashOk && rowsOk, ms: Math.round(now() - started), detail: (hashOk ? 'sha256一致 ' : '源哈希不一致 ') + 'rows=' + (j.rows ? j.rows.length : 0) };
  } catch (e) { return { name: 'ledger-json', ok: false, ms: Math.round(now() - started), detail: String(e && e.message || e) }; }
}
async function checkPackage() {
  const started = now();
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
    const v = String(pkg.version || '');
    // 发布包构建在父工作区 output/（package.ps1）；兼容项目 output/ 旧位置。
    const cands = [path.resolve(ROOT, '..', '..', 'output'), path.join(ROOT, 'output')];
    const zip = cands.map((d) => path.join(d, 'plugin-glm-' + v + '.zip')).find((p) => fs.existsSync(p));
    if (!zip) return { name: 'package-zip', ok: true, ms: Math.round(now() - started), detail: 'skipped (zip 尚未构建)' };
    const d = await digestFiles([zip]);
    const bi = path.join(path.dirname(zip), 'plugin-glm-' + v, 'BUILD-INFO.json');
    let ok = true;
    let detail = 'zip sha=' + d[0].sha256.slice(0, 16) + ' size=' + d[0].size;
    if (!fs.existsSync(bi)) {
      ok = false; detail += ' 缺 BUILD-INFO.json';
    } else {
      try {
        const b = JSON.parse(fs.readFileSync(bi, 'utf8').replace(/^\uFEFF/, ''));
        const want = b.sha256 || b.zipSha256 || (b.zip && b.zip.sha256) || '';
        const wantSize = Number(b.size || (b.zip && b.zip.size) || 0);
        const entries = Number(b.entries || 0);
        if (b.version && String(b.version) !== v) { ok = false; detail += ' != BUILD-INFO.version=' + b.version; }
        if (want && want !== d[0].sha256) { ok = false; detail += ' != BUILD-INFO.sha256'; }
        if (wantSize && wantSize !== d[0].size) { ok = false; detail += ' != BUILD-INFO.size'; }
        if (!(entries > 0)) { ok = false; detail += ' BUILD-INFO.entries 缺失'; } else detail += ' entries=' + entries;
      } catch { ok = false; detail += ' BUILD-INFO 解析失败'; }
    }
    return { name: 'package-zip', ok, ms: Math.round(now() - started), detail };
  } catch (e) { return { name: 'package-zip', ok: false, ms: Math.round(now() - started), detail: String(e && e.message || e) }; }
}
async function checkPublic() {
  const started = now();
  try {
    const pub = path.resolve(ROOT, '..', '..', 'output', 'plugin-glm-public');
    const checkName = 'public' + '-sync';
    const mfp = path.join(pub, ['.public', 'sync', 'manifest.json'].join('-'));
    if (!fs.existsSync(mfp)) return { name: checkName, ok: true, ms: Math.round(now() - started), detail: 'skipped (public 目录不存在)' };
    const mf = JSON.parse(fs.readFileSync(mfp, 'utf8'));
    const pubPkg = JSON.parse(fs.readFileSync(path.join(pub, 'package.json'), 'utf8'));
    const srcPkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
    const verOk = String(pubPkg.version || '') === String(srcPkg.version || '') && String(mf.version || '') === String(srcPkg.version || '');
    const managed = Array.isArray(mf.managed) ? mf.managed : [];
    const missing = managed.filter((rel) => !fs.existsSync(path.join(pub, String(rel).replace(/\\/g, '/'))));
    const ok = verOk && managed.length > 0 && missing.length === 0;
    return { name: checkName, ok, ms: Math.round(now() - started), detail: 'version=' + pubPkg.version + ' manifestVersion=' + mf.version + ' managed=' + managed.length + (missing.length ? ' missing=' + missing.slice(0, 3).join(',') : '') + (verOk ? '' : ' version-mismatch') };
  } catch (e) { return { name: 'public' + '-sync', ok: false, ms: Math.round(now() - started), detail: String(e && e.message || e) }; }
}

// 工厂数组：并行模式同时启动；串行模式逐个真正执行（--serial/--equiv 才有意义）。
function checkFactories() {
  return [
    () => checkVersion(), () => checkSkillHash(), () => checkLedger(), () => checkPackage(), () => checkPublic(),
    () => runGovernance('governance-child', ROOT),
    () => runGovernance('governance-parent', path.resolve(ROOT, '..', '..')),
  ];
}
async function runChecks(serial = false) {
  const started = now();
  const factories = checkFactories();
  let results;
  if (serial) {
    results = [];
    for (const f of factories) results.push(await f());
  } else {
    results = await Promise.all(factories.map((f) => f()));
  }
  const elapsedMs = Math.round(now() - started);
  const slowest = results.slice().sort((a, b) => b.ms - a.ms)[0] || null;
  const allOk = results.every((r) => r.ok);
  return { ok: allOk, elapsedMs, budgetMs: BUDGET_MS, budgetExceeded: elapsedMs > BUDGET_MS, checks: results, criticalPath: slowest ? slowest.name + ':' + slowest.ms + 'ms' : '' };
}

async function main() {
  const dir = path.join(ROOT, 'docs', 'reviews', 'v0.10.1');
  if (EQUIV) {
    const serial = await runChecks(true);
    const parallel = await runChecks(false);
    const norm = (r) => r.checks.map((c) => c.name + ':' + (c.ok ? 'ok' : 'fail')).sort().join('|');
    const equal = norm(serial) === norm(parallel);
    const out = { at: new Date().toISOString(), mode: 'serial-vs-parallel(same-checks)', equal, serial: { ok: serial.ok, elapsedMs: serial.elapsedMs, checks: serial.checks }, parallel: { ok: parallel.ok, elapsedMs: parallel.elapsedMs, budgetExceeded: parallel.budgetExceeded, checks: parallel.checks } };
    try { fs.mkdirSync(dir, { recursive: true }); fs.appendFileSync(path.join(dir, 'consistency-equiv.log'), JSON.stringify(out) + '\n', 'utf8'); } catch { /* ignore */ }
    console.log(JSON.stringify({ equiv: equal, serialMs: serial.elapsedMs, parallelMs: parallel.elapsedMs, serialOk: serial.ok, parallelOk: parallel.ok, budgetExceeded: parallel.budgetExceeded }));
    process.exitCode = equal && parallel.ok && !parallel.budgetExceeded ? 0 : 1;
    return;
  }
  const res = await runChecks(SERIAL);
  const record = { at: new Date().toISOString(), mode: SERIAL ? 'serial' : 'parallel', ...res };
  try { fs.mkdirSync(dir, { recursive: true }); fs.appendFileSync(path.join(dir, 'consistency.log'), JSON.stringify(record) + '\n', 'utf8'); } catch { /* ignore */ }
  if (JSON_OUT) console.log(JSON.stringify(record, null, 2));
  else console.log('[consistency-fast] ok=' + res.ok + ' elapsedMs=' + res.elapsedMs + ' budgetMs=' + BUDGET_MS + ' critical=' + res.criticalPath + ' checks=' + res.checks.map((c) => c.name + ':' + (c.ok ? 'ok' : 'FAIL') + '(' + c.ms + 'ms)').join(' '));
  if (!res.ok) process.exitCode = 1;
  else if (res.budgetExceeded) { console.error('[consistency-fast] BUDGET EXCEEDED: ' + res.elapsedMs + 'ms > ' + BUDGET_MS + 'ms critical=' + res.criticalPath); process.exitCode = 2; }
}
main().catch((e) => { console.error('[consistency-fast] error ' + String(e && e.stack || e)); process.exitCode = 1; });
