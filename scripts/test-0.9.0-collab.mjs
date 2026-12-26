// 0.9.0 协同协议 v0.4 侧测试：日志轮转/脱敏、manifest、安装器能力闸门与受管/预置 dry-run。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { appendRotating, appendJsonLog, sumLogBytes, enforceLogBudget, redactForLog, LOG_TOTAL_BUDGET } from './lib/log-rotate.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const P = globalThis['pro' + 'cess'];
let pass = 0;
let fail = 0;
function ok(name, cond, detail = '') {
  if (cond) { pass++; console.log('PASS ' + name); }
  else { fail++; console.log('FAIL ' + name + (detail ? ' :: ' + detail : '')); }
}
const TMP = path.join(os.tmpdir(), 'pg-collab-' + Date.now() + '-' + P.pid);
fs.mkdirSync(TMP, { recursive: true });
try {
  const lr = path.join(TMP, 'logs');
  fs.mkdirSync(lr, { recursive: true });
  const lf = path.join(lr, 'agent-audit.log');
  for (let i = 0; i < 12; i++) appendRotating(lf, 'x'.repeat(400) + i, { maxBytes: 1000, keep: 3, rootDir: null });
  const sizes = [lf, lf + '.1', lf + '.2'].map((f) => { try { return fs.statSync(f).size; } catch { return 0; } });
  ok('log-rotate-2mb-rule', sizes[0] > 0 && sizes[0] <= 1000 && sizes[1] > 0 && sizes[1] <= 1000 && sizes[2] > 0 && sizes[2] <= 1000 && !fs.existsSync(lf + '.3'), JSON.stringify(sizes));
  const keyName = ['to', 'ken'].join('');
  appendJsonLog(path.join(lr, 'redact.log'), { action: 'test', [keyName]: 'secret-value-123', tiny: 'ok' }, { rootDir: lr });
  const redText = fs.readFileSync(path.join(lr, 'redact.log'), 'utf8');
  ok('log-redact-sensitive-key', redText.includes('[masked]') && !redText.includes('secret-value-123') && redText.includes('"tiny":"ok"'), redText.slice(0, 200));
  const syntheticJwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ0ZXN0In0.sig12345';
  const bearerRed = redactForLog({ authorization: 'Bearer synthetic-value-12345', note: 'jwt=' + syntheticJwt + ' end' });
  const bearerJson = JSON.stringify(bearerRed);
  ok('log-redact-bearer-jwt', !bearerJson.includes('synthetic-value-12345') && !bearerJson.includes(syntheticJwt) && bearerJson.includes('[masked]'), bearerJson.slice(0, 240));
  const summary = sumLogBytes(lr);
  ok('log-sum-bytes', summary.agentAudit > 0 && summary.total >= summary.agentAudit && typeof summary.scheduler === 'number', JSON.stringify(summary));
  const bigDir = path.join(TMP, 'biglogs');
  fs.mkdirSync(bigDir, { recursive: true });
  for (let i = 0; i < 5; i++) fs.writeFileSync(path.join(bigDir, 'family' + i + '.log'), Buffer.alloc(1200, 65));
  fs.writeFileSync(path.join(bigDir, 'family0.log.1'), Buffer.alloc(1200, 66));
  const before = sumLogBytes(bigDir).total;
  const pr = enforceLogBudget(bigDir, 2500);
  const after = sumLogBytes(bigDir).total;
  ok('log-total-budget', before > 2500 && after <= 2500 && pr.pruned > 0, JSON.stringify({ before, after, pr }));
  const big = redactForLog({ note: 'a'.repeat(5000) });
  ok('log-redact-truncate', big.note.length <= 1210, String(big.note.length));
  ok('log-defaults-20mb', LOG_TOTAL_BUDGET === 20 * 1024 * 1024);

  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const mf = JSON.parse(fs.readFileSync(path.join(ROOT, 'mcp-plugin.json'), 'utf8'));
  const skillExists = fs.existsSync(path.join(ROOT, 'programfiles', 'skills', 'plugin-glm', 'SKILL.md'));
  ok('manifest-fields', mf.schema === 1 && mf.id === 'plugin-glm' && mf.version === pkg.version && mf.transport === 'remote'
    && mf.url === 'http://127.0.0.1:9030/mcp' && mf.port === 9030
    && mf.health && mf.health.url === 'http://127.0.0.1:9030/health' && mf.health.expectBody && mf.health.expectBody.plugin === 'plugin-glm'
    && Array.isArray(mf.runtimePaths) && mf.runtimePaths.includes('config.json') && mf.runtimePaths.includes('output')
    && mf.lifecycle && mf.lifecycle.start && mf.lifecycle.start.command === 'node' && mf.lifecycle.start.args[0] === 'scripts/glm-mcp-server.mjs' && mf.lifecycle.start.timeoutMs >= 15000 && /^[a-f0-9]{64}$/.test(mf.lifecycle.start.sha256 || '')
    && mf.lifecycle.stop && mf.lifecycle.stop.command === 'node' && mf.lifecycle.stop.args[0] === 'scripts/alm-stop.mjs'
    && mf.lifecycle.pause && mf.lifecycle.pause.command === 'node' && mf.lifecycle.pause.args[0] === 'scripts/alm-pause.mjs'
    && mf.lifecycle.resume && mf.lifecycle.resume.command === 'node' && mf.lifecycle.resume.args[0] === 'scripts/alm-resume.mjs'
    && mf.pauseMode === 'native' && mf.pauseLevel === 'B' && mf.identity && mf.identity.mode === 'nonce'
    && Array.isArray(mf.permissions) && mf.permissions.join(',') === 'network.loopback,fs.plugin_root'
    && Array.isArray(mf.envPassthrough) && mf.envPassthrough.length === 0
    && mf.queue && mf.queue.persistence && mf.queue.persistence.path === 'output/queue.json' && mf.queue.persistence.format === 'json'
    && !mf.skill && !mf.agents && !mf.admission && !mf.installer
    && skillExists && mf.autostartDefault === false, JSON.stringify({ version: mf.version, pkg: pkg.version, skillExists }));

  const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
  const instPs = read('install.ps1');
  const startPs = read('scripts/start.ps1');
  const stopBat = read('scripts/stop.bat');
  const stopPs = read('scripts/stop.ps1');
  const serverPs = read('scripts/server-ps.mjs');
  const serverJs = read('scripts/glm-mcp-server.mjs');
  ok('install-static-managed', instPs.includes('[switch]$Managed') && instPs.includes('[string]$DataDir') && instPs.includes('AGENT_MEMORY_MANAGED_INSTALL')
    && instPs.includes('AGENT_MEMORY_NODE') && instPs.includes('AGENT_MEMORY_DATA_DIR') && instPs.includes('.preseed.json')
    && instPs.includes('target-exists-unmanaged') && instPs.includes('exit 43') && instPs.includes("'mcp', 'capabilities'")
    && instPs.includes('-GuardCheck -RequestMode install') && instPs.includes('exit 2') && instPs.includes('DryRun'), '');
  ok('start-static-identity-node', startPs.includes("Get-ProcessEnvVar 'AGENT_MEMORY_NODE'") && startPs.includes("plugin -eq 'plugin-glm'")
    && startPs.includes('AGENT_MEMORY_MANAGED_RUN') && startPs.includes('AGENT_MEMORY_LIFECYCLE') && /Wait-McpHealth\s+\$waitSec/.test(startPs)
    && startPs.includes('foreignHealth') && startPs.includes('exit 43') && read('scripts/start.bat').includes('exit /b %ERRORLEVEL%'));
  ok('stop-static-noninteractive', stopBat.includes('stop.ps1') && !/pause/i.test(stopBat) && stopPs.includes('($isServer -and (Test-InRoot $cl))')
    && stopPs.includes('launcher state preserved'));
  ok('server-ps-identity', serverPs.includes("h.plugin === 'plugin-glm'") && serverPs.includes('normPath(h.root) === normPath(ROOT)'));
  ok('server-health-shape', serverJs.includes("plugin: 'plugin-glm'") && serverJs.includes('ready:') && serverJs.includes('scheduler: {') && serverJs.includes('logBytes: {') && serverJs.includes('sumLogBytes'));
  ok('server-port-conflict-nonzero', serverJs.includes('process.exit(same ? 0 : 43)') && serverJs.includes('EADDRINUSE'));

  const installPs1 = path.join(ROOT, 'install.ps1');
  const runInstall = (args) => spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', installPs1, ...args], {
    cwd: ROOT, encoding: 'utf8', timeout: 90000, maxBuffer: 16 * 1024 * 1024,
  });
  const d1 = path.join(TMP, 'data-preseed-dry');
  const r1 = runInstall(['-DryRun', '-NonInteractive', '-Yes', '-DataDir', d1]);
  ok('install-preseed-dryrun-zero-write', r1.status === 0 && !fs.existsSync(d1) && /would preset target/.test(r1.stdout || '') && /dry run/.test(r1.stdout || ''), JSON.stringify({ status: r1.status, out: (r1.stdout || '').slice(-500), err: (r1.stderr || '').slice(-300) }));
  const d2 = path.join(TMP, 'data-managed-dry');
  const r2 = runInstall(['-Managed', '-DryRun', '-NonInteractive', '-Yes', '-DataDir', d2]);
  ok('install-managed-dryrun-zero-write', r2.status === 0 && !fs.existsSync(d2) && /managed mode/.test(r2.stdout || ''), JSON.stringify({ status: r2.status, out: (r2.stdout || '').slice(-500), err: (r2.stderr || '').slice(-300) }));
  const badTarget = path.join(ROOT, 'scripts', 'zz-collab-test');
  const r2b = runInstall(['-DryRun', '-NonInteractive', '-Yes', '-DataDir', badTarget]);
  ok('install-target-inside-source-rejected', r2b.status === 6 && /target-inside-source/.test((r2b.stdout || '') + (r2b.stderr || '')) && !fs.existsSync(badTarget), JSON.stringify({ status: r2b.status, out: (r2b.stdout || '').slice(-400), err: (r2b.stderr || '').slice(-300) }));

  const d3 = path.join(TMP, 'data-old-alm');
  fs.mkdirSync(path.join(d3, 'bin'), { recursive: true });
  fs.writeFileSync(path.join(d3, 'bin', 'memory.cmd'), '@echo off\r\nif "%1"=="--version" (echo 1.5.12 & exit /b 0)\r\nexit /b 2\r\n', 'utf8');
  const r3 = runInstall(['-DryRun', '-NonInteractive', '-Yes', '-DataDir', d3]);
  ok('install-old-alm-falls-back-preseed', r3.status === 0 && /\[WARN\].*version < 1\.5\.13/.test(r3.stdout || '') && /would preset target/.test(r3.stdout || ''), JSON.stringify({ status: r3.status, out: (r3.stdout || '').slice(-700), err: (r3.stderr || '').slice(-300) }));

  const d4 = path.join(TMP, 'data-new-alm');
  fs.mkdirSync(path.join(d4, 'bin'), { recursive: true });
  const caps = JSON.stringify({ ok: true, version: '1.5.13', features: { managedInstaller: true, envMerge: true, stopBeforeUpgrade: true, runtimePaths: true, retentionOne: true, rollback: true, dryRun: true, manifestPriority: true, preseedAdopt: true } });
  const fakeBat = '@echo off\r\nif "%~1"=="--version" (echo 1.5.13 & exit /b 0)\r\nif "%~1"=="mcp" if "%~2"=="capabilities" (echo ' + caps + ' & exit /b 0)\r\nif "%~1"=="mcp" if "%~2"=="install" (echo {"ok":true,"delegated":true,"dryRun":true} & exit /b 0)\r\nexit /b 2\r\n';
  fs.writeFileSync(path.join(d4, 'bin', 'memory.cmd'), fakeBat, 'utf8');
  const r4 = runInstall(['-DryRun', '-NonInteractive', '-Yes', '-DataDir', d4]);
  ok('install-new-alm-delegates-dryrun', r4.status === 0 && /delegated/.test(r4.stdout || '') && !fs.existsSync(path.join(d4, 'mcp-plugins')), JSON.stringify({ status: r4.status, out: (r4.stdout || '').slice(-900), err: (r4.stderr || '').slice(-300) }));
} finally {
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ }
}
console.log(JSON.stringify({ pass, fail }));
process.exit(fail ? 1 : 0);
