// 单实例启动闸门回归（使用独立临时 root，不碰真实服务互斥锁）。
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HELPER = path.join(ROOT, 'scripts', 'lib', 'instance-guard.ps1');
const TMP = path.join(ROOT, 'output', 'tmp', 'test-guard-' + process.pid);
const FAKE_ROOT = path.join(TMP, 'fake-root');
fs.mkdirSync(FAKE_ROOT, { recursive: true });

let pass = 0;
let fail = 0;
const ok = (name, cond, extra = '') => {
  if (cond) { pass++; console.log('PASS', name); }
  else { fail++; console.log('FAIL', name, extra); }
};
const read = (p) => fs.readFileSync(p, 'utf8');
const psq = (p) => "'" + String(p).replace(/'/g, "''") + "'";

function runPs(exe, args, timeout = 30000) {
  const r = spawnSync(exe, args, { encoding: 'utf8', timeout });
  if (r.error && r.error.code === 'ENOENT') return null;
  return { status: r.status, out: String(r.stdout || '').trim(), err: String(r.stderr || '').trim() };
}
function parseJson(r) {
  if (!r || r.status !== 0) return { error: r ? (r.err || r.out || ('exit ' + r.status)) : 'missing' };
  try { return JSON.parse(r.out.split(/\r?\n/).filter(Boolean).pop()); } catch (e) { return { error: 'bad-json ' + r.out }; }
}

// ---------- static guardrails ----------
const startPs = read(path.join(ROOT, 'scripts', 'start.ps1'));
const startBat = read(path.join(ROOT, 'scripts', 'start.bat'));
const startMcpBat = read(path.join(ROOT, 'scripts', 'start-mcp.bat'));
const installBat = read(path.join(ROOT, 'install.bat'));
const installPs = read(path.join(ROOT, 'install.ps1'));
const glmMcp = read(path.join(ROOT, 'scripts', 'glm-mcp.mjs'));
const glmMcpServer = read(path.join(ROOT, 'scripts', 'glm-mcp-server.mjs'));

ok('static-guardcheck-param', startPs.includes('$GuardCheck') && startPs.includes('-GuardCheck'));
ok('static-mutex-abandoned', startPs.includes('instance-guard.ps1') && startPs.includes('AbandonedMutexException') && startPs.includes('instance-guard.ps1'));
ok('static-client-entry', startPs.includes('$ClientEntry') && startPs.includes("Enter-PluginInstance 'mcp'"));
ok('static-bat-requestmodes', ['menu', 'visible', 'hidden', 'mcp', 'mcp-bg', 'profile'].every((m) => startBat.includes('-GuardCheck -RequestMode ' + m)));
ok('static-bat-exact-10', startBat.includes('if "%ERRORLEVEL%"=="10" goto guardExit') && !startBat.includes('if errorlevel 10'));
ok('static-bat-guard-order-visible', (() => {
  const i = startBat.indexOf(':argVisible');
  const j = startBat.indexOf(':argVisibleTakeover');
  const block = i >= 0 && j > i ? startBat.slice(i, j) : '';
  return block.includes('-GuardCheck -RequestMode visible') && block.indexOf('-GuardCheck') < block.indexOf('-Mode visible');
})());
ok('static-menu-visible-guard', (() => {
  const i = startBat.indexOf(':menuVisible');
  const j = startBat.indexOf(':menuHidden');
  const block = i >= 0 && j > i ? startBat.slice(i, j) : '';
  return block.includes('-GuardCheck -RequestMode visible') && block.indexOf('-GuardCheck') < block.indexOf('-Mode visible -MenuMode');
})());
ok('static-start-mcp-exempt', startMcpBat.includes('-ClientEntry') && !startMcpBat.includes('GuardCheck') && !startMcpBat.includes('-RequestMode'));
ok('static-client-entry-exempt', !glmMcp.includes('GuardCheck') && !glmMcpServer.includes('GuardCheck'));
ok('static-install-guard', installPs.includes('-GuardCheck -RequestMode install') && installPs.includes('exit 2') && /if errorlevel 2 goto rc2/.test(installBat.replace(/\r/g, '')) && installBat.includes('pause'), 'install guard/exit2/menu');
ok('static-takeover-log', startPs.includes('instance-guard-takeover-background') && startPs.includes('Test-PluginActiveTasksWarning') && startPs.includes('instance-guard-takeover-timeout'));
ok('static-ps1-bom', (() => {
  const bad = [];
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (e.isDirectory()) {
        if (['node_modules', 'output', 'history', '.git'].includes(e.name)) continue;
        walk(path.join(dir, e.name));
      } else if (e.isFile() && e.name.toLowerCase().endsWith('.ps1')) {
        const p = path.join(dir, e.name);
        const b = fs.readFileSync(p);
        const bom = b.length >= 3 && b[0] === 0xEF && b[1] === 0xBB && b[2] === 0xBF;
        const nonAscii = b.subarray(bom ? 3 : 0).some((v) => v > 0x7F);
        if (nonAscii && !bom) bad.push(path.relative(ROOT, p));
      }
    }
  };
  walk(ROOT);
  return bad.length === 0 || bad.join(',');
})());

// ---------- temp PS probes ----------
function writeProbe(name, content) {
  const p = path.join(TMP, name);
  fs.writeFileSync(p, content, 'utf8');
  return p;
}
const PROBE = writeProbe('probe.ps1', [
  'param([string]$Root, [string]$StateFile, [string]$HealthJson, [string]$Mode)',
  ". " + psq(HELPER),
  '$h = $null',
  'if ($HealthJson) { $h = $HealthJson | ConvertFrom-Json }',
  '$i = Get-PluginInstanceStateInfo -Root $Root -StateFile $StateFile -Health $h',
  '$d = Get-PluginInstanceDecision -StateInfo $i -RequestMode $Mode',
  '[pscustomobject]@{ active = $i.active; hostAlive = $i.hostAlive; serviceRunning = $i.serviceRunning; allow = $d.allow; reason = $d.reason; takeoverBackground = $d.takeoverBackground } | ConvertTo-Json -Compress',
  ''
].join('\n'));
const PROBE_MUTEX = writeProbe('probe-mutex.ps1', [
  'param([string]$Root, [string]$OtherRoot)',
  ". " + psq(HELPER),
  '[pscustomobject]@{ a = (Get-PluginInstanceMutexName $Root); b = (Get-PluginInstanceMutexName ($Root + "/")); c = (Get-PluginInstanceMutexName $OtherRoot) } | ConvertTo-Json -Compress',
  ''
].join('\n'));
const HOLD = writeProbe('hold-mutex.ps1', [
  'param([string]$Root)',
  ". " + psq(HELPER),
  '$m = New-Object System.Threading.Mutex($false, (Get-PluginInstanceMutexName $Root))',
  '$ok = $m.WaitOne(0)',
  'Write-Output ("HELD=" + $ok)',
  'Start-Sleep -Seconds 30',
  ''
].join('\n'));
const WAIT = writeProbe('wait-mutex.ps1', [
  'param([string]$Root)',
  ". " + psq(HELPER),
  '$m = New-Object System.Threading.Mutex($false, (Get-PluginInstanceMutexName $Root))',
  'try { $ok = $m.WaitOne(0); Write-Output ("RESULT=GOT:" + $ok) } catch [System.Threading.AbandonedMutexException] { Write-Output "RESULT=ABANDONED" }',
  ''
].join('\n'));

function runProbe(exe, { root, stateFile, health, mode }) {
  return parseJson(runPs(exe, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', PROBE, '-Root', root, '-StateFile', stateFile, '-HealthJson', health || '', '-Mode', mode]));
}
function psBodies() {
  const list = [{ name: 'powershell.exe', exe: 'powershell.exe' }];
  const probe = spawnSync('pwsh', ['-NoProfile', '-Command', 'exit 0'], { encoding: 'utf8' });
  if (!probe.error) list.push({ name: 'pwsh', exe: 'pwsh' });
  return list;
}

for (const body of psBodies()) {
  const exe = body.exe;
  const p = body.name;

  const mx = parseJson(runPs(exe, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', PROBE_MUTEX, '-Root', FAKE_ROOT, '-OtherRoot', path.join(TMP, 'other-root')]));
  ok(p + '-mutex-name', !mx.error && mx.a === mx.b && mx.a !== mx.c && /^Local\\plugin-glm-host-[0-9a-f]{16}$/.test(mx.a), JSON.stringify(mx));

  const deadState = path.join(TMP, 'state-dead.json');
  fs.writeFileSync(deadState, JSON.stringify({ mode: 'visible', mcpHostPid: 99999999, mcpPid: 99999998, ownerPid: 99999997, hwnd: 0 }), 'utf8');
  const stale = runProbe(exe, { root: FAKE_ROOT, stateFile: deadState, health: '', mode: 'visible' });
  ok(p + '-stale-state-inactive', !stale.error && stale.active === false && stale.hostAlive === false && stale.allow === true, JSON.stringify(stale));

  const svcHealth = JSON.stringify({ pid: 4242, ownerPid: 0, mode: 'detached' });
  const svcVisible = runProbe(exe, { root: FAKE_ROOT, stateFile: deadState, health: svcHealth, mode: 'visible' });
  const svcHidden = runProbe(exe, { root: FAKE_ROOT, stateFile: deadState, health: svcHealth, mode: 'hidden' });
  const svcMcp = runProbe(exe, { root: FAKE_ROOT, stateFile: deadState, health: svcHealth, mode: 'mcp' });
  const svcBg = runProbe(exe, { root: FAKE_ROOT, stateFile: deadState, health: svcHealth, mode: 'mcp-bg' });
  const svcMenu = runProbe(exe, { root: FAKE_ROOT, stateFile: deadState, health: svcHealth, mode: 'menu' });
  const svcInstall = runProbe(exe, { root: FAKE_ROOT, stateFile: deadState, health: svcHealth, mode: 'install' });
  const svcStatus = runProbe(exe, { root: FAKE_ROOT, stateFile: deadState, health: svcHealth, mode: 'status' });
  ok(p + '-service-only-state', !svcVisible.error && svcVisible.serviceRunning === true && svcVisible.hostAlive === false && svcVisible.active === true, JSON.stringify(svcVisible));
  ok(p + '-service-only-manual-takeover', [svcVisible, svcHidden, svcMcp].every((x) => !x.error && x.allow === true && x.takeoverBackground === true), JSON.stringify({ v: svcVisible, h: svcHidden, m: svcMcp }));
  ok(p + '-service-only-background-blocked', [svcBg, svcInstall].every((x) => !x.error && x.allow === false), JSON.stringify({ b: svcBg, i: svcInstall }));
  ok(p + '-service-only-menu-allowed', !svcMenu.error && svcMenu.allow === true && svcMenu.takeoverBackground === false, JSON.stringify(svcMenu));
  ok(p + '-service-only-readonly-allowed', !svcStatus.error && svcStatus.allow === true, JSON.stringify(svcStatus));

  const dummy = spawn(exe, ['-NoProfile', '-Command', 'Start-Sleep -Seconds 30 # ' + FAKE_ROOT + ' start.ps1'], { stdio: 'ignore', windowsHide: true });
  await new Promise((r) => setTimeout(r, 700));
  const liveState = path.join(TMP, 'state-host-' + p + '.json');
  fs.writeFileSync(liveState, JSON.stringify({ mode: 'hidden', mcpHostPid: dummy.pid, mcpPid: 0, ownerPid: 0, hwnd: 0 }), 'utf8');
  const hostVisible = runProbe(exe, { root: FAKE_ROOT, stateFile: liveState, health: '', mode: 'visible' });
  const hostHidden = runProbe(exe, { root: FAKE_ROOT, stateFile: liveState, health: '', mode: 'hidden' });
  const hostMcp = runProbe(exe, { root: FAKE_ROOT, stateFile: liveState, health: '', mode: 'mcp' });
  const hostBg = runProbe(exe, { root: FAKE_ROOT, stateFile: liveState, health: '', mode: 'mcp-bg' });
  const hostMenu = runProbe(exe, { root: FAKE_ROOT, stateFile: liveState, health: '', mode: 'menu' });
  const hostTakeover = runProbe(exe, { root: FAKE_ROOT, stateFile: liveState, health: '', mode: 'takeover' });
  try { dummy.kill(); } catch { }
  ok(p + '-host-alive-detected', !hostVisible.error && hostVisible.hostAlive === true && hostVisible.active === true, JSON.stringify(hostVisible));
  ok(p + '-host-alive-launch-blocked', [hostVisible, hostHidden, hostMcp, hostBg, hostMenu].every((x) => !x.error && x.allow === false), JSON.stringify({ v: hostVisible, h: hostHidden, m: hostMcp, b: hostBg, menu: hostMenu }));
  ok(p + '-host-alive-takeover-allowed', !hostTakeover.error && hostTakeover.allow === true, JSON.stringify(hostTakeover));

  const holder = spawn(exe, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', HOLD, '-Root', FAKE_ROOT], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  let holderOut = '';
  let holderErr = '';
  holder.stdout.on('data', (d) => { holderOut += String(d); });
  holder.stderr.on('data', (d) => { holderErr += String(d); });
  for (let i = 0; i < 60 && !holderOut.includes('HELD=True'); i++) await new Promise((r) => setTimeout(r, 100));
  try { spawnSync('taskkill.exe', ['/PID', String(holder.pid), '/F', '/T'], { stdio: 'ignore' }); } catch { }
  await new Promise((r) => setTimeout(r, 900));
  const waited = runPs(exe, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', WAIT, '-Root', FAKE_ROOT]);
  ok(p + '-abandoned-mutex-acquired', !!waited && waited.status === 0 && (waited.out.includes('ABANDONED') || waited.out.includes('GOT:True')), JSON.stringify({ waited, holderOut, holderErr }));
}

console.log(JSON.stringify({ pass, fail }));
try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ }
process.exitCode = fail ? 1 : 0;
