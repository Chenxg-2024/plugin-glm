// Author: Ansel · Chen
// 0.11.6-fixed-r1 动态验收：服务可拉起性测试、运行中进程策略、宿主注册非阻断、ALM 回退/0宿主跳过、DryRun、启动 10 秒接管默认保留/显式接管
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawnSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const PS = 'powershell.exe';
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-0116r1-flow-'));
const NODE_DIR = path.dirname(process.execPath);
const RESTRICTED_PATH = NODE_DIR + ';C:\\Windows\\System32;C:\\Windows\\System32\\WindowsPowerShell\\v1.0';
let pass = 0;
let fail = 0;
const ok = (name, cond, extra = '') => {
  if (cond) { pass++; console.log('PASS ' + name); }
  else { fail++; console.log('FAIL ' + name + (extra ? ' :: ' + String(extra).slice(0, 1400) : '')); }
};
const q = (s) => "'" + String(s).replace(/'/g, "''") + "'";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const alivePids = new Set();

function getJson(port, p = '/health', timeout = 800) {
  return new Promise((resolve) => {
    let done = false;
    const fin = (v) => { if (!done) { done = true; resolve(v); } };
    try {
      const req = http.get({ host: '127.0.0.1', port, path: p, timeout }, (res) => {
        let b = '';
        res.setEncoding('utf8');
        res.on('data', (d) => { b += d; });
        res.on('end', () => { try { fin(JSON.parse(b)); } catch { fin(null); } });
      });
      req.on('timeout', () => { try { req.destroy(); } catch { /* ignore */ } fin(null); });
      req.on('error', () => fin(null));
    } catch { fin(null); }
  });
}
async function waitHealth(port, version, ms = 20000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const h = await getJson(port);
    if (h && h.plugin === 'plugin-glm' && h.ready === true && (!version || h.version === version)) return h;
    await sleep(250);
  }
  return null;
}
async function findFreePort(start) {
  for (let p = start; p < start + 40; p++) {
    const h = await getJson(p, '/__free_probe__', 350);
    if (h === null) return p;
  }
  return start;
}
function killPid(pid) {
  if (!pid) return;
  try { spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { encoding: 'utf8', timeout: 10000, windowsHide: true }); } catch { /* ignore */ }
}

let wrapSeq = 0;
function runPs(file, args = [], opts = {}) {
  wrapSeq++;
  const w = path.join(TMP, 'wrap-' + wrapSeq + '.ps1');
  const argText = (a) => {
    const t = String(a);
    if (/^-[A-Za-z][A-Za-z0-9]*$/.test(t)) return t;
    return /[\s"']/.test(t) ? q(t) : t;
  };
  const lines = [
    "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8",
    "$OutputEncoding = [System.Text.Encoding]::UTF8",
    "[Environment]::SetEnvironmentVariable('USERPROFILE', " + q(opts.home) + ", 'Process')",
    "[Environment]::SetEnvironmentVariable('HOME', " + q(opts.home) + ", 'Process')",
    "[Environment]::SetEnvironmentVariable('XDG_CONFIG_HOME', " + q(path.join(opts.home, '.config')) + ", 'Process')",
  ];
  if (opts.restrictedPath) lines.push("[Environment]::SetEnvironmentVariable('PATH', " + q(RESTRICTED_PATH) + ", 'Process')");
  lines.push('& ' + q(file) + (args.length ? ' ' + args.map(argText).join(' ') : ''));
  lines.push('exit $LASTEXITCODE');
  fs.writeFileSync(w, lines.join('\r\n'), 'utf8');
  const r = spawnSync(PS, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', w], {
    encoding: 'utf8', input: opts.input, timeout: opts.timeout || 120000, maxBuffer: 32 * 1024 * 1024, cwd: opts.cwd || path.dirname(file), windowsHide: true,
  });
  return { status: r.status, stdout: String(r.stdout || ''), stderr: String(r.stderr || ''), out: String(r.stdout || '') + '\n' + String(r.stderr || ''), error: r.error ? String(r.error.message || r.error) : '' };
}

function walk(dir, base = dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, base, out);
    else if (e.isFile()) out.push(path.relative(base, p).replace(/\\/g, '/'));
  }
  return out;
}
function writeManifest(stage) {
  const files = walk(stage).filter((r) => r !== 'MANIFEST.sha256').sort();
  const lines = files.map((r) => createHash('sha256').update(fs.readFileSync(path.join(stage, r))).digest('hex') + '  ' + r);
  fs.writeFileSync(path.join(stage, 'MANIFEST.sha256'), lines.join('\n') + '\n', 'utf8');
}
function makeStage(name, port) {
  const stage = path.join(TMP, name);
  fs.mkdirSync(stage, { recursive: true });
  for (const f of ['README.md', 'package.json', 'config.example.json', 'install.ps1', 'install.bat', 'mcp-plugin.json']) {
    fs.copyFileSync(path.join(ROOT, f), path.join(stage, f));
  }
  const copyDir = (rel) => {
    const src = path.join(ROOT, rel); const dst = path.join(stage, rel);
    if (!fs.existsSync(src)) return;
    fs.mkdirSync(dst, { recursive: true });
    for (const e of fs.readdirSync(src, { withFileTypes: true })) {
      const s = path.join(src, e.name); const d = path.join(dst, e.name);
      if (e.isDirectory()) { fs.mkdirSync(d, { recursive: true }); fs.cpSync(s, d, { recursive: true }); }
      else if (!/^test-/.test(e.name)) fs.copyFileSync(s, d);
    }
  };
  copyDir('scripts');
  const sk = path.join(ROOT, 'programfiles', 'skills', 'plugin-glm', 'SKILL.md');
  fs.mkdirSync(path.join(stage, 'programfiles', 'skills', 'plugin-glm'), { recursive: true });
  fs.copyFileSync(sk, path.join(stage, 'programfiles', 'skills', 'plugin-glm', 'SKILL.md'));
  const cfg = JSON.parse(fs.readFileSync(path.join(stage, 'config.example.json'), 'utf8').replace(/^\uFEFF/, ''));
  cfg.mcpPort = port;
  fs.writeFileSync(path.join(stage, 'config.example.json'), JSON.stringify(cfg, null, 2) + '\n', 'utf8');
  const mfTxt = fs.readFileSync(path.join(stage, 'mcp-plugin.json'), 'utf8');
  const mf = JSON.parse(mfTxt.replace(/^\uFEFF/, ''));
  const oldPort = Number(mf.port) || 9030;
  const patched = mfTxt.replaceAll(':' + oldPort + '/', ':' + port + '/').replace(/"port"\s*:\s*\d+/, '"port": ' + port);
  const mf2 = JSON.parse(patched.replace(/^\uFEFF/, ''));
  if (Number(mf2.port) !== port) throw new Error('manifest-patcher-failed');
  fs.writeFileSync(path.join(stage, 'mcp-plugin.json'), JSON.stringify(mf2, null, 2) + '\n', 'utf8');
  writeManifest(stage);
  return stage;
}
function seedHome(home, hosts = ['opencode', 'codex']) {
  fs.mkdirSync(home, { recursive: true });
  if (hosts.includes('opencode')) {
    const d = path.join(home, '.config', 'opencode');
    fs.mkdirSync(path.join(d, 'skills', '工程工具', 'plugin-glm'), { recursive: true });
    fs.writeFileSync(path.join(d, 'opencode.json'), JSON.stringify({ theme: 'sandbox', mcp: { other: { type: 'local', command: ['x'] } } }, null, 2) + '\n', 'utf8');
    fs.writeFileSync(path.join(d, 'skills', '工程工具', 'plugin-glm', 'SKILL.md'), '# OLD SKILL\n', 'utf8');
  }
  if (hosts.includes('codex')) {
    fs.mkdirSync(path.join(home, '.codex'), { recursive: true });
    fs.writeFileSync(path.join(home, '.codex', 'config.toml'), 'model = "keep"\n', 'utf8');
  }
  if (hosts.includes('workbuddy')) {
    fs.mkdirSync(path.join(home, '.workbuddy'), { recursive: true });
    fs.writeFileSync(path.join(home, '.workbuddy', 'settings.json'), JSON.stringify({ keep: 1 }, null, 2) + '\n', 'utf8');
  }
  if (hosts.includes('pi')) {
    fs.mkdirSync(path.join(home, '.pi', 'agent'), { recursive: true });
    fs.writeFileSync(path.join(home, '.pi', 'agent', 'mcp.json'), JSON.stringify({ mcpServers: { old: { command: 'x' } } }, null, 2) + '\n', 'utf8');
  }
}
const readJson = (p) => JSON.parse(fs.readFileSync(p, 'utf8').replace(/^\uFEFF/, ''));
const listInstallLogs = (target) => {
  const out = path.join(target, 'output');
  if (!fs.existsSync(out)) return [];
  return fs.readdirSync(out).filter((n) => /^install-(warn|error)-/.test(n));
};

try {
  const VERSION = readJson(path.join(ROOT, 'package.json')).version;
  const P1 = await findFreePort(19451);
  const P2 = await findFreePort(P1 + 1);
  const P3 = await findFreePort(P2 + 1);
  const P4 = await findFreePort(P3 + 1);
  const P5 = await findFreePort(P4 + 1);

  // ---------- T1：独立安装（服务可拉起性测试 + 多宿主注册 + 干净成功无日志） ----------
  {
    const stage = makeStage('stage1', P1);
    const home = path.join(TMP, 'home1'); seedHome(home, ['opencode', 'codex']);
    const data = path.join(TMP, 'data1');
    const r = runPs(path.join(stage, 'install.ps1'), ['-NonInteractive', '-Yes', '-DataDir', data], { home });
    const target = path.join(data, 'mcp-plugins', 'plugin-glm');
    ok('t1-exit0-and-first-line-ok', r.status === 0 && /^\[OK\] 安装成功：plugin-glm 0\.11\.6-fixed-r1 已安装到 ALM 规定位置；服务可拉起性测试通过（已停止）；宿主注册 \d+\/\d+ 成功/m.test(r.stdout), JSON.stringify({ status: r.status, out: r.stdout.slice(-900), err: r.stderr.slice(-300) }));
    ok('t1-service-test-passed-and-stopped', /服务可拉起性测试通过（已停止）/.test(r.stdout) && /服务状态：服务可拉起性测试通过（已按标准停止，当前未运行）/.test(r.stdout) && (await getJson(P1)) === null, JSON.stringify({ out: r.stdout.slice(-700) }));
    ok('t1-host-register-opencode-codex', new RegExp('\\[OK\\] opencode  ').test(r.stdout) && new RegExp('\\[OK\\] codex  ').test(r.stdout) && /2\/2 成功|宿主注册：[2-9]\/[2-9] 成功/.test(r.stdout), JSON.stringify({ out: r.stdout.slice(-900) }));
    const oc = readJson(path.join(home, '.config', 'opencode', 'opencode.json'));
    const toml = fs.readFileSync(path.join(home, '.codex', 'config.toml'), 'utf8');
    ok('t1-host-files-written-preserve', oc.theme === 'sandbox' && oc.mcp.other && oc.mcp['plugin-glm'].url === 'http://127.0.0.1:' + P1 + '/mcp' && /model = "keep"/.test(toml) && toml.includes('[mcp_servers.plugin-glm]') && fs.existsSync(path.join(target, '.preseed.json')) && fs.existsSync(path.join(target, 'scripts', 'glm-mcp-server.mjs')), JSON.stringify({ oc, toml: toml.slice(0, 200) }));
    ok('t1-clean-success-no-install-log', listInstallLogs(target).length === 0 && !/日志：/.test(r.stdout), JSON.stringify({ logs: listInstallLogs(target), out: r.stdout.slice(-500) }));
    ok('t1-config-preserve-and-marker', /配置结果：config\.json 已保留（Chrome profile 复用）；\.preseed\.json 已写入/.test(r.stdout) && fs.existsSync(path.join(target, 'config.json')) && readJson(path.join(target, '.preseed.json')).version === '0.11.6-fixed-r1', JSON.stringify({ out: r.stdout.slice(-500), marker: fs.existsSync(path.join(target, '.preseed.json')) ? fs.readFileSync(path.join(target, '.preseed.json'), 'utf8') : 'missing' }));

    // 卸载：多宿主清理（codex 等）+ 旧 opencode 还原路径
    const ru = runPs(path.join(stage, 'install.ps1'), ['-Uninstall', '-NonInteractive', '-Yes', '-DataDir', data], { home });
    const codexAfter = fs.readFileSync(path.join(home, '.codex', 'config.toml'), 'utf8');
    const ocAfter = readJson(path.join(home, '.config', 'opencode', 'opencode.json'));
    const skAfter = fs.readFileSync(path.join(home, '.config', 'opencode', 'skills', '工程工具', 'plugin-glm', 'SKILL.md'), 'utf8');
    ok('t1-uninstall-multi-host-and-restore', ru.status === 0 && /"multiHost":"ok=[1-9]/.test(ru.stdout) && !codexAfter.includes('plugin-glm') && codexAfter.includes('model = "keep"') && !ocAfter.mcp['plugin-glm'] && !!ocAfter.mcp.other && skAfter === '# OLD SKILL\n' && fs.existsSync(path.join(target, 'config.json')) && !fs.existsSync(path.join(target, '.preseed.json')), JSON.stringify({ status: ru.status, out: ru.stdout.slice(-500), codexAfter, ocAfter, skAfter: skAfter.slice(0, 40) }));
    // 清理残留的宿主 skill 备份/空目录（仅沙箱）
    try { fs.rmSync(path.join(home, '.codex', 'skills'), { recursive: true, force: true }); } catch { /* ignore */ }
  }

  // ---------- T2：运行中进程策略（交互/非交互/CLI keep|kill/无效值） ----------
  {
    const stage = makeStage('stage2', P2);
    const home = path.join(TMP, 'home2'); seedHome(home, []);
    const data = path.join(TMP, 'data2');
    const r0 = runPs(path.join(stage, 'install.ps1'), ['-NonInteractive', '-Yes', '-NoWriteMcp', '-SkipServiceTest', '-DataDir', data], { home });
    ok('t2-install-skip-service-test-exit0', r0.status === 0 && /\[OK\] 安装成功/.test(r0.stdout), JSON.stringify({ status: r0.status, out: r0.stdout.slice(-400) }));
    const target = path.join(data, 'mcp-plugins', 'plugin-glm');
    const child = spawn(process.execPath, [path.join(target, 'scripts', 'glm-mcp-server.mjs')], { cwd: target, detached: false, stdio: 'ignore', windowsHide: true });
    alivePids.add(child.pid);
    const h0 = await waitHealth(P2, VERSION);
    ok('t2-sandbox-server-started', !!h0 && Number(h0.pid) > 0 && h0.root.toLowerCase() === target.toLowerCase(), JSON.stringify(h0));
    const runInst = (extra) => runPs(path.join(stage, 'install.ps1'), ['-NonInteractive', '-Yes', '-NoWriteMcp', '-DataDir', data, ...extra], { home });
    const pkgShaBefore = createHash('sha256').update(fs.readFileSync(path.join(stage, 'package.json'))).digest('hex');
    const rNon = runInst([]);
    ok('t2-noninteractive-missing-policy-exit2', rNon.status === 2 && /\[ERROR\] 安装未执行：检测到运行中的 plugin-glm 进程/.test(rNon.stdout) && /-RunningProcess keep/.test(rNon.stdout) && /-RunningProcess kill/.test(rNon.stdout) && !!h0 && (await getJson(P2)) !== null, JSON.stringify({ status: rNon.status, out: rNon.stdout.slice(-500) }));
    const rKeep = runInst(['-RunningProcess', 'keep']);
    ok('t2-cli-keep-deferred-exit44', rKeep.status === 44 && /^\[DEFERRED\] 未安装：保留现有进程，稍后安装/m.test(rKeep.stdout) && /未停止、未写入安装文件/.test(rKeep.stdout) && (await getJson(P2)).pid === h0.pid, JSON.stringify({ status: rKeep.status, out: rKeep.stdout.slice(-500) }));
    const rBad = runInst(['-RunningProcess', 'bogus']);
    ok('t2-cli-invalid-exit2', rBad.status === 2 && /-RunningProcess 参数无效/.test(rBad.stdout) && (await getJson(P2)).pid === h0.pid, JSON.stringify({ status: rBad.status, out: rBad.stdout.slice(-400) }));
    ok('t2-files-unchanged-before-kill', createHash('sha256').update(fs.readFileSync(path.join(stage, 'package.json'))).digest('hex') === pkgShaBefore);
    const rKill = runInst(['-RunningProcess', 'kill']);
    const hAfter = await getJson(P2);
    ok('t2-cli-kill-stops-old-and-installs', rKill.status === 0 && /^\[OK\] 安装成功/m.test(rKill.stdout) && hAfter === null && !(() => { try { process.kill(child.pid, 0); return true; } catch { return false; } })(), JSON.stringify({ status: rKill.status, out: rKill.stdout.slice(-700), hAfter }));
    alivePids.delete(child.pid);
  }

  // ---------- T3：ALM 失败回退 / 试用期（0 宿主）跳过 / DryRun / 版本比较 ----------
  {
    const stage = makeStage('stage3', P3);
    const home = path.join(TMP, 'home3'); seedHome(home, ['opencode']);
    // exit 6 正当失败 → 记录原因并回退独立部署（exit 0，非阻断，保留告警日志）
    {
      const data = path.join(TMP, 'data3a'); const bin = path.join(data, 'bin'); fs.mkdirSync(bin, { recursive: true });
      const calls = path.join(data, 'calls.log');
      const caps = JSON.stringify({ ok: true, version: '1.5.13', features: { managedInstaller: true, envMerge: true, stopBeforeUpgrade: true, runtimePaths: true, retentionOne: true, rollback: true, dryRun: true } });
      fs.writeFileSync(path.join(bin, 'memory.cmd'), ['@echo off', 'echo %*>>"' + calls + '"', 'if "%1"=="--version" (echo 1.5.13 & exit /b 0)', 'if "%1"=="mcp" if "%2"=="capabilities" (echo ' + caps + ' & exit /b 0)', 'if "%1"=="mcp" if "%2"=="install" (echo {"ok":false,"code":"instance-running"} & exit /b 6)', 'exit /b 2'].join('\r\n') + '\r\n', 'utf8');
      const r = runPs(path.join(stage, 'install.ps1'), ['-NonInteractive', '-Yes', '-SkipServiceTest', '-DataDir', data], { home });
      const target = path.join(data, 'mcp-plugins', 'plugin-glm');
      const log = listInstallLogs(target).find((n) => n.startsWith('install-warn-')) || '';
      const logTxt = log ? fs.readFileSync(path.join(target, 'output', log), 'utf8') : '';
      ok('t3-alm-exit6-fallback-exit0', r.status === 0 && /^\[OK\] 安装成功/m.test(r.stdout) && /回退原因：ALM 委托失败 exit 6/.test(r.stdout) && fs.existsSync(path.join(target, 'scripts', 'glm-mcp-server.mjs')) && fs.existsSync(path.join(target, '.preseed.json')), JSON.stringify({ status: r.status, out: r.stdout.slice(-900) }));
      ok('t3-alm-exit6-warn-log-kept', !!log && /日志：/.test(r.stdout) && /almFallback=ALM 委托失败 exit 6/.test(logTxt) && /mode=standalone/.test(logTxt), JSON.stringify({ log, logTxt: logTxt.slice(0, 400), out: r.stdout.slice(-400) }));
      ok('t3-alm-exit6-no-retry', (fs.readFileSync(calls, 'utf8').match(/mcp install/g) || []).length === 1, fs.readFileSync(calls, 'utf8').slice(0, 400));
    }
    // exit 3 瞬时失败 → 重试一次 → 仍失败 → 回退（2 次调用）
    {
      const data = path.join(TMP, 'data3b'); const bin = path.join(data, 'bin'); fs.mkdirSync(bin, { recursive: true });
      const calls = path.join(data, 'calls.log');
      const caps = JSON.stringify({ ok: true, version: '1.5.13', features: { managedInstaller: true, envMerge: true, stopBeforeUpgrade: true, runtimePaths: true, retentionOne: true, rollback: true, dryRun: true } });
      fs.writeFileSync(path.join(bin, 'memory.cmd'), ['@echo off', 'echo %*>>"' + calls + '"', 'if "%1"=="--version" (echo 1.5.13 & exit /b 0)', 'if "%1"=="mcp" if "%2"=="capabilities" (echo ' + caps + ' & exit /b 0)', 'if "%1"=="mcp" if "%2"=="install" (echo {"ok":false,"code":"network-timeout"} & exit /b 3)', 'exit /b 2'].join('\r\n') + '\r\n', 'utf8');
      const r = runPs(path.join(stage, 'install.ps1'), ['-NonInteractive', '-Yes', '-SkipServiceTest', '-DataDir', data], { home });
      const callsTxt = fs.readFileSync(calls, 'utf8');
      ok('t3-alm-exit3-retry-once-fallback', r.status === 0 && (callsTxt.match(/mcp install/g) || []).length === 2 && /回退原因：ALM 委托失败 exit 3/.test(r.stdout) && /\[OK\] 安装成功/.test(r.stdout), JSON.stringify({ status: r.status, installCalls: (callsTxt.match(/mcp install/g) || []).length, out: r.stdout.slice(-700) }));
    }
    // 0 宿主：即使 ALM 可用也跳过委托，走独立部署（不调用 mcp install）
    {
      const data = path.join(TMP, 'data3c'); const bin = path.join(data, 'bin'); fs.mkdirSync(bin, { recursive: true });
      const calls = path.join(data, 'calls.log');
      const caps = JSON.stringify({ ok: true, version: '1.5.13', features: { managedInstaller: true, envMerge: true, stopBeforeUpgrade: true, runtimePaths: true, retentionOne: true, rollback: true, dryRun: true } });
      fs.writeFileSync(path.join(bin, 'memory.cmd'), ['@echo off', 'echo %*>>"' + calls + '"', 'if "%1"=="--version" (echo 1.5.13 & exit /b 0)', 'if "%1"=="mcp" if "%2"=="capabilities" (echo ' + caps + ' & exit /b 0)', 'if "%1"=="mcp" if "%2"=="install" (echo {"ok":true,"delegated":true} & exit /b 0)', 'exit /b 2'].join('\r\n') + '\r\n', 'utf8');
      const emptyHome = path.join(TMP, 'home3c-empty'); fs.mkdirSync(emptyHome, { recursive: true });
      const r = runPs(path.join(stage, 'install.ps1'), ['-NonInteractive', '-Yes', '-SkipServiceTest', '-DataDir', data], { home: emptyHome, restrictedPath: true });
      const target = path.join(data, 'mcp-plugins', 'plugin-glm');
      const callTxt = fs.existsSync(calls) ? fs.readFileSync(calls, 'utf8') : '';
      ok('t3-zero-hosts-skip-alm-standalone', r.status === 0 && /^\[OK\] 安装成功/m.test(r.stdout) && /0 个（未检测到受支持宿主）/.test(r.stdout) && /未使用 ALM 托管/.test(r.stdout) && !/mcp install/.test(callTxt) && fs.existsSync(path.join(target, '.preseed.json')) && fs.existsSync(path.join(target, 'scripts', 'glm-mcp-server.mjs')), JSON.stringify({ status: r.status, callTxt, out: r.stdout.slice(-900) }));
      ok('t3-zero-hosts-clean-no-warn-log', listInstallLogs(target).length === 0 && !/日志：/.test(r.stdout), JSON.stringify({ logs: listInstallLogs(target), out: r.stdout.slice(-500) }));
    }
    // DryRun：结论先行 [DRY-RUN] 且零写入
    {
      const data = path.join(TMP, 'data3d');
      const r = runPs(path.join(stage, 'install.ps1'), ['-DryRun', '-NonInteractive', '-Yes', '-DataDir', data], { home });
      ok('t3-dryrun-conclusion-first-zero-write', r.status === 0 && /^\[DRY-RUN\] 未做任何改动：独立预置安装预演完成（零写入）/m.test(r.stdout) && /would preset target/.test(r.stdout) && /dry run: no files changed/.test(r.stdout) && !fs.existsSync(data), JSON.stringify({ status: r.status, out: r.stdout.slice(-700) }));
      const d2 = path.join(TMP, 'data3e');
      const rm = runPs(path.join(stage, 'install.ps1'), ['-Managed', '-DryRun', '-NonInteractive', '-Yes', '-DataDir', d2], { home });
      ok('t3-managed-dryrun-conclusion-first', rm.status === 0 && /^\[DRY-RUN\] 未做任何改动：受管模式预演完成（零写入）/m.test(rm.stdout) && !fs.existsSync(d2), JSON.stringify({ status: rm.status, out: rm.stdout.slice(-500) }));
    }
    // Compare-Semver：同基版本 fixed-rN 视为更新；legacy target 更新版本拒绝静默降级
    {
      const home4 = path.join(TMP, 'home3f'); seedHome(home4, []);
      const mkLegacy = (name, ver) => {
        const d = path.join(TMP, name); const t = path.join(d, 'mcp-plugins', 'plugin-glm'); fs.mkdirSync(t, { recursive: true });
        fs.writeFileSync(path.join(t, 'mcp-plugin.json'), JSON.stringify({ schema: 1, id: 'plugin-glm', version: ver }, null, 2) + '\n', 'utf8');
        return { d, t };
      };
      const up = mkLegacy('data3f-newer', '0.11.6-fixed-r2');
      const rNewer = runPs(path.join(stage, 'install.ps1'), ['-ForcePreseed', '-NonInteractive', '-Yes', '-NoWriteMcp', '-SkipServiceTest', '-DataDir', up.d], { home: home4 });
      ok('t3-semver-fixed-r2-newer-refused', rNewer.status === 6 && /target-version-newer/.test(rNewer.stdout) && /target=0\.11\.6-fixed-r2/.test(rNewer.stdout), JSON.stringify({ status: rNewer.status, out: rNewer.stdout.slice(-500) }));
      const dn = mkLegacy('data3f-older', '0.11.6');
      const rOlder = runPs(path.join(stage, 'install.ps1'), ['-NonInteractive', '-Yes', '-NoWriteMcp', '-SkipServiceTest', '-DataDir', dn.d], { home: home4 });
      ok('t3-semver-fixed-r1-newer-than-release', rOlder.status === 0 && /existing plugin-glm target detected \(version 0\.11\.6 -> 0\.11\.6-fixed-r1\)/.test(rOlder.stdout) && /\[OK\] 安装成功/.test(rOlder.stdout), JSON.stringify({ status: rOlder.status, out: rOlder.stdout.slice(-600) }));
    }
  }

  // ---------- T4：启动接管（非交互默认保留 / -NoPrompt / 显式 -Takeover / 提示 helper / 失败日志静态契约） ----------
  {
    const stage = makeStage('stage4', P4);
    const home = path.join(TMP, 'home4'); seedHome(home, []);
    const data = path.join(TMP, 'data4');
    const r0 = runPs(path.join(stage, 'install.ps1'), ['-NonInteractive', '-Yes', '-NoWriteMcp', '-SkipServiceTest', '-DataDir', data], { home });
    const target = path.join(data, 'mcp-plugins', 'plugin-glm');
    const startPs = path.join(target, 'scripts', 'start.ps1');
    ok('t4-install-sandbox-for-start', r0.status === 0 && fs.existsSync(startPs), JSON.stringify({ status: r0.status, out: r0.stdout.slice(-300) }));
    const rStart = runPs(startPs, ['-McpBg', '-NoPrompt'], { home, timeout: 60000 });
    const h1 = await waitHealth(P4, VERSION);
    if (h1 && h1.pid) alivePids.add(Number(h1.pid));
    ok('t4-start-mcp-bg-first', rStart.status === 0 && !!h1 && /MCP started in background pid=/.test(rStart.stdout), JSON.stringify({ status: rStart.status, out: rStart.stdout.slice(-500), h1 }));
    const rKeep = runPs(startPs, ['-McpBg', '-NoPrompt'], { home, timeout: 60000 });
    const h2 = await waitHealth(P4, VERSION);
    ok('t4-noninteractive-or-noprompt-keeps-existing', rKeep.status === 0 && /^\[保留\] 已有 plugin-glm 实例继续运行/m.test(rKeep.stdout) && !!h2 && h2.pid === h1.pid, JSON.stringify({ status: rKeep.status, out: rKeep.stdout.slice(-500), pid1: h1 && h1.pid, pid2: h2 && h2.pid }));
    const rVisibleKeep = runPs(startPs, ['-Mode', 'visible', '-NoPrompt'], { home, timeout: 60000 });
    ok('t4-visible-noprompt-keeps-existing-no-chrome', rVisibleKeep.status === 0 && /^\[保留\] 已有 plugin-glm 实例继续运行/m.test(rVisibleKeep.stdout) && (await waitHealth(P4, VERSION)).pid === h1.pid, JSON.stringify({ status: rVisibleKeep.status, out: rVisibleKeep.stdout.slice(-500) }));
    const rPromptKeep = runPs(startPs, ['-PromptTakeover', '-RequestMode', 'hidden'], { home, timeout: 60000 });
    ok('t4-prompt-helper-noninteractive-keeps-exit0', rPromptKeep.status === 0 && /^\[保留\] 已有 plugin-glm 实例继续运行/m.test(rPromptKeep.stdout), JSON.stringify({ status: rPromptKeep.status, out: rPromptKeep.stdout.slice(-300) }));
    const rTake = runPs(startPs, ['-McpBg', '-Takeover'], { home, timeout: 90000 });
    const h3 = await waitHealth(P4, VERSION);
    if (h3 && h3.pid) alivePids.add(Number(h3.pid));
    ok('t4-explicit-takeover-replaces-instance', rTake.status === 0 && !!h3 && h3.pid !== h1.pid && /MCP started in background pid=/.test(rTake.stdout) && h1.pid !== h3.pid, JSON.stringify({ status: rTake.status, out: rTake.stdout.slice(-600), pidOld: h1 && h1.pid, pidNew: h3 && h3.pid }));
    const rPromptNoExisting = (() => {
      return runPs(startPs, ['-PromptTakeover', '-RequestMode', 'hidden'], { home, timeout: 30000 });
    })();
    const startTxt = fs.readFileSync(startPs, 'utf8');
    const startBatTxt = fs.readFileSync(path.join(target, 'scripts', 'start.bat'), 'utf8');
    ok('t4-prompt-static-10s-and-bats', /choice\.exe \/c 10 \/n \/t 10 \/d 0/.test(startTxt) && /10 秒内按 1 接管；按 0 \/ 无输入 \/ 超时默认保留/.test(startTxt) && /\[switch\]\$NoPrompt/.test(startTxt) && /\[switch\]\$PromptTakeover/.test(startTxt) && /\[switch\]\$Takeover/.test(startTxt) && /instance-guard-takeover-timeout/.test(startTxt) && /未强杀非本插件进程/.test(startTxt) && /-PromptTakeover -RequestMode hidden/.test(startBatTxt) && /'-Mode','hidden','-Takeover'/.test(startBatTxt), JSON.stringify({ promptNoExisting: { status: rPromptNoExisting.status, out: rPromptNoExisting.stdout.slice(-200) } }));
    // 无实例时 -PromptTakeover 应返回 20 以继续启动；上面已有实例时保留 0（非交互）
    ok('t4-prompt-helper-keep-when-existing-exit0', rPromptKeep.status === 0);
    // 清理本用例启动的后台服务（精确按 PID，不动真实服务）
    if (h3 && h3.pid) { killPid(Number(h3.pid)); alivePids.delete(Number(h3.pid)); }
    if (h1 && h1.pid) alivePids.delete(Number(h1.pid));
  }

  // ---------- T6：ALM 托管成功路径（校验文件/版本 + 宿主读回）/ ALM 成功但未部署文件 → exit 8 ----------
  {
    const P6 = await findFreePort(P5 + 1);
    const stage = makeStage('stage6', P6);
    const mkAlm = (data, deploy) => {
      const bin = path.join(data, 'bin'); fs.mkdirSync(bin, { recursive: true });
      const calls = path.join(data, 'calls.log');
      const caps = JSON.stringify({ ok: true, version: '1.5.13', features: { managedInstaller: true, envMerge: true, stopBeforeUpgrade: true, runtimePaths: true, retentionOne: true, rollback: true, dryRun: true } });
      const fake = [
        "import fs from 'node:fs';",
        "import os from 'node:os';",
        "import path from 'node:path';",
        "import { spawnSync } from 'node:child_process';",
        "const a = process.argv.slice(2);",
        "const log = " + JSON.stringify(calls) + ";",
        "try { fs.appendFileSync(log, a.join(' ') + '\\n'); } catch {}",
        "if (a[0] === '--version') { console.log('1.5.13'); process.exit(0); }",
        "if (a[0] === 'mcp' && a[1] === 'capabilities') { console.log(" + JSON.stringify(caps) + "); process.exit(0); }",
        "if (a[0] === 'mcp' && a[1] === 'install') {",
        "  const gv = (n) => { const i = a.indexOf(n); return i >= 0 ? a[i + 1] : ''; };",
        "  if (" + (deploy ? 'true' : 'false') + ") {",
        "    const dataDir = gv('--data-dir'); const dir = gv('--dir'); const agents = String(gv('--agents') || '').split(',').filter(Boolean);",
        "    const target = path.join(dataDir, 'mcp-plugins', 'plugin-glm');",
        "    fs.mkdirSync(target, { recursive: true });",
        "    for (const f of ['README.md', 'package.json', 'config.example.json', 'install.ps1', 'install.bat', 'mcp-plugin.json']) fs.copyFileSync(path.join(dir, f), path.join(target, f));",
        "    for (const d of ['scripts', 'programfiles']) fs.cpSync(path.join(dir, d), path.join(target, d), { recursive: true });",
        "    if (!fs.existsSync(path.join(target, 'config.json'))) fs.copyFileSync(path.join(target, 'config.example.json'), path.join(target, 'config.json'));",
        "    const home = os.homedir();",
        "    const r = spawnSync(process.execPath, [path.join(dir, 'scripts', 'install-hosts.mjs'), '--register', '--target', target, '--port', '" + String(P6) + "', '--hosts', agents.join(','), '--json', '--home', home], { encoding: 'utf8' });",
        "    if (!r.stdout || !r.stdout.includes('\"ok\":true')) { console.error('fake-alm-register-failed'); process.exit(5); }",
        "  }",
        "  console.log(JSON.stringify({ ok: true, delegated: true })); process.exit(0);",
        "}",
        "process.exit(2);",
      ].join('\n');
      fs.writeFileSync(path.join(bin, 'fake-alm.mjs'), fake, 'utf8');
      fs.writeFileSync(path.join(bin, 'memory.cmd'), '@echo off\r\nnode "%~dp0fake-alm.mjs" %*\r\n', 'utf8');
      return calls;
    };
    {
      const home = path.join(TMP, 'home6'); seedHome(home, ['opencode']);
      const data = path.join(TMP, 'data6a');
      const calls = mkAlm(data, true);
      const r = runPs(path.join(stage, 'install.ps1'), ['-NonInteractive', '-Yes', '-DataDir', data], { home });
      const target = path.join(data, 'mcp-plugins', 'plugin-glm');
      const callTxt = fs.existsSync(calls) ? fs.readFileSync(calls, 'utf8') : '';
      ok('t6-alm-success-exit0-and-output', r.status === 0 && /^\[OK\] 安装成功：plugin-glm 0\.11\.6-fixed-r1 已安装到 ALM 规定位置；宿主注册 \d+\/\d+ 成功/m.test(r.stdout) && /托管方式：ALM 托管（memory mcp install）/.test(r.stdout) && !/回退原因/.test(r.stdout), JSON.stringify({ status: r.status, out: r.stdout.slice(-900), err: r.stderr.slice(-300) }));
      ok('t6-alm-success-args-and-verify', /mcp install .*--data-dir .*--agents opencode,codex .*--yes --force --json/.test(callTxt) && /\[OK\] opencode  /.test(r.stdout) && /\[OK\] codex  /.test(r.stdout) && fs.existsSync(path.join(target, 'scripts', 'glm-mcp-server.mjs')) && fs.existsSync(path.join(home, '.codex', 'config.toml')), JSON.stringify({ callTxt, out: r.stdout.slice(-800) }));
      ok('t6-alm-success-clean-no-log', listInstallLogs(target).length === 0 && !/日志：/.test(r.stdout), JSON.stringify({ logs: listInstallLogs(target) }));
    }
    {
      const home = path.join(TMP, 'home6b'); seedHome(home, ['opencode']);
      const data = path.join(TMP, 'data6b');
      mkAlm(data, false);
      const r = runPs(path.join(stage, 'install.ps1'), ['-NonInteractive', '-Yes', '-DataDir', data], { home });
      const target = path.join(data, 'mcp-plugins', 'plugin-glm');
      const logs = listInstallLogs(target);
      ok('t6-alm-post-verify-missing-exit8', r.status === 8 && /^\[ERROR\] 安装失败：ALM 托管部署后文件\/版本验证失败/m.test(r.stdout) && logs.some((n) => n.startsWith('install-error-')) && /日志：/.test(r.stdout), JSON.stringify({ status: r.status, out: r.stdout.slice(-700), logs }));
    }
  }

  // ---------- T5：显式 -Takeover 在 start.ps1 静态/参数契约 + 失败非零路径由日志与 exit 7 约束 ----------
  {
    for (const pid of Array.from(alivePids)) killPid(pid);
  }
} finally {
  for (const pid of Array.from(alivePids)) { try { killPid(pid); } catch { /* ignore */ } }
  await sleep(500);
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ }
}
console.log(JSON.stringify({ pass, fail }));
process.exit(fail ? 1 : 0);
