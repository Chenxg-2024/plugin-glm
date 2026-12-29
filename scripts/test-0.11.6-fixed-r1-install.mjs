// Author: Ansel · Chen
// 0.11.6-fixed-r2：host registry 注册/校验/卸载沙盘 + 安装器/启动接管静态契约 + 版本同步
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-0116r1-'));
let pass = 0, fail = 0;
const ok = (n, c, x = '') => { if (c) { pass++; console.log('PASS ' + n); } else { fail++; console.log('FAIL ' + n + ' :: ' + String(x).slice(0, 600)); } };
const readJson = (p) => JSON.parse(fs.readFileSync(p, 'utf8').replace(/^\uFEFF/, ''));
try {
  const pkg = readJson(path.join(ROOT, 'package.json'));
  const mf = readJson(path.join(ROOT, 'mcp-plugin.json'));
  ok('fixed-r1-version-sync', pkg.version === '0.11.6-fixed-r2' && mf.version === '0.11.6-fixed-r2', JSON.stringify({ pkg: pkg.version, mf: mf.version }));

  const home = path.join(TMP, 'home');
  const w = (rel, txt) => { const p = path.join(home, rel); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, txt, 'utf8'); };
  w('.config/opencode/opencode.json', JSON.stringify({ theme: 'x', mcp: { other: { type: 'remote', url: 'http://x' } } }, null, 2));
  w('.codex/config.toml', 'model = "keep"\n');
  w('.workbuddy/settings.json', JSON.stringify({ keep: 1 }, null, 2));
  w('.pi/agent/mcp.json', JSON.stringify({ mcpServers: { old: { command: 'x' } } }, null, 2));
  fs.mkdirSync(path.join(home, '.hermes'), { recursive: true });
  const fakeHermes = path.join(TMP, 'hermes.cmd');
  const callsTxt = path.join(TMP, 'hermes-calls.txt');
  fs.writeFileSync(fakeHermes, '@echo off\r\necho %*>>"' + callsTxt + '"\r\nexit /b 0\r\n', 'utf8');

  const run = (args) => spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'install-hosts.mjs'), ...args], { encoding: 'utf8', timeout: 30000 });
  const det = JSON.parse(run(['--detect', '--home', home, '--json']).stdout || '{}');
  const dmap = Object.fromEntries((det.hosts || []).map((h) => [h.id, h.present]));
  ok('detect-5-hosts-sandbox', det.ok === true && dmap.opencode === true && dmap.codex === true && dmap.workbuddy === true && dmap.pi === true && dmap.hermes === true && dmap.loomy === false, JSON.stringify(dmap));

  const reg = JSON.parse(run(['--register', '--home', home, '--target', ROOT, '--port', '9030', '--stamp', 'testr1', '--hermes-bin', fakeHermes, '--json']).stdout || '{}');
  ok('register-all-detected-ok', reg.ok === true && reg.summary.ok === 5 && reg.summary.failed === 0, JSON.stringify(reg.summary));
  const oc = readJson(path.join(home, '.config/opencode/opencode.json'));
  ok('opencode-entry-remote-and-preserve', oc.theme === 'x' && oc.mcp.other && oc.mcp['plugin-glm'].type === 'remote' && oc.mcp['plugin-glm'].url === 'http://127.0.0.1:9030/mcp' && oc.mcp['plugin-glm'].enabled === true, JSON.stringify(oc));
  const toml = fs.readFileSync(path.join(home, '.codex/config.toml'), 'utf8');
  ok('codex-toml-block-and-preserve', /model = "keep"/.test(toml) && /\[mcp_servers\.plugin-glm\]/.test(toml) && /glm-mcp\.mjs/.test(toml));
  const wb = readJson(path.join(home, '.workbuddy/settings.json'));
  ok('workbuddy-settings-and-plugin-json', wb.keep === 1 && wb.mcpServers['plugin-glm'].command === 'node' && fs.existsSync(path.join(home, '.workbuddy/plugins/mcp/plugin-glm/.codebuddy-plugin/plugin.json')));
  const pi = readJson(path.join(home, '.pi/agent/mcp.json'));
  ok('pi-entry-stdio-and-preserve', pi.mcpServers.old && pi.mcpServers['plugin-glm'].command === 'node' && Array.isArray(pi.mcpServers['plugin-glm'].args));
  ok('hermes-cli-add-called-and-skills', fs.existsSync(callsTxt) && /mcp add plugin-glm/.test(fs.readFileSync(callsTxt, 'utf8')) && fs.existsSync(path.join(home, '.codex/skills/plugin-glm/SKILL.md')) && fs.existsSync(path.join(home, '.config/opencode/skills/工程工具/plugin-glm/SKILL.md')));

  const ver = JSON.parse(run(['--verify', '--home', home, '--target', ROOT, '--port', '9030', '--hosts', 'opencode,codex,workbuddy,pi', '--json']).stdout || '{}');
  ok('verify-registered-hosts', ver.ok === true && ver.results.length === 4 && ver.results.every((r) => r.status === 'OK'), JSON.stringify(ver));

  const un = JSON.parse(run(['--uninstall', '--home', home, '--target', ROOT, '--hosts', 'opencode,codex,workbuddy,pi', '--json']).stdout || '{}');
  const oc2 = readJson(path.join(home, '.config/opencode/opencode.json'));
  const wb2 = readJson(path.join(home, '.workbuddy/settings.json'));
  ok('uninstall-removes-own-key-keeps-others', un.ok === true && !oc2.mcp['plugin-glm'] && oc2.mcp.other && wb2.keep === 1 && !(wb2.mcpServers && wb2.mcpServers['plugin-glm']), JSON.stringify({ un, oc2, wb2 }));

  const inst = fs.readFileSync(path.join(ROOT, 'install.ps1'), 'utf8');
  const st = fs.readFileSync(path.join(ROOT, 'scripts/start.ps1'), 'utf8');
  ok('installer-fixed-r1-contract', /\[string\]\$RunningProcess/.test(inst) && /\[switch\]\$NoPause/.test(inst) && /\[switch\]\$PauseAtEnd/.test(inst) && /\[switch\]\$SkipServiceTest/.test(inst) && /\[DEFERRED\] 未安装：保留现有进程，稍后安装/.test(inst) && /function Test-ServiceCanStart/.test(inst) && /function Finish-InstallResult/.test(inst) && /\[OK\] 安装成功：/.test(inst) && /\[ERROR\] 安装失败：/.test(inst) && /install-hosts\.mjs/.test(inst) && /ALM 委托失败/.test(inst) && /--agents/.test(inst));
  ok('start-takeover-contract', /\[switch\]\$NoPrompt/.test(st) && /function Read-TakeoverPrompt/.test(st) && /choice\.exe \/c 10 \/n \/t 10 \/d 0/.test(st) && /\[保留\] 已有 plugin-glm 实例继续运行/.test(st) && /\[1\] 接管/.test(st));

  // menu-pause：双击 install.bat 菜单子进程带 -PauseAtEnd 时必须停留并显示结论；自动化 -NoPause 保持静默
  const runInstPause = (args) => spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(ROOT, 'install.ps1'), ...args], { encoding: 'utf8', input: '', timeout: 120000 });
  ok('menu-child-args-contract', /'-Managed', '-NonInteractive', '-Yes', '-PauseAtEnd'/.test(inst) && /'-Yes', '-PauseAtEnd'/.test(inst) && /'-SelfCheckOnly', '-PauseAtEnd'/.test(inst) && /'-DryRun', '-NonInteractive', '-Yes', '-PauseAtEnd'/.test(inst));
  ok('wait-pause-contract', /if \(\$NonInteractive -and -not \$PauseAtEnd\) \{ return \}/.test(inst) && /function Exit-Install/.test(inst) && /^trap \{/m.test(inst));
  const rOkPause = runInstPause(['-NonInteractive', '-Yes', '-NoWriteMcp', '-SkipServiceTest', '-PauseAtEnd', '-DataDir', path.join(TMP, 'pause-data')]);
  ok('pause-success-visible', rOkPause.status === 0 && /\[OK\]/.test(rOkPause.stdout) && /Press any key to close/.test(rOkPause.stdout), JSON.stringify({ status: rOkPause.status, tail: String(rOkPause.stdout || '').slice(-400), err: String(rOkPause.stderr || '').slice(-200) }));
  const dataReal = path.join(TMP, 'pause-data-real');
  const rOkPauseReal = runInstPause(['-Yes', '-NoWriteMcp', '-SkipServiceTest', '-PauseAtEnd', '-DataDir', dataReal]);
  ok('pause-menu-option2-real-args', rOkPauseReal.status === 0 && /\[OK\]/.test(rOkPauseReal.stdout) && /Press any key to close/.test(rOkPauseReal.stdout) && !/refusing standalone install/.test(rOkPauseReal.stdout) && !/elevated session detected/.test(rOkPauseReal.stdout) && fs.existsSync(path.join(dataReal, 'mcp-plugins', 'plugin-glm', 'package.json')), JSON.stringify({ status: rOkPauseReal.status, tail: String(rOkPauseReal.stdout || '').slice(-400) }));
  const rNonTtyNoFlag = runInstPause(['-SelfCheckOnly']);
  ok('non-tty-no-pause-without-flag', rNonTtyNoFlag.status === 0 && !/Press any key to close/.test(rNonTtyNoFlag.stdout), JSON.stringify({ status: rNonTtyNoFlag.status, tail: String(rNonTtyNoFlag.stdout || '').slice(-240) }));
  ok('managed-excluded-from-elevated-block', /if \(-not \$IsManagedMode -and \(Is-Elevated\)\)/.test(inst));
  const rParamPause = runInstPause(['-NonInteractive', '-PauseAtEnd', '-BogusOption']);
  ok('pause-paramfail-visible', rParamPause.status === 2 && /\[ERROR\]/.test(rParamPause.stdout) && /Press any key to close/.test(rParamPause.stdout), JSON.stringify({ status: rParamPause.status, tail: String(rParamPause.stdout || '').slice(-300) }));
  const rSelfPause = runInstPause(['-SelfCheckOnly', '-PauseAtEnd']);
  ok('pause-selfcheck-visible', rSelfPause.status === 0 && /Press any key to close/.test(rSelfPause.stdout), JSON.stringify({ status: rSelfPause.status, tail: String(rSelfPause.stdout || '').slice(-240) }));
  const rNoPause = runInstPause(['-SelfCheckOnly', '-NonInteractive', '-NoPause']);
  ok('nopause-automation-silent', rNoPause.status === 0 && !/Press any key to close/.test(rNoPause.stdout), JSON.stringify({ status: rNoPause.status, tail: String(rNoPause.stdout || '').slice(-240) }));
} finally {
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ }
}
console.log(JSON.stringify({ pass, fail }));
process.exit(fail ? 1 : 0);
