// 0.11.5 T-07：A16 测试隔离与沙箱联调（HOME/XDG 重定向、ALM dataDir 重定向、替身命令注入、F6 文本插入六类夹具、真实宿主/registry 清洁断言）
// 全程使用沙箱 HOME 与沙箱 dataDir；不接触真实宿主 opencode.json/SKILL.md、不写真实 ALM registry。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const PS = 'powershell.exe';
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-0115-adopt-'));
let pass = 0;
let fail = 0;
const ok = (name, cond, extra = '') => { if (cond) { pass++; console.log('PASS ' + name); } else { fail++; console.log('FAIL ' + name + (extra ? ' :: ' + String(extra).slice(0, 1400) : '')); } };
const q = (s) => "'" + String(s).replace(/'/g, "''") + "'";
const sha = (p) => createHash('sha256').update(fs.readFileSync(p)).digest('hex');
const snapFile = (p) => (fs.existsSync(p) ? (fs.statSync(p).size + ':' + sha(p)) : 'missing');

// 真实宿主快照（测试结束断言未被触碰）
const realHome = os.homedir();
const realOc = path.join(realHome, '.config', 'opencode', 'opencode.json');
const realSk = path.join(realHome, '.config', 'opencode', 'skills', '工程工具', 'plugin-glm', 'SKILL.md');
const realBefore = { oc: snapFile(realOc), sk: snapFile(realSk) };

const HOME_SANDBOX = path.join(TMP, 'home');
fs.mkdirSync(HOME_SANDBOX, { recursive: true });

let seq = 0;
const runInstall = (opts = {}) => {
  seq++;
  const w = path.join(TMP, 'w' + seq + '.ps1');
  const home = opts.home || HOME_SANDBOX;
  const lines = [
    "[Environment]::SetEnvironmentVariable('USERPROFILE', " + q(home) + ", 'Process')",
    "[Environment]::SetEnvironmentVariable('HOME', " + q(home) + ", 'Process')",
    "[Environment]::SetEnvironmentVariable('XDG_CONFIG_HOME', " + q(path.join(home, '.config')) + ", 'Process')",
  ];
  if (opts.pathValue) lines.push("[Environment]::SetEnvironmentVariable('PATH', " + q(opts.pathValue) + ", 'Process')");
  if (opts.dataDirEnv) lines.push("[Environment]::SetEnvironmentVariable('AGENT_MEMORY_DATA_DIR', " + q(opts.dataDirEnv) + ", 'Process')");
  if (opts.memDirEnv) lines.push("[Environment]::SetEnvironmentVariable('AGENT_MEMORY_DIR', " + q(opts.memDirEnv) + ", 'Process')");
  lines.push('& ' + q(path.join(ROOT, 'install.ps1')) + ' ' + (opts.args || []).map((a) => (/^-[A-Za-z][A-Za-z0-9]*$/.test(String(a)) ? String(a) : ((/[\s"']/.test(String(a))) ? q(a) : String(a)))).join(' '));
  lines.push('exit $LASTEXITCODE');
  fs.writeFileSync(w, lines.join('\r\n'), 'utf8');
  return spawnSync(PS, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', w], { encoding: 'utf8', timeout: 120000, maxBuffer: 16 * 1024 * 1024 });
};

const capsJson = JSON.stringify({ ok: true, version: '1.5.13', features: { managedInstaller: true, envMerge: true, stopBeforeUpgrade: true, runtimePaths: true, retentionOne: true, rollback: true, dryRun: true } });
const writeFakeAlmCmd = (dataRoot, logFile) => {
  fs.mkdirSync(path.join(dataRoot, 'bin'), { recursive: true });
  const lines = [
    '@echo off',
    'echo %*>>"' + logFile + '"',
    'if "%1"=="--version" (echo 1.5.13 & exit /b 0)',
    'if "%1"=="mcp" if "%2"=="capabilities" (echo ' + capsJson + ' & exit /b 0)',
    'if "%1"=="mcp" if "%2"=="install" (echo {"ok":true,"delegated":true} & exit /b 0)',
    'exit /b 2',
  ];
  fs.writeFileSync(path.join(dataRoot, 'bin', 'memory.cmd'), lines.join('\r\n') + '\r\n', 'utf8');
};

try {
  // 1) AGENT_MEMORY_DATA_DIR 重定向：不传 -DataDir，仅 env 指向沙箱 → Find-Alm 从沙箱读替身 memory.cmd（委托 dry-run，零写入）
  {
    const d = path.join(TMP, 'data-env');
    const log = path.join(d, 'calls.log');
    writeFakeAlmCmd(d, log);
    const r = runInstall({ dataDirEnv: d, args: ['-DryRun', '-NonInteractive', '-Yes'] });
    const calls = fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '';
    ok('a16-env-datadir-redirect-finds-stub-and-delegates', r.status === 0 && /delegated/.test(r.stdout || '') && /--version/.test(calls) && /mcp capabilities/.test(calls) && /mcp install .*--dry-run/.test(calls), JSON.stringify({ status: r.status, calls: calls.slice(0, 500), out: (r.stdout || '').slice(-500) }));
    ok('a16-dryrun-zero-write', !fs.existsSync(path.join(d, 'mcp-plugins')), 'mcp-plugins should not exist in dry-run');
    ok('a20-install-dryrun-host-zero-write', !fs.existsSync(path.join(HOME_SANDBOX, '.config', 'opencode', 'opencode.json')) && !fs.existsSync(path.join(HOME_SANDBOX, '.config', 'opencode', 'skills')), 'host files must not be written by -DryRun');
  }
  // 2) AGENT_MEMORY_DIR 重定向（无 AGENT_MEMORY_DATA_DIR 时）→ 同样找到替身并委托
  {
    const d = path.join(TMP, 'data-memdir');
    const log = path.join(d, 'calls.log');
    writeFakeAlmCmd(d, log);
    const r = runInstall({ memDirEnv: d, args: ['-DryRun', '-NonInteractive', '-Yes'] });
    const calls = fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '';
    ok('a16-env-memdir-redirect-delegates', r.status === 0 && /delegated/.test(r.stdout || '') && /mcp install .*--dry-run/.test(calls), JSON.stringify({ status: r.status, calls: calls.slice(0, 400), out: (r.stdout || '').slice(-400) }));
  }
  // 3) runtime.json 路径（memCli 分支，node 执行 cli.mjs）：--version/capabilities/install 全部经替身
  {
    const d = path.join(TMP, 'data-rt');
    const alm = path.join(TMP, 'fake-alm');
    fs.mkdirSync(path.join(alm, 'engine'), { recursive: true });
    const cli = [
      "const a = process.argv.slice(2);",
      "if (a[0] === '--version') { console.log('1.5.13'); process.exit(0); }",
      "if (a[0] === 'mcp' && a[1] === 'capabilities') { console.log(" + JSON.stringify(capsJson) + "); process.exit(0); }",
      "if (a[0] === 'mcp' && a[1] === 'install') { console.log(JSON.stringify({ ok: true, delegated: true, dryRun: a.includes('--dry-run') })); process.exit(0); }",
      "process.exit(2);",
    ].join('\n');
    fs.writeFileSync(path.join(alm, 'engine', 'cli.mjs'), cli, 'utf8');
    fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(d, 'runtime.json'), JSON.stringify({ path: alm, version: '1.5.13' }), 'utf8');
    const r = runInstall({ args: ['-DryRun', '-NonInteractive', '-Yes', '-DataDir', d] });
    ok('a16-runtime-json-stub-cli-delegates', r.status === 0 && /delegated/.test(r.stdout || '') && /dryRun/.test(r.stdout || ''), JSON.stringify({ status: r.status, out: (r.stdout || '').slice(-500), err: (r.stderr || '').slice(-300) }));
  }
  // 4) F6 文本级插入六类夹具（Node 不可用 + ALM 可用 + -ForcePreseed → PowerShell 兜底；沙箱 HOME）
  {
    const fbHome = path.join(TMP, 'fb-home');
    const fbData = path.join(TMP, 'fb-data');
    const minimalPath = 'C:\\Windows\\System32;C:\\Windows\\System32\\WindowsPowerShell\\v1.0';
    writeFakeAlmCmd(fbData, path.join(fbData, 'calls.log'));
    const ocDir = path.join(fbHome, '.config', 'opencode');
    fs.mkdirSync(ocDir, { recursive: true });
    const ocPath = path.join(ocDir, 'opencode.json');
    const runFallback = () => runInstall({ home: fbHome, pathValue: minimalPath, args: ['-ForcePreseed', '-NonInteractive', '-Yes', '-SkipServiceTest', '-DataDir', fbData] });
    const fixtures = [
      { name: 'empty-root', content: '{}\n', check: (j, raw) => j.mcp && j.mcp['plugin-glm'] && j.mcp['plugin-glm'].type === 'remote' && (raw.match(/"plugin-glm"\s*:/g) || []).length === 1 },
      { name: 'nonempty-root', content: '{"theme":"dark"}\n', check: (j, raw) => j.theme === 'dark' && j.mcp && j.mcp['plugin-glm'] && j.mcp['plugin-glm'].type === 'remote' && (raw.match(/"plugin-glm"\s*:/g) || []).length === 1 },
      { name: 'mcp-empty-object', content: '{"mcp":{}}\n', check: (j, raw) => j.mcp && j.mcp['plugin-glm'] && j.mcp['plugin-glm'].enabled === true && (raw.match(/"plugin-glm"\s*:/g) || []).length === 1 },
      { name: 'mcp-has-other', content: '{"mcp":{"other":{"type":"local"}}}\n', check: (j, raw) => j.mcp.other && j.mcp.other.type === 'local' && j.mcp['plugin-glm'] && (raw.match(/"plugin-glm"\s*:/g) || []).length === 1 },
      { name: 'entry-exists', content: '{"mcp":{"plugin-glm":{"type":"local","command":["x"]},"other":{"type":"local"}}}\n', check: (j, raw) => j.mcp['plugin-glm'].type === 'remote' && j.mcp.other && j.mcp.other.type === 'local' && (raw.match(/"plugin-glm"\s*:/g) || []).length === 1 && !String(j.mcp['plugin-glm'].command || '').includes('x') },
      { name: 'string-braces-bom', content: '\uFEFF' + JSON.stringify({ s: 'a}b', t: '}{"q"', mcp: { x: '}{' } }) + '\r\n', bom: true, crlf: true, check: (j, raw) => j.s === 'a}b' && j.t === '}{"q"' && j.mcp.x === '}{' && j.mcp['plugin-glm'] && j.mcp['plugin-glm'].type === 'remote' && (raw.match(/"plugin-glm"\s*:/g) || []).length === 1 },
    ];
    for (const fx of fixtures) {
      fs.writeFileSync(ocPath, fx.content, 'utf8');
      const r = runFallback();
      let j = null;
      let raw = '';
      try { raw = fs.readFileSync(ocPath, 'utf8'); j = JSON.parse(raw.replace(/^\uFEFF/, '')); } catch { j = null; }
      const bomOk = fx.bom ? raw.charCodeAt(0) === 0xFEFF : true;
      const crlfOk = fx.crlf ? (raw.includes('\r\n') && !/[^\r]\n/.test(raw.replace(/^\uFEFF/, ''))) : true;
      ok('a16-f6-fixture-' + fx.name, r.status === 0 && !!j && fx.check(j, raw) && bomOk && crlfOk, JSON.stringify({ status: r.status, raw: raw.slice(0, 400), out: (r.stdout || '').slice(-400) }));
    }
  }
  // 5) 真实宿主与 registry 清洁断言
  const realAfter = { oc: snapFile(realOc), sk: snapFile(realSk) };
  ok('a16-real-host-untouched', realAfter.oc === realBefore.oc && realAfter.sk === realBefore.sk, JSON.stringify({ realBefore, realAfter }));
  const unexpected = [];
  for (const n of ['registry.json', 'plugins.json']) {
    for (const d of ['data-env', 'data-memdir', 'data-rt']) { const fp = path.join(TMP, d, n); if (fs.existsSync(fp)) unexpected.push(fp); }
  }
  ok('a16-registry-clean-no-writes', unexpected.length === 0, JSON.stringify(unexpected));
} finally {
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ }
}
console.log(JSON.stringify({ pass, fail }));
process.exit(fail ? 1 : 0);
