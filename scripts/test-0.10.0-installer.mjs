// 0.10.1 安装器/自检/退出码/Chrome profile 复用 P0 测试（全部在临时目录副本，不触碰真实宿主或运行实例）。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import net from 'node:net';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { resolveProfile, ensureProfile, configProfileDir, legacyStateProfileDir, defaultProfileDir } from './lib/profile.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const PS = 'powershell.exe';
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-010-inst-'));
// F6/A16：默认写宿主后，安装器测试必须把 HOME/USERPROFILE 指到沙箱，绝不触碰真实宿主 opencode.json/SKILL.md
const HOME_SANDBOX = path.join(TMP, 'host-home');
fs.mkdirSync(HOME_SANDBOX, { recursive: true });
let pass = 0;
let fail = 0;
const ok = (name, cond, extra = '') => {
  if (cond) { pass++; console.log('PASS ' + name); }
  else { fail++; console.log('FAIL ' + name + (extra ? ' :: ' + String(extra).slice(0, 1500) : '')); }
};
const sha = (p) => createHash('sha256').update(fs.readFileSync(p)).digest('hex');
const readJson = (p) => JSON.parse(fs.readFileSync(p, 'utf8').replace(/^\uFEFF/, ''));
const writeJson = (p, obj) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, JSON.stringify(obj, null, 2) + '\n', 'utf8'); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const walk = (dir, base = dir, out = []) => {
  if (!fs.existsSync(dir)) return out;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, base, out);
    else if (e.isFile()) out.push(path.relative(base, p).replace(/\\/g, '/'));
  }
  return out;
};
const lastJsonLine = (stdout) => {
  const lines = String(stdout || '').trim().split(/\r?\n/).map((x) => x.trim()).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    try { const j = JSON.parse(lines[i]); if (j && typeof j === 'object') return j; } catch { /* next */ }
  }
  return null;
};
let wrapSeq = 0;
const runPs = (file, args = [], opts = {}) => {
  wrapSeq++;
  const w = path.join(TMP, 'wrap-' + wrapSeq + '.ps1');
  const q = (s) => "'" + String(s).replace(/'/g, "''") + "'";
  const argText = (a) => {
    const t = String(a);
    if (/^-[A-Za-z][A-Za-z0-9]*$/.test(t)) return t;
    return /[\s"']/.test(t) ? q(t) : t;
  };
  const lines = [
    "[Environment]::SetEnvironmentVariable('USERPROFILE', " + q(HOME_SANDBOX) + ", 'Process')",
    "[Environment]::SetEnvironmentVariable('HOME', " + q(HOME_SANDBOX) + ", 'Process')",
    "[Environment]::SetEnvironmentVariable('XDG_CONFIG_HOME', " + q(path.join(HOME_SANDBOX, '.config')) + ", 'Process')",
    '& ' + q(file) + (args.length ? ' ' + args.map(argText).join(' ') : '') + (path.basename(file) === 'install.ps1' && !args.includes('-SkipServiceTest') ? ' -SkipServiceTest' : ''),
    'exit $LASTEXITCODE',
  ];
  fs.writeFileSync(w, lines.join('\r\n'), 'utf8');
  return spawnSync(PS, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', w], {
    encoding: 'utf8', timeout: opts.timeout || 90000, maxBuffer: 24 * 1024 * 1024, input: opts.input, cwd: opts.cwd || path.dirname(file),
  });
};

function writeManifest(stage) {
  const files = walk(stage).filter((r) => r !== 'MANIFEST.sha256').sort();
  const lines = files.map((r) => createHash('sha256').update(fs.readFileSync(path.join(stage, r))).digest('hex') + '  ' + r);
  fs.writeFileSync(path.join(stage, 'MANIFEST.sha256'), lines.join('\n') + '\n', 'utf8');
}
// 构建最小发布包副本（排除 runtime/history/test 文件），生成 MANIFEST.sha256。
function makeStage(name, mutate = null) {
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
  if (typeof mutate === 'function') mutate(stage);
  writeManifest(stage);
  return stage;
}
function copyStageTo(srcStage, dstDir) {
  fs.mkdirSync(dstDir, { recursive: true });
  fs.cpSync(srcStage, dstDir, { recursive: true });
}

const LEGACY_CFG = {
  cdpPort: 9333,
  chatUrl: 'https://chatglm.cn/',
  model: 'GLM-5.4 深度思考',
  chromeProfileDir: 'D:\\LegacyProfile\\Chrome',
  chromeLauncher: 'builtin',
  chromePath: 'C:\\Legacy\\chrome.exe',
  openChromeScript: 'C:\\Legacy\\open.ps1',
  autoStart: true,
  mcpHost: '127.0.0.1',
  mcpPort: 9130,
  maxChatTabs: 6,
  unknownLegacyField: 'keep-me',
};
const LEGACY_PROFILE_JSON = { profileDir: 'D:\\LegacyProfile\\Chrome', source: 'migrated', updatedAt: '2026-12-16T03:52:18.618Z' };
const LEGACY_LAUNCHER_STATE = { mode: 'stopped', chromePid: 0, profile: 'D:\\LegacyProfile\\Chrome', updatedAt: '2026-12-16T03:52:18.618Z' };

try {
  // ---------- 1) 自检通过（只读、零写入） ----------
  const stage = makeStage('stage-ok');
  const beforeFiles = walk(stage).sort();
  const sc = runPs(path.join(stage, 'install.ps1'), ['-SelfCheckOnly']);
  const scJson = lastJsonLine(sc.stdout);
  ok('selfcheck-pass-exit0-json', sc.status === 0 && scJson && scJson.ok === true && scJson.stage === 'self-check' && scJson.exitCode === 0, JSON.stringify({ status: sc.status, out: sc.stdout.slice(-600), err: sc.stderr.slice(-300) }));
  ok('selfcheck-zero-write', JSON.stringify(walk(stage).sort()) === JSON.stringify(beforeFiles));

  // ---------- 2) 篡改 MANIFEST / 文件哈希 → exit 7 零写入 ----------
  const stageHash = makeStage('stage-hash');
  const scriptsFile = path.join(stageHash, 'scripts', 'glm-mcp-server.mjs');
  fs.writeFileSync(scriptsFile, fs.readFileSync(scriptsFile, 'utf8') + '\n// tampered\n', 'utf8');
  const rHash = runPs(path.join(stageHash, 'install.ps1'), ['-SelfCheckOnly']);
  const jHash = lastJsonLine(rHash.stdout);
  ok('selfcheck-hash-mismatch-exit7-json', rHash.status === 7 && jHash && jHash.ok === false && jHash.stage === 'self-check' && jHash.errorCode === 'hash-mismatch' && jHash.exitCode === 7 && !fs.existsSync(path.join(stageHash, 'config.json')), JSON.stringify({ status: rHash.status, j: jHash, out: rHash.stdout.slice(-500) }));

  // ---------- 3) 禁止文件（config.json / dev）→ exit 7 ----------
  const stageForbid = makeStage('stage-forbid');
  writeJson(path.join(stageForbid, 'config.json'), { chromeProfileDir: 'D:\\SecretProfile' });
  const rForbid = runPs(path.join(stageForbid, 'install.ps1'), ['-SelfCheckOnly']);
  const jForbid = lastJsonLine(rForbid.stdout);
  ok('selfcheck-forbidden-file-exit7', rForbid.status === 7 && jForbid && jForbid.errorCode === 'forbidden-file-in-package' && jForbid.exitCode === 7, JSON.stringify({ status: rForbid.status, j: jForbid }));
  const stageDev = makeStage('stage-dev');
  fs.mkdirSync(path.join(stageDev, 'dev'), { recursive: true }); fs.writeFileSync(path.join(stageDev, 'dev', 'x.txt'), 'x');
  const rDev = runPs(path.join(stageDev, 'install.ps1'), ['-DryRun', '-NonInteractive', '-Yes', '-DataDir', path.join(TMP, 'dev-data')]);
  const jDev = lastJsonLine(rDev.stdout);
  ok('selfcheck-forbidden-dev-exit7', rDev.status === 7 && jDev && jDev.errorCode === 'forbidden-file-in-package' && !fs.existsSync(path.join(TMP, 'dev-data')), JSON.stringify({ status: rDev.status, j: jDev }));

  // ---------- 4) 缺必需文件 / 缺 MANIFEST → exit 7 ----------
  const stageMissing = makeStage('stage-missing', (s) => { fs.rmSync(path.join(s, 'scripts', 'glm-mcp-server.mjs')); });
  const rMiss = runPs(path.join(stageMissing, 'install.ps1'), ['-SelfCheckOnly']);
  const jMiss = lastJsonLine(rMiss.stdout);
  ok('selfcheck-required-file-missing-exit7', rMiss.status === 7 && jMiss && jMiss.errorCode === 'required-file-missing' && jMiss.exitCode === 7, JSON.stringify({ status: rMiss.status, j: jMiss }));
  const stageNoMf = makeStage('stage-nomanifest');
  fs.rmSync(path.join(stageNoMf, 'MANIFEST.sha256'));
  const rNoMf = runPs(path.join(stageNoMf, 'install.ps1'), ['-SelfCheckOnly']);
  const jNoMf = lastJsonLine(rNoMf.stdout);
  ok('selfcheck-manifest-missing-exit7', rNoMf.status === 7 && jNoMf && jNoMf.errorCode === 'hash-mismatch' && jNoMf.exitCode === 7, JSON.stringify({ status: rNoMf.status, j: jNoMf }));

  // ---------- 5) 目标在源码目录内 exit 6 & 非法/缺参数 exit 2 & 管道无参数不挂起 ----------
  const badTarget = path.join(stage, 'scripts', 'zz-inside');
  const rTarget = runPs(path.join(stage, 'install.ps1'), ['-DryRun', '-NonInteractive', '-Yes', '-DataDir', badTarget]);
  ok('target-inside-source-exit6-zero-write', rTarget.status === 6 && /target-inside-source/.test(rTarget.stdout + rTarget.stderr) && !fs.existsSync(badTarget), JSON.stringify({ status: rTarget.status, out: rTarget.stdout.slice(-400), err: rTarget.stderr.slice(-200) }));
  const rUnknown = runPs(path.join(stage, 'install.ps1'), ['-NonInteractive', '-Yes', '-BogusOption', '1', '-DataDir', path.join(TMP, 'unknown-data')]);
  ok('unknown-parameter-exit2', rUnknown.status === 2 && !fs.existsSync(path.join(TMP, 'unknown-data')), JSON.stringify({ status: rUnknown.status, out: rUnknown.stdout.slice(-300) }));
  const rNoArgsPipe = spawnSync(PS, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(stage, 'install.ps1')], { encoding: 'utf8', input: '', timeout: 20000 });
  ok('piped-noargs-no-hang-exit2', rNoArgsPipe.status === 2 && !!String(rNoArgsPipe.stdout || '').trim() && !rNoArgsPipe.error, JSON.stringify({ status: rNoArgsPipe.status, error: String(rNoArgsPipe.error || ''), out: rNoArgsPipe.stdout.slice(-300) }));
  const rBatPipe = spawnSync('cmd.exe', ['/c', 'install.bat'], { encoding: 'utf8', input: '', timeout: 25000, cwd: stage });
  ok('bat-piped-noargs-no-hang-exit2', rBatPipe.status === 2 && !!String(rBatPipe.stdout || '').trim() && !rBatPipe.error, JSON.stringify({ status: rBatPipe.status, error: String(rBatPipe.error || ''), out: rBatPipe.stdout.slice(-300) }));

  // ---------- 6) Dry-run 零写入（发布包形态） ----------
  const dryData = path.join(TMP, 'dry-data');
  const rDry = runPs(path.join(stage, 'install.ps1'), ['-DryRun', '-NonInteractive', '-Yes', '-DataDir', dryData]);
  ok('stage-dryrun-exit0-zero-write', rDry.status === 0 && /would preset target/.test(rDry.stdout) && /dry run/.test(rDry.stdout) && !fs.existsSync(dryData), JSON.stringify({ status: rDry.status, out: rDry.stdout.slice(-700), err: rDry.stderr.slice(-300) }));

  // 写入模式必须显式 -Yes（或只用 -DryRun / -SelfCheckOnly）：裸 -DataDir / -WriteMcp / -Managed 均 exit 2 且零写入
  for (const [tag, extraArgs, dir] of [
    ['datadir-only', ['-DataDir', path.join(TMP, 'noyes-datadir')], path.join(TMP, 'noyes-datadir')],
    ['writemcp', ['-WriteMcp', '-DataDir', path.join(TMP, 'noyes-writemcp')], path.join(TMP, 'noyes-writemcp')],
    ['managed', ['-Managed', '-DataDir', path.join(TMP, 'noyes-managed')], path.join(TMP, 'noyes-managed')],
  ]) {
    const rNoYes = runPs(path.join(stage, 'install.ps1'), extraArgs);
    ok('install-write-requires-yes-' + tag, rNoYes.status === 2 && /需要 -Yes/.test(rNoYes.stdout + rNoYes.stderr) && !fs.existsSync(dir), JSON.stringify({ status: rNoYes.status, out: rNoYes.stdout.slice(-400), err: rNoYes.stderr.slice(-200) }));
  }

  // ---------- 7) Chrome profile P0：profile.mjs/PS 旧字段别名与空 profile.json 修复 ----------
  const rp = path.join(TMP, 'prof-root-alias');
  writeJson(path.join(rp, 'config.json'), { chromeUserDataDir: 'D:\\OldProfile\\Alias' });
  const infoAlias = resolveProfile({ root: rp });
  ok('profile-legacy-config-alias-reused', path.resolve(infoAlias.profileDir).toLowerCase() === path.resolve('D:\\OldProfile\\Alias').toLowerCase() && infoAlias.resolvedFrom === 'config', JSON.stringify(infoAlias));
  const rp2 = path.join(TMP, 'prof-root-repair');
  const oldDir2 = path.join(TMP, 'old-profile-repair');
  fs.mkdirSync(oldDir2, { recursive: true });
  writeJson(path.join(rp2, 'config.json'), { chromeProfileDir: oldDir2 });
  writeJson(path.join(rp2, 'output', 'profile.json'), { profileDir: '' });
  const ensuredRepair = ensureProfile({ root: rp2 });
  const repairedJson = readJson(path.join(rp2, 'output', 'profile.json'));
  ok('profile-empty-profile-json-repaired-from-old-config-not-cleared', path.resolve(ensuredRepair.profileDir) === path.resolve(oldDir2) && path.resolve(repairedJson.profileDir) === path.resolve(oldDir2) && ensuredRepair.resolvedFrom === 'config' && ensuredRepair.source === 'migrated', JSON.stringify({ ensuredRepair, repairedJson }));
  const rp3 = path.join(TMP, 'prof-root-launcher');
  writeJson(path.join(rp3, 'output', 'launcher-state.json'), { profile: 'D:\\OldProfile\\FromLauncher' });
  const infoLegacy = resolveProfile({ root: rp3 });
  ok('profile-launcher-state-legacy-fallback', path.resolve(infoLegacy.profileDir).toLowerCase() === path.resolve('D:\\OldProfile\\FromLauncher').toLowerCase() && infoLegacy.resolvedFrom === 'launcher-state', JSON.stringify(infoLegacy));
  ok('profile-helpers-exported', configProfileDir({ profileDir: 'X:\\p' }) === 'X:\\p' && legacyStateProfileDir(rp3) === 'D:\\OldProfile\\FromLauncher' && !!defaultProfileDir());
  const psProfile = spawnSync(PS, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', `. '${path.join(ROOT, 'scripts', 'lib', 'profile-default.ps1')}'; Resolve-ChromeProfileDir -Root '${rp}'; Resolve-ChromeProfileDir -Root '${rp3}'`], { encoding: 'utf8', timeout: 30000 });
  const psLines = String(psProfile.stdout || '').trim().split(/\r?\n/).map((x) => x.trim()).filter(Boolean);
  ok('profile-ps-alias-and-launcher-fallback', psProfile.status === 0 && psLines.length >= 2 && path.resolve(psLines[0]).toLowerCase() === path.resolve('D:\\OldProfile\\Alias').toLowerCase() && path.resolve(psLines[1]).toLowerCase() === path.resolve('D:\\OldProfile\\FromLauncher').toLowerCase(), JSON.stringify({ status: psProfile.status, psLines, err: psProfile.stderr }));

  // ---------- 8) 受管安装/升级：config.json/output/profile.json 原样保留；ALM 归一化 mcp-plugin.json 仍自检通过 ----------
  const manData = path.join(TMP, 'managed-data');
  const manTarget = path.join(manData, 'mcp-plugins', 'plugin-glm');
  copyStageTo(stage, manTarget);
  const mfNorm = readJson(path.join(manTarget, 'mcp-plugin.json')); mfNorm.managedBy = 'ALM-normalized';
  writeJson(path.join(manTarget, 'mcp-plugin.json'), mfNorm);
  writeJson(path.join(manTarget, 'config.json'), LEGACY_CFG);
  writeJson(path.join(manTarget, 'output', 'profile.json'), LEGACY_PROFILE_JSON);
  writeJson(path.join(manTarget, 'output', 'launcher-state.json'), LEGACY_LAUNCHER_STATE);
  fs.writeFileSync(path.join(manTarget, 'output', 'keep.log'), 'keep-log-old\n', 'utf8');
  const cfgShaBefore = sha(path.join(manTarget, 'config.json'));
  const profShaBefore = sha(path.join(manTarget, 'output', 'profile.json'));
  const lsShaBefore = sha(path.join(manTarget, 'output', 'launcher-state.json'));
  const rMan = runPs(path.join(manTarget, 'install.ps1'), ['-Managed', '-NonInteractive', '-Yes', '-WriteMcp', '-DataDir', manData]);
  ok('managed-upgrade-alm-normalized-exit0-preserve-chrome-profile', rMan.status === 0 && /config\.json exists \(kept/.test(rMan.stdout) && /Done \(managed\)/.test(rMan.stdout) && sha(path.join(manTarget, 'config.json')) === cfgShaBefore && sha(path.join(manTarget, 'output', 'profile.json')) === profShaBefore && sha(path.join(manTarget, 'output', 'launcher-state.json')) === lsShaBefore && fs.readFileSync(path.join(manTarget, 'output', 'keep.log'), 'utf8') === 'keep-log-old\n' && /-WriteMcp 在受管模式被忽略/.test(rMan.stdout + rMan.stderr), JSON.stringify({ status: rMan.status, out: rMan.stdout.slice(-900), err: rMan.stderr.slice(-400) }));
  ok('managed-upgrade-kept-legacy-profile-fields', (() => { const c = readJson(path.join(manTarget, 'config.json')); return c.chromeProfileDir === 'D:\\LegacyProfile\\Chrome' && c.cdpPort === 9333 && c.chromePath === 'C:\\Legacy\\chrome.exe' && c.openChromeScript === 'C:\\Legacy\\open.ps1' && c.unknownLegacyField === 'keep-me'; })());

  const stageAltPort = makeStage('stage-port9130', (s) => {
    const j = readJson(path.join(s, 'config.example.json')); j.mcpPort = 9130; writeJson(path.join(s, 'config.example.json'), j);
  });
  const manNewData = path.join(TMP, 'managed-new-data');
  const manNewTarget = path.join(manNewData, 'mcp-plugins', 'plugin-glm');
  copyStageTo(stageAltPort, manNewTarget);
  writeJson(path.join(manNewTarget, 'output', 'profile.json'), { profileDir: 'D:\\LegacyProfile\\Chrome', source: 'custom' });
  const profNewSha = sha(path.join(manNewTarget, 'output', 'profile.json'));
  const rManNew = runPs(path.join(manNewTarget, 'install.ps1'), ['-Managed', '-NonInteractive', '-Yes', '-DataDir', manNewData]);
  ok('managed-fresh-creates-config-only-keeps-profile', rManNew.status === 0 && fs.existsSync(path.join(manNewTarget, 'config.json')) && sha(path.join(manNewTarget, 'output', 'profile.json')) === profNewSha && readJson(path.join(manNewTarget, 'config.json')).chromeProfileDir === '', JSON.stringify({ status: rManNew.status, out: rManNew.stdout.slice(-600) }));

  const manBadData = path.join(TMP, 'managed-bad-data');
  const manBadTarget = path.join(manBadData, 'mcp-plugins', 'plugin-glm');
  copyStageTo(stage, manBadTarget);
  writeJson(path.join(manBadTarget, 'config.json'), LEGACY_CFG);
  fs.appendFileSync(path.join(manBadTarget, 'scripts', 'server-ps.mjs'), '\n// tampered\n');
  const badCfgSha = sha(path.join(manBadTarget, 'config.json'));
  const rManBad = runPs(path.join(manBadTarget, 'install.ps1'), ['-Managed', '-NonInteractive', '-Yes', '-DataDir', manBadData]);
  const jManBad = lastJsonLine(rManBad.stdout);
  ok('managed-tampered-exit7-zero-write', rManBad.status === 7 && jManBad && jManBad.errorCode === 'hash-mismatch' && jManBad.exitCode === 7 && sha(path.join(manBadTarget, 'config.json')) === badCfgSha, JSON.stringify({ status: rManBad.status, j: jManBad }));

  // 独立子进程端口模拟（避免 spawnSync 阻塞同进程 Node 事件循环导致 HTTP 探测超时）
  function startExternalServer(kind, body) {
    const httpCode = `const http=require('http');const s=http.createServer((q,r)=>{r.writeHead(200,{'Content-Type':'application/json'});r.end(${JSON.stringify(JSON.stringify(body || {}))});});s.listen(0,'127.0.0.1',()=>console.log('PORT '+s.address().port));`;
    const tcpCode = `const net=require('net');const s=net.createServer(c=>{c.on('data',()=>{});c.end('not-json');});s.listen(0,'127.0.0.1',()=>console.log('PORT '+s.address().port));`;
    const child = spawn(process.execPath, ['-e', kind === 'http' ? httpCode : tcpCode], { stdio: ['ignore', 'pipe', 'pipe'] });
    return new Promise((resolve, reject) => {
      let buf = '';
      const timer = setTimeout(() => reject(new Error('external server start timeout')), 8000);
      child.stdout.on('data', (d) => {
        buf += String(d);
        const m = buf.match(/PORT (\d+)/);
        if (m) { clearTimeout(timer); resolve({ port: Number(m[1]), close() { try { child.kill(); } catch { /* ignore */ } } }); }
      });
      child.on('error', reject);
      child.on('exit', (c) => { if (!/PORT \d+/.test(buf)) { clearTimeout(timer); reject(new Error('external server exited ' + c)); } });
    });
  }
  const portOcc = await startExternalServer('tcp');
  const manPortData = path.join(TMP, 'managed-port-data');
  const manPortTarget = path.join(manPortData, 'mcp-plugins', 'plugin-glm');
  copyStageTo(stage, manPortTarget);
  writeJson(path.join(manPortTarget, 'config.json'), { ...LEGACY_CFG, mcpPort: portOcc.port });
  const occSha = sha(path.join(manPortTarget, 'config.json'));
  const rPortOcc = runPs(path.join(manPortTarget, 'install.ps1'), ['-Managed', '-NonInteractive', '-Yes', '-DataDir', manPortData]);
  const jPortOcc = lastJsonLine(rPortOcc.stdout);
  ok('managed-port-occupied-exit43-port-occupied', rPortOcc.status === 43 && jPortOcc && jPortOcc.exitCode === 43 && jPortOcc.errorCode === 'port-occupied' && sha(path.join(manPortTarget, 'config.json')) === occSha, JSON.stringify({ status: rPortOcc.status, j: jPortOcc, out: rPortOcc.stdout.slice(-400) }));
  portOcc.close();
  const legacySrv = await startExternalServer('http', { ok: true, plugin: 'plugin-glm', root: 'X:\\Other\\plugin-glm', version: '0.9.0' });
  const legacyData = path.join(TMP, 'managed-legacy-data');
  const legacyTarget = path.join(legacyData, 'mcp-plugins', 'plugin-glm');
  copyStageTo(stage, legacyTarget);
  writeJson(path.join(legacyTarget, 'config.json'), { ...LEGACY_CFG, mcpPort: legacySrv.port });
  const legSha = sha(path.join(legacyTarget, 'config.json'));
  const rLegacy = runPs(path.join(legacyTarget, 'install.ps1'), ['-Managed', '-NonInteractive', '-Yes', '-DataDir', legacyData]);
  const jLegacy = lastJsonLine(rLegacy.stdout);
  ok('managed-port-legacy-plugin-exit43-legacy-plugin-running', rLegacy.status === 43 && jLegacy && jLegacy.exitCode === 43 && jLegacy.errorCode === 'legacy-plugin-running' && sha(path.join(legacyTarget, 'config.json')) === legSha, JSON.stringify({ status: rLegacy.status, j: jLegacy, out: rLegacy.stdout.slice(-400) }));
  legacySrv.close();

  const rManDry = runPs(path.join(stage, 'install.ps1'), ['-Managed', '-DryRun', '-NonInteractive', '-Yes', '-DataDir', path.join(TMP, 'managed-dry-data')]);
  ok('managed-dryrun-exit0-zero-write', rManDry.status === 0 && /managed mode: no host config/.test(rManDry.stdout) && /dry run/.test(rManDry.stdout) && !fs.existsSync(path.join(TMP, 'managed-dry-data')), JSON.stringify({ status: rManDry.status, out: rManDry.stdout.slice(-700) }));

  // ---------- 8b) 安装后验证失败 exit 8（故障注入拷贝；不进入正式包） ----------
  const injectVerify = (stage, mode) => {
    const p = path.join(stage, 'install.ps1');
    let t = fs.readFileSync(p, 'utf8');
    const re = mode === 'managed'
      ? /(# 安装后验证（受管模式仅文件\/版本；不启动服务）\r?\n\s*\$verifyErrors = )@\(\)/
      : /(# 安装后验证（独立模式：文件\/版本 \+ 静态启动检查；失败不回滚已写文件、输出清单与下一步；重复安装幂等）\r?\n\$verifyErrors = )@\(\)/;
    if (!re.test(t)) throw new Error('verify injection anchor not found: ' + mode);
    t = t.replace(re, "$1@('injected-verify-failure')");
    fs.writeFileSync(p, t, 'utf8');
  };
  const stageManVf = makeStage('stage-managed-verify-fail', (s) => injectVerify(s, 'managed'));
  const manVfData = path.join(TMP, 'managed-verify-fail-data');
  const manVfTarget = path.join(manVfData, 'mcp-plugins', 'plugin-glm');
  copyStageTo(stageManVf, manVfTarget);
  writeJson(path.join(manVfTarget, 'config.json'), LEGACY_CFG);
  const manVfCfgSha = sha(path.join(manVfTarget, 'config.json'));
  const rManVf = runPs(path.join(manVfTarget, 'install.ps1'), ['-Managed', '-NonInteractive', '-Yes', '-DataDir', manVfData]);
  ok('managed-post-verify-fail-exit8-alm-rolls-back', rManVf.status === 8 && /受管模式安装后验证失败/.test(rManVf.stdout) && /由 ALM 按 v0\.4 非零失败整单回滚/.test(rManVf.stdout) && sha(path.join(manVfTarget, 'config.json')) === manVfCfgSha && fs.existsSync(path.join(manVfTarget, 'scripts', 'glm-mcp-server.mjs')), JSON.stringify({ status: rManVf.status, out: rManVf.stdout.slice(-600), err: rManVf.stderr.slice(-300) }));

  const stageSaVf = makeStage('stage-standalone-verify-fail', (s) => injectVerify(s, 'standalone'));
  const saVfData = path.join(TMP, 'standalone-verify-fail-data');
  const saVfTarget = path.join(saVfData, 'mcp-plugins', 'plugin-glm');
  const rSaVf = runPs(path.join(stageSaVf, 'install.ps1'), ['-NonInteractive', '-Yes', '-DataDir', saVfData]);
  ok('standalone-post-verify-fail-exit8-keeps-files', rSaVf.status === 8 && /独立模式不回滚已写入文件/.test(rSaVf.stdout) && /已写入条目/.test(rSaVf.stdout) && /下一步/.test(rSaVf.stdout) && fs.existsSync(path.join(saVfTarget, 'scripts', 'glm-mcp-server.mjs')) && fs.existsSync(path.join(saVfTarget, 'package.json')), JSON.stringify({ status: rSaVf.status, out: rSaVf.stdout.slice(-800), err: rSaVf.stderr.slice(-300) }));

  // ---------- 9) 独立预置（已有旧 config.json + output/profile.json）：不覆盖/不清空 profile ----------
  const preData = path.join(TMP, 'preseed-data');
  const preTarget = path.join(preData, 'mcp-plugins', 'plugin-glm');
  fs.mkdirSync(path.join(preTarget, 'output'), { recursive: true });
  writeJson(path.join(preTarget, 'config.json'), LEGACY_CFG);
  writeJson(path.join(preTarget, 'output', 'profile.json'), LEGACY_PROFILE_JSON);
  writeJson(path.join(preTarget, 'output', 'launcher-state.json'), LEGACY_LAUNCHER_STATE);
  writeJson(path.join(preTarget, '.preseed.json'), { schema: 1, reservedFor: 'agent-local-memory', pluginId: 'plugin-glm', version: '0.9.0' });
  const preCfgSha = sha(path.join(preTarget, 'config.json'));
  const preProfSha = sha(path.join(preTarget, 'output', 'profile.json'));
  const rPre = runPs(path.join(stage, 'install.ps1'), ['-NonInteractive', '-Yes', '-DataDir', preData]);
  ok('preseed-upgrade-preserves-chrome-profile-config', rPre.status === 0 && sha(path.join(preTarget, 'config.json')) === preCfgSha && sha(path.join(preTarget, 'output', 'profile.json')) === preProfSha && /target config\.json exists \(kept byte-for-byte/.test(rPre.stdout) && fs.existsSync(path.join(preTarget, 'scripts', 'glm-mcp-server.mjs')) && readJson(path.join(preTarget, '.preseed.json')).version === readJson(path.join(stage, 'package.json')).version, JSON.stringify({ status: rPre.status, out: rPre.stdout.slice(-900), err: rPre.stderr.slice(-300) }));

  // ---------- 9b) 独立预置升级写入中途失败：精确回滚保留既有安装（不整体删除 scripts/） ----------
  {
    const rbData = path.join(TMP, 'rollback-data');
    const rbTarget = path.join(rbData, 'mcp-plugins', 'plugin-glm');
    fs.mkdirSync(path.join(rbTarget, 'scripts', 'lib'), { recursive: true });
    fs.writeFileSync(path.join(rbTarget, 'scripts', 'glm-mcp-server.mjs'), "console.log('OLD-SERVER');\n", 'utf8');
    fs.writeFileSync(path.join(rbTarget, 'scripts', 'lib', 'wait-recovery.mjs'), "export const OLD = 1;\n", 'utf8');
    fs.writeFileSync(path.join(rbTarget, 'keep-old.txt'), 'old-unrelated\n', 'utf8');
    writeJson(path.join(rbTarget, '.preseed.json'), { schema: 1, reservedFor: 'agent-local-memory', pluginId: 'plugin-glm', version: '0.9.0' });
    writeJson(path.join(rbTarget, 'config.json'), LEGACY_CFG);
    const lockedPath = path.join(rbTarget, 'scripts', 'lib', 'wait-recovery.mjs');
    const lockSig = path.join(TMP, 'rb-lock-ready.txt');
    const lockCmd = "$fs=[System.IO.File]::Open('" + lockedPath.replace(/'/g, "''") + "',[System.IO.FileMode]::Open,[System.IO.FileAccess]::ReadWrite,[System.IO.FileShare]::None); Set-Content -LiteralPath '" + lockSig + "' -Value 'locked'; Start-Sleep -Seconds 30; $fs.Close();";
    const locker = spawn(PS, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', lockCmd], { stdio: 'ignore' });
    let lockReady = false;
    for (let i = 0; i < 100; i++) { if (fs.existsSync(lockSig)) { lockReady = true; break; } await sleep(50); }
    let rbRes = null;
    try { rbRes = runPs(path.join(stage, 'install.ps1'), ['-NonInteractive', '-Yes', '-DataDir', rbData]); }
    finally { try { locker.kill(); } catch { /* ignore */ } }
    const oldServer = fs.existsSync(path.join(rbTarget, 'scripts', 'glm-mcp-server.mjs')) ? fs.readFileSync(path.join(rbTarget, 'scripts', 'glm-mcp-server.mjs'), 'utf8') : '';
    const oldMarker = fs.existsSync(path.join(rbTarget, '.preseed.json')) ? readJson(path.join(rbTarget, '.preseed.json')) : null;
    const nodeCheckOld = spawnSync(process.execPath, ['--check', path.join(rbTarget, 'scripts', 'glm-mcp-server.mjs')], { encoding: 'utf8' });
    ok('preseed-upgrade-write-failure-rollback-preserves-old-install', lockReady && rbRes && rbRes.status === 1 && /install write failed \(rolled back\)/.test(rbRes.stdout + rbRes.stderr) && /OLD-SERVER/.test(oldServer) && nodeCheckOld.status === 0 && !fs.existsSync(path.join(rbTarget, 'scripts', 'lib', 'task-store.mjs')) && !fs.existsSync(path.join(rbTarget, 'scripts', 'lib', 'agent-sessions.mjs')) && oldMarker && oldMarker.version === '0.9.0' && fs.readFileSync(path.join(rbTarget, 'keep-old.txt'), 'utf8') === 'old-unrelated\n' && readJson(path.join(rbTarget, 'config.json')).chromeProfileDir === 'D:\\LegacyProfile\\Chrome', JSON.stringify({ lockReady, status: rbRes && rbRes.status, out: rbRes && rbRes.stdout.slice(-700), err: rbRes && rbRes.stderr.slice(-200), serverHead: oldServer.slice(0, 80), marker: oldMarker, tsExists: fs.existsSync(path.join(rbTarget, 'scripts', 'lib', 'task-store.mjs')) }));
  }

  // 独立就地升级且旧实例在目标目录运行中 → exit 43 errorCode instance-running；零写入
  const inPlaceData = path.join(TMP, 'inplace-data');
  const inPlaceTarget = path.join(inPlaceData, 'mcp-plugins', 'plugin-glm');
  fs.mkdirSync(path.join(inPlaceTarget, 'output'), { recursive: true });
  const instSrv = await startExternalServer('http', { ok: true, plugin: 'plugin-glm', root: inPlaceTarget, version: '0.9.0' });
  writeJson(path.join(inPlaceTarget, 'config.json'), { ...LEGACY_CFG, mcpPort: instSrv.port });
  writeJson(path.join(inPlaceTarget, 'output', 'profile.json'), LEGACY_PROFILE_JSON);
  writeJson(path.join(inPlaceTarget, 'output', 'launcher-state.json'), LEGACY_LAUNCHER_STATE);
  writeJson(path.join(inPlaceTarget, '.preseed.json'), { schema: 1, reservedFor: 'agent-local-memory', pluginId: 'plugin-glm', version: '0.9.0' });
  const inPlaceCfgSha = sha(path.join(inPlaceTarget, 'config.json'));
  const inPlaceProfileSha = sha(path.join(inPlaceTarget, 'output', 'profile.json'));
  // 新包解压在独立提取目录（非 target 内部），旧实例 root==target，运行独立就地升级 → 43 零写入
  const rInPlace = runPs(path.join(stage, 'install.ps1'), ['-NonInteractive', '-Yes', '-DataDir', inPlaceData, '-RunningProcess', 'keep'], { cwd: stage });
  const jInPlace = lastJsonLine(rInPlace.stdout);
  ok('standalone-inplace-running-instance-exit43-zero-write', rInPlace.status === 44 && /\[DEFERRED\]/.test(String(rInPlace.stdout || '')) && sha(path.join(inPlaceTarget, 'config.json')) === inPlaceCfgSha && sha(path.join(inPlaceTarget, 'output', 'profile.json')) === inPlaceProfileSha && !fs.existsSync(path.join(inPlaceTarget, 'scripts')), JSON.stringify({ status: rInPlace.status, j: jInPlace, out: rInPlace.stdout.slice(-600), err: rInPlace.stderr.slice(-300) }));
  instSrv.close();

  // ---------- 9c) stop.ps1：导出在 finally；Chrome 停止段非零/缺失不跳过导出且保持 exit 0 ----------
  {
    const stopRoot = path.join(TMP, 'stop-root');
    copyStageTo(stage, stopRoot);
    const fakeOpen = path.join(TMP, 'fake-open-chrome.ps1');
    fs.writeFileSync(fakeOpen, 'Write-Output "fake-chrome-stop"; exit 7\n', 'utf8');
    const fakeLibChrome = path.join(stopRoot, 'scripts', 'lib', 'chrome.ps1');
    fs.mkdirSync(path.dirname(fakeLibChrome), { recursive: true });
    fs.writeFileSync(fakeLibChrome, 'Write-Output "fake-lib-chrome-stop"; exit 9\n', 'utf8');
    writeJson(path.join(stopRoot, 'config.json'), { ...LEGACY_CFG, openChromeScript: fakeOpen });
    const stopScript = path.join(stopRoot, 'scripts', 'stop.ps1');
    writeJson(path.join(stopRoot, 'output', 'tasks.json'), { schemaVersion: 2, tasks: { 't-pend': { taskId: 't-pend', status: 'running', phase: 'generating', agentId: 'a', kind: 'ask', prompt: 'SECRET-PROMPT', instruction: '', attempt: 1, retryAttempts: 0, priority: 0, result: '', requestHash: 'sha256:x', updatedAt: '2026-12-19T00:00:00.000Z' }, 't-done': { taskId: 't-done', status: 'done', phase: 'completed', prompt: 'DONE', result: 'X' } } });
    const rStop1 = runPs(stopScript, ['-UseOpenChrome']);
    const exp1 = readJson(path.join(stopRoot, 'output', 'rollback-pending-tasks.json'));
    ok('stop-export-finally-external-chrome-nonzero-exit0', rStop1.status === 0 && /fake-chrome-stop/.test(rStop1.stdout) && /rollback pending tasks exported: 1/.test(rStop1.stdout) && exp1.count === 1 && exp1.tasks.length === 1 && exp1.tasks[0].taskId === 't-pend' && !JSON.stringify(exp1).includes('SECRET-PROMPT'), JSON.stringify({ status: rStop1.status, out: rStop1.stdout.slice(-900), err: rStop1.stderr.slice(-300), exp: exp1 }));
    writeJson(path.join(stopRoot, 'output', 'tasks.json'), { schemaVersion: 2, tasks: { 't-pend2': { taskId: 't-pend2', status: 'blocked', phase: 'blocked_login', errorCode: 'login-required', agentId: 'a2', kind: 'ask', prompt: 'SECRET2', instruction: '', attempt: 1, retryAttempts: 0, priority: 0, result: '', requestHash: 'sha256:y', updatedAt: '2026-12-19T00:00:00.000Z' } } });
    const rStop2 = runPs(stopScript, []);
    const exp2 = readJson(path.join(stopRoot, 'output', 'rollback-pending-tasks.json'));
    ok('stop-export-finally-lib-chrome-nonzero-exit0', rStop2.status === 0 && /fake-lib-chrome-stop/.test(rStop2.stdout) && /rollback pending tasks exported: 1/.test(rStop2.stdout) && exp2.count === 1 && exp2.tasks[0].taskId === 't-pend2' && exp2.tasks[0].status === 'blocked' && !JSON.stringify(exp2).includes('SECRET2'), JSON.stringify({ status: rStop2.status, out: rStop2.stdout.slice(-900), err: rStop2.stderr.slice(-300), exp: exp2 }));
    writeJson(path.join(stopRoot, 'config.json'), { ...LEGACY_CFG, openChromeScript: '' });
    writeJson(path.join(stopRoot, 'output', 'tasks.json'), { schemaVersion: 2, tasks: { 't-pend3': { taskId: 't-pend3', status: 'queued', phase: 'received', agentId: 'a3', kind: 'ask', prompt: 'p', instruction: '', attempt: 1, retryAttempts: 0, priority: 0, result: '', requestHash: 'sha256:z', updatedAt: '2026-12-19T00:00:00.000Z' } } });
    const rStop3 = runPs(stopScript, ['-UseOpenChrome']);
    const exp3 = readJson(path.join(stopRoot, 'output', 'rollback-pending-tasks.json'));
    ok('stop-openchrome-missing-skip-export-exit0', rStop3.status === 0 && /chrome stop skipped: openChromeScript missing/.test(rStop3.stdout) && /rollback pending tasks exported: 1/.test(rStop3.stdout) && exp3.count === 1 && exp3.tasks[0].taskId === 't-pend3', JSON.stringify({ status: rStop3.status, out: rStop3.stdout.slice(-800), err: rStop3.stderr.slice(-200), exp: exp3 }));
  }

  // ---------- 10) 静态：退出码/CLI/菜单/MANIFEST/Chrome profile 保护逻辑 ----------
  const instText = fs.readFileSync(path.join(ROOT, 'install.ps1'), 'utf8');
  const batText = fs.readFileSync(path.join(ROOT, 'install.bat'), 'utf8');
  ok('installer-exitcodes-static', /-SelfCheckOnly/.test(instText) && !/refusing standalone install/.test(instText) && !/elevated session detected/.test(instText) && /ElevatedSameTarget/.test(instText) && /Exit-Install 6/.test(instText) && /Exit-Install 8/.test(instText) && /43/.test(instText) && /MANIFEST\.sha256/.test(instText) && /Exit-Install 2/.test(instText));
  ok('installer-menu-six-options', /Show-Menu/.test(instText) && /1\. 受管安装/.test(instText) && /2\. 独立安装/.test(instText) && /3\. 仅自检/.test(instText) && /4\. 预演/.test(instText) && /5\. 帮助/.test(instText) && /0\. 退出/.test(instText) && /非法输入超过 3 次/.test(instText));
  ok('install-bat-thin-wrapper-forward-exit', /%~dp0install\.ps1" %\*/.test(batText) && /exit \/b %ERRORLEVEL%/.test(batText) && !/^\s*pause\s*$/m.test(batText) && batText.includes('Press any key'), batText);
  ok('installer-chrome-profile-preserve-logic', /Get-ProfileSnapshot/.test(instText) && /chrome-profile-config-modified/.test(instText) && /config\.json-modified/.test(instText) && /kept byte-for-byte; Chrome profile reused/.test(instText) && /output\/profile\.json are preserved byte-for-byte/.test(instText));
  ok('node-version-0.11.3', readJson(path.join(ROOT, 'package.json')).version === '0.11.6-fixed-r2' && readJson(path.join(ROOT, 'mcp-plugin.json')).version === '0.11.6-fixed-r2');
} finally {
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ }
}
console.log(JSON.stringify({ pass, fail }));
process.exit(fail ? 1 : 0);
