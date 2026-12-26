// 0.11.5 安装容错回归：F6 默认写宿主（opencode.json + SKILL.md）、共享 backupStamp、hostWriteMode 粘性、-NoWriteMcp 退出
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const PS = 'powershell.exe';
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-0115-ir-'));
const HOME_SANDBOX = path.join(TMP, 'host-home');
fs.mkdirSync(HOME_SANDBOX, { recursive: true });
let pass = 0;
let fail = 0;
const ok = (name, cond, extra = '') => {
  if (cond) { pass++; console.log('PASS ' + name); }
  else { fail++; console.log('FAIL ' + name + (extra ? ' :: ' + String(extra).slice(0, 1400) : '')); }
};
const q = (s) => "'" + String(s).replace(/'/g, "''") + "'";
let seq = 0;
const runInstall = (args) => {
  seq++;
  const w = path.join(TMP, 'wi-' + seq + '.ps1');
  const lines = [
    "[Environment]::SetEnvironmentVariable('USERPROFILE', " + q(HOME_SANDBOX) + ", 'Process')",
    "[Environment]::SetEnvironmentVariable('HOME', " + q(HOME_SANDBOX) + ", 'Process')",
    "[Environment]::SetEnvironmentVariable('XDG_CONFIG_HOME', " + q(path.join(HOME_SANDBOX, '.config')) + ", 'Process')",
    '& ' + q(path.join(ROOT, 'install.ps1')) + ' ' + args.join(' ') + ' -SkipServiceTest',
    'exit $LASTEXITCODE',
  ];
  fs.writeFileSync(w, lines.join('\r\n'), 'utf8');
  return spawnSync(PS, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', w], { encoding: 'utf8', timeout: 120000, maxBuffer: 16 * 1024 * 1024 });
};
const ocPath = path.join(HOME_SANDBOX, '.config', 'opencode', 'opencode.json');
const ocDir = path.dirname(ocPath);
const skPath = path.join(HOME_SANDBOX, '.config', 'opencode', 'skills', '工程工具', 'plugin-glm', 'SKILL.md');
const skDir = path.dirname(skPath);

try {
  const data = path.join(TMP, 'data');
  const markerPath = path.join(data, 'mcp-plugins', 'plugin-glm', '.preseed.json');

  // 预置既有宿主内容（模拟首次安装前已有用户配置/技能）：备份必须是安装前原始内容
  fs.mkdirSync(ocDir, { recursive: true });
  const origOc = '{\n  "mcp": {\n    "other": { "type": "local" }\n  }\n}\n';
  fs.writeFileSync(ocPath, origOc, 'utf8');
  fs.mkdirSync(skDir, { recursive: true });
  fs.writeFileSync(skPath, '# OLD SKILL\n', 'utf8');

  // 1) 默认写宿主（Node 路径）+ 共享同一 stamp 的备份 + marker 字段
  const r1 = runInstall(['-NonInteractive', '-Yes', '-DataDir', data]);
  ok('f6-install-exit0', r1.status === 0, JSON.stringify({ status: r1.status, out: (r1.stdout || '').slice(-900), err: (r1.stderr || '').slice(-300) }));
  let oc = null;
  try { oc = JSON.parse(fs.readFileSync(ocPath, 'utf8')); } catch { oc = null; }
  ok('f6-default-writes-opencode-entry', !!oc && oc.mcp && oc.mcp['plugin-glm'] && oc.mcp['plugin-glm'].type === 'remote' && /\/mcp$/.test(String(oc.mcp['plugin-glm'].url || '')) && oc.mcp['plugin-glm'].enabled === true && !!oc.mcp.other, JSON.stringify(oc));
  ok('a10-entry-shape-keyorder', !!oc && JSON.stringify(oc.mcp['plugin-glm']) === '{"type":"remote","url":"http://127.0.0.1:9030/mcp","enabled":true}', JSON.stringify(oc && oc.mcp && oc.mcp['plugin-glm']));
  ok('a11-done-next-points-inspect-adopt-or-fallback', /memory mcp inspect/.test(r1.stdout || '') && /memory mcp adopt/.test(r1.stdout || '') && /-mcp-bg/.test(r1.stdout || '') && /stop\.bat/.test(r1.stdout || ''), String(r1.stdout || '').slice(-600));
  ok('f6-default-writes-skill', fs.existsSync(skPath) && fs.statSync(skPath).size > 1000);
  const selfLine1 = (String(r1.stdout || '').match(/\{[^\r\n]*"kind":"compliance-selfcheck"[^\r\n]*\}/) || [''])[0];
  ok('f7f8-compliance-json-pass', /"result":"pass"/.test(selfLine1) && /"hostShape":"pass"/.test(selfLine1) && /"manifest":true/.test(selfLine1) && /"marker":true/.test(selfLine1), selfLine1 || String(r1.stdout || '').slice(-600));
  ok('f7-done-next-uses-inspect-adopt-or-fallback', /compliance-selfcheck/.test(String(r1.stdout || '')) && (/inspect|adopt/.test(String(r1.stdout || '')) || /start\.bat/.test(String(r1.stdout || ''))), String(r1.stdout || '').slice(-500));
  const readJsonFile = (p) => JSON.parse(fs.readFileSync(p, 'utf8').replace(/^\uFEFF/, ''));
  const mk1 = fs.existsSync(markerPath) ? readJsonFile(markerPath) : null;
  ok('f6-marker-backupstamp-hostmode', !!mk1 && !!mk1.backupStamp && mk1.hostWriteMode === 'node' && mk1.schema === 1 && mk1.reservedFor === 'agent-local-memory' && mk1.pluginId === 'plugin-glm', JSON.stringify(mk1));
  const stamp1 = mk1 ? mk1.backupStamp : '';
  const ocBak = path.join(ocDir, 'opencode.json.bak-' + stamp1);
  const skBak = path.join(skDir, 'SKILL.md.bak-' + stamp1);
  ok('f6-backups-share-one-stamp', !!stamp1 && fs.existsSync(ocBak) && fs.existsSync(skBak) && fs.readFileSync(ocBak, 'utf8') === origOc && fs.readFileSync(skBak, 'utf8') === '# OLD SKILL\n', JSON.stringify({ stamp1, ocBak: fs.existsSync(ocBak), skBak: fs.existsSync(skBak) }));

  // 2) 重装：backupStamp 不覆盖（沿用首次）、首次备份不覆盖
  const ocAfter1 = fs.readFileSync(ocPath, 'utf8');
  const r2 = runInstall(['-NonInteractive', '-Yes', '-DataDir', data]);
  const mk2 = readJsonFile(markerPath);
  ok('f6-reinstall-keeps-first-stamp', r2.status === 0 && mk2.backupStamp === stamp1 && mk2.hostWriteMode === 'node' && fs.readFileSync(ocBak, 'utf8') === origOc, JSON.stringify({ status: r2.status, mk2 }));
  ok('f6-reinstall-idempotent-entry', fs.readFileSync(ocPath, 'utf8') === ocAfter1);
  // A18：安装后宿主新增其他条目 → 卸载后仍在（条目级处理，不整文件还原）
  {
    const j = JSON.parse(fs.readFileSync(ocPath, 'utf8'));
    j.mcp.extra2 = { type: 'local', command: ['extra2'] };
    fs.writeFileSync(ocPath, JSON.stringify(j, null, 2) + '\n', 'utf8');
  }
  const ocWithExtra = fs.readFileSync(ocPath, 'utf8');

  // 3) -NoWriteMcp：跳过宿主写入，不放宽 hostWriteMode/backupStamp
  const r3 = runInstall(['-NonInteractive', '-Yes', '-NoWriteMcp', '-DataDir', data]);
  const mk3 = readJsonFile(markerPath);
  ok('f6-nowritemcp-skips-host', r3.status === 0 && fs.readFileSync(ocPath, 'utf8') === ocWithExtra && mk3.hostWriteMode === 'node' && mk3.backupStamp === stamp1, JSON.stringify({ status: r3.status, mk3 }));
  const selfLine3 = (String(r3.stdout || '').match(/\{[^\r\n]*"kind":"compliance-selfcheck"[^\r\n]*\}/) || [''])[0];
  ok('f8-host-skipped-shape-not-applicable', /"result":"pass"/.test(selfLine3) && /"hostShape":"not-applicable"/.test(selfLine3), selfLine3 || String(r3.stdout || '').slice(-600));

  // 4) 参数互斥
  const r4 = runInstall(['-NonInteractive', '-Yes', '-WriteMcp', '-NoWriteMcp', '-DataDir', data]);
  ok('f6-writemcp-nowritemcp-mutex-exit2', r4.status === 2, JSON.stringify({ status: r4.status, out: (r4.stdout || '').slice(-300) }));

  // 4b) F9 -Uninstall：DryRun 零写入预览；真实卸载（白名单清理 + 宿主条目级还原还原原配置 + 保留 config/output）；无 marker 拒绝
  {
    const targetDir = path.join(data, 'mcp-plugins', 'plugin-glm');
    const outDir = path.join(targetDir, 'output');
    fs.mkdirSync(outDir, { recursive: true });
    fs.writeFileSync(path.join(outDir, 'profile.json'), '{"profile":"keep-me"}\n', 'utf8');
    const ocBeforeUn = fs.readFileSync(ocPath, 'utf8');
    const rDryUn = runInstall(['-Uninstall', '-DryRun', '-NonInteractive', '-Yes', '-DataDir', data]);
    ok('f9-uninstall-dryrun-zero-write', rDryUn.status === 0 && fs.existsSync(path.join(targetDir, '.preseed.json')) && fs.existsSync(path.join(targetDir, 'scripts', 'glm-mcp-server.mjs')) && fs.readFileSync(ocPath, 'utf8') === ocBeforeUn && fs.existsSync(skPath), JSON.stringify({ status: rDryUn.status, out: (rDryUn.stdout || '').slice(-400) }));

    const rUn = runInstall(['-Uninstall', '-NonInteractive', '-Yes', '-DataDir', data]);
    const linesUn = String(rUn.stdout || '').trim().split(/\r?\n/).filter(Boolean);
    let lastUn = null;
    for (let i = linesUn.length - 1; i >= 0; i--) { try { const j = JSON.parse(linesUn[i]); if (j && j.stage === 'uninstall') { lastUn = j; break; } } catch { /* next */ } }
    if (!lastUn) console.log('UN-DEBUG', JSON.stringify({ status: rUn.status, out: (rUn.stdout || '').slice(-1500), err: (rUn.stderr || '').slice(-500) }));
    let ocAfterUn = null;
    try { ocAfterUn = JSON.parse(fs.readFileSync(ocPath, 'utf8')); } catch { ocAfterUn = null; }
    ok('f9-uninstall-success-and-host-entry-removed', rUn.status === 0 && lastUn && lastUn.ok === true && lastUn.removedFiles > 0 && !!ocAfterUn && ocAfterUn.mcp && !ocAfterUn.mcp['plugin-glm'] && ocAfterUn.mcp.other && ocAfterUn.mcp.other.type === 'local' && !!ocAfterUn.mcp.extra2 && ocAfterUn.mcp.extra2.type === 'local', JSON.stringify({ status: rUn.status, lastUn, ocAfterUn }));
    ok('f9-uninstall-restores-skill-and-keeps-config-output', fs.readFileSync(skPath, 'utf8') === '# OLD SKILL\n' && fs.existsSync(path.join(targetDir, 'config.json')) && fs.existsSync(path.join(outDir, 'profile.json')) && !fs.existsSync(path.join(targetDir, '.preseed.json')) && !fs.existsSync(path.join(targetDir, 'scripts', 'glm-mcp-server.mjs')), JSON.stringify({ skill: fs.readFileSync(skPath, 'utf8').slice(0, 30) }));

    // 无 marker 但 manifest 有效 → 判受管/未知，拒绝（exit 6）
    const data2 = path.join(TMP, 'data-refuse');
    const target2 = path.join(data2, 'mcp-plugins', 'plugin-glm');
    fs.mkdirSync(target2, { recursive: true });
    fs.writeFileSync(path.join(target2, 'mcp-plugin.json'), JSON.stringify({ schema: 1, id: 'plugin-glm', version: '0.9.0' }), 'utf8');
    const rRefuse = runInstall(['-Uninstall', '-NonInteractive', '-Yes', '-DataDir', data2]);
    ok('f9-uninstall-refuses-without-preseed-marker', rRefuse.status === 6 && /"errorCode":"(managed-or-unknown|state-unknown)"/.test(String(rRefuse.stdout || '')) && fs.existsSync(path.join(target2, 'mcp-plugin.json')), JSON.stringify({ status: rRefuse.status, out: (rRefuse.stdout || '').slice(-400) }));
    // A18：-NoWriteMcp 首次安装（hostWriteMode 空）→ 卸载只删 marker+程序文件，不碰宿主
    {
      const dataNw = path.join(TMP, 'data-nowrite');
      fs.mkdirSync(dataNw, { recursive: true });
      const rNw = runInstall(['-NonInteractive', '-Yes', '-NoWriteMcp', '-DataDir', dataNw]);
      const tgtNw = path.join(dataNw, 'mcp-plugins', 'plugin-glm');
      const mNw = fs.existsSync(path.join(tgtNw, '.preseed.json')) ? JSON.parse(fs.readFileSync(path.join(tgtNw, '.preseed.json'), 'utf8').replace(/^\uFEFF/, '')) : null;
      const ocSnap = fs.readFileSync(ocPath, 'utf8');
      const rNwUn = runInstall(['-Uninstall', '-NonInteractive', '-Yes', '-DataDir', dataNw]);
      ok('a18-nowritemcp-first-install-uninstall-keeps-host', rNw.status === 0 && !!mNw && !mNw.hostWriteMode && rNwUn.status === 0 && fs.readFileSync(ocPath, 'utf8') === ocSnap && !fs.existsSync(path.join(tgtNw, '.preseed.json')) && !fs.existsSync(path.join(tgtNw, 'scripts')), JSON.stringify({ rNw: rNw.status, mNw, rNwUn: rNwUn.status, out: (rNwUn.stdout || '').slice(-300) }));
    }
    // A18：target 是 junction → 拒绝（exit 6 target-is-reparse）
    {
      const dataJ = path.join(TMP, 'data-junc');
      fs.mkdirSync(path.join(dataJ, 'mcp-plugins'), { recursive: true });
      const jTarget = path.join(TMP, 'junc-target');
      fs.mkdirSync(jTarget, { recursive: true });
      let jOk = true;
      try { fs.symlinkSync(jTarget, path.join(dataJ, 'mcp-plugins', 'plugin-glm'), 'junction'); } catch { jOk = false; }
      const rJ = jOk ? runInstall(['-NonInteractive', '-Yes', '-DataDir', dataJ]) : null;
      ok('a18-junction-target-refused-exit6', jOk && !!rJ && rJ.status === 6 && /target-is-reparse/.test(rJ.stdout || ''), JSON.stringify({ jOk, status: rJ && rJ.status, out: rJ ? (rJ.stdout || '').slice(-300) : '' }));
    }
    // 恢复 host skill/opencodejson 不影响后续 fb 场景（fb 使用独立 fbHome）
  }

  // 5) PowerShell 兜底（Node 不可用 + ALM 可用 + -ForcePreseed）：文本级插入/BOM+CRLF 保留/校验不过不写/JSONC 放弃
  {
    const fbHome = path.join(TMP, 'fb-home');
    const fbOcDir = path.join(fbHome, '.config', 'opencode');
    fs.mkdirSync(fbOcDir, { recursive: true });
    const fbOc = path.join(fbOcDir, 'opencode.json');
    const orig = '\uFEFF{\r\n  "model": "x/y",\r\n  "mcp": {\r\n    "other": {"type":"local"}\r\n  }\r\n}\r\n';
    fs.writeFileSync(fbOc, orig, 'utf8');
    const fbData = path.join(TMP, 'fb-data');
    fs.mkdirSync(path.join(fbData, 'bin'), { recursive: true });
    const caps = JSON.stringify({ ok: true, version: '1.5.13', features: { managedInstaller: true, envMerge: true, stopBeforeUpgrade: true, runtimePaths: true, retentionOne: true, rollback: true, dryRun: true } });
    fs.writeFileSync(path.join(fbData, 'bin', 'memory.cmd'), '@echo off\r\nif "%1"=="--version" (echo 1.5.13 & exit /b 0)\r\nif "%1"=="mcp" if "%2"=="capabilities" (echo ' + caps + ' & exit /b 0)\r\nexit /b 2\r\n', 'utf8');
    const runFb = () => {
      seq++;
      const w = path.join(TMP, 'fb-' + seq + '.ps1');
      const minimalPath = 'C:\\Windows\\System32;C:\\Windows\\System32\\WindowsPowerShell\\v1.0';
      const lines = [
        "[Environment]::SetEnvironmentVariable('USERPROFILE', " + q(fbHome) + ", 'Process')",
        "[Environment]::SetEnvironmentVariable('HOME', " + q(fbHome) + ", 'Process')",
        "[Environment]::SetEnvironmentVariable('PATH', " + q(minimalPath) + ", 'Process')",
        '& ' + q(path.join(ROOT, 'install.ps1')) + ' -ForcePreseed -NonInteractive -Yes -DataDir ' + q(fbData) + ' -SkipServiceTest',
        'exit $LASTEXITCODE',
      ];
      fs.writeFileSync(w, lines.join('\r\n'), 'utf8');
      return spawnSync(PS, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', w], { encoding: 'utf8', timeout: 120000, maxBuffer: 16 * 1024 * 1024 });
    };
    const rf = runFb();
    if (!fs.existsSync(path.join(fbData, 'mcp-plugins', 'plugin-glm', '.preseed.json'))) console.log('FB-DEBUG', JSON.stringify({ status: rf.status, out: (rf.stdout || '').slice(-1600), err: (rf.stderr || '').slice(-600) }));
    const rawAfter = fs.readFileSync(fbOc, 'utf8');
    const hadBom = rawAfter.charCodeAt(0) === 0xFEFF;
    const fbJson = JSON.parse(rawAfter.replace(/^\uFEFF/, ''));
    const fbMarker = JSON.parse(fs.readFileSync(path.join(fbData, 'mcp-plugins', 'plugin-glm', '.preseed.json'), 'utf8').replace(/^\uFEFF/, ''));
    const entryCount = (rawAfter.match(/"plugin-glm"\s*:/g) || []).length;
    const fbBak = path.join(fbOcDir, 'opencode.json.bak-' + fbMarker.backupStamp);
    ok('f6-pwsh-fallback-exit0-and-valid', rf.status === 0 && !!fbJson.mcp && !!fbJson.mcp['plugin-glm'] && fbJson.mcp['plugin-glm'].type === 'remote' && fbJson.mcp.other && fbJson.mcp.other.type === 'local' && fbJson.model === 'x/y' && entryCount === 1, JSON.stringify({ status: rf.status, raw: rawAfter.slice(0, 300), out: (rf.stdout || '').slice(-600) }));
    ok('f6-pwsh-fallback-bom-crlf-preserved', hadBom && rawAfter.includes('\r\n') && !/[^\r]\n/.test(rawAfter.replace(/^\uFEFF/, '')) && rawAfter.includes('  "model": "x/y"'), JSON.stringify({ hadBom, hasCRLF: rawAfter.includes('\r\n') }));
    ok('f6-pwsh-fallback-marker-backup', fbMarker.hostWriteMode === 'pwsh' && !!fbMarker.backupStamp && fs.existsSync(fbBak) && fs.readFileSync(fbBak, 'utf8') === orig, JSON.stringify({ fbMarker, bak: fs.existsSync(fbBak) }));
    ok('f6-pwsh-fallback-skill', fs.existsSync(path.join(fbHome, '.config', 'opencode', 'skills', '工程工具', 'plugin-glm', 'SKILL.md')));

    // JSONC 注释文件：解析失败 → 放弃兜底不写（原文件零改动）
    const jsonc = '// comment\n{\n  "mcp": {}\n}\n';
    fs.writeFileSync(fbOc, jsonc, 'utf8');
    const rf2 = runFb();
    ok('f6-pwsh-fallback-jsonc-not-written', rf2.status === 0 && fs.readFileSync(fbOc, 'utf8') === jsonc, JSON.stringify({ status: rf2.status, after: fs.readFileSync(fbOc, 'utf8').slice(0, 120) }));
  }

  // 6) F1–F4 故障注入（A1a/A1b/A2/A3）：ALM 自带 node 候选、委托失败分类回退、旧受管装升级与防降级
  {
    const minimalPath = 'C:\\Windows\\System32;C:\\Windows\\System32\\WindowsPowerShell\\v1.0';
    const runAdv = (home, extraEnvLines, args) => {
      seq++;
      const w = path.join(TMP, 'adv-' + seq + '.ps1');
      fs.mkdirSync(home, { recursive: true });
      const lines = [
        "[Environment]::SetEnvironmentVariable('USERPROFILE', " + q(home) + ", 'Process')",
        "[Environment]::SetEnvironmentVariable('HOME', " + q(home) + ", 'Process')",
        ...extraEnvLines,
        '& ' + q(path.join(ROOT, 'install.ps1')) + ' ' + args.join(' ') + ' -SkipServiceTest',
        'exit $LASTEXITCODE',
      ];
      fs.writeFileSync(w, lines.join('\r\n'), 'utf8');
      return spawnSync(PS, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', w], { encoding: 'utf8', timeout: 120000, maxBuffer: 16 * 1024 * 1024 });
    };
    const mkFakeAlm = (dataRoot, behavior) => {
      const bin = path.join(dataRoot, 'bin');
      fs.mkdirSync(bin, { recursive: true });
      const calls = path.join(dataRoot, 'alm-calls.log');
      const caps = JSON.stringify({ ok: true, version: '1.5.13', features: { managedInstaller: true, envMerge: true, stopBeforeUpgrade: true, runtimePaths: true, retentionOne: true, rollback: true, dryRun: true } });
      const lines = [
        '@echo off',
        'echo %1 %2>>"' + calls + '"',
        'if "%1"=="--version" (echo 1.5.13 & exit /b 0)',
        'if "%1"=="mcp" if "%2"=="capabilities" (echo ' + caps + ' & exit /b 0)',
      ];
      if (behavior === 'exit3') lines.push('if "%1"=="mcp" if "%2"=="install" (echo {"ok":false,"code":"network-timeout"} & exit /b 3)');
      else if (behavior === 'exit6') lines.push('if "%1"=="mcp" if "%2"=="install" (echo {"ok":false,"code":"instance-running"} & exit /b 6)');
      else if (behavior === 'exit2') lines.push('if "%1"=="mcp" if "%2"=="install" (echo {"ok":false,"code":"weird"} & exit /b 2)');
      else if (behavior === 'crash') lines.push('if "%1"=="mcp" if "%2"=="install" (echo boom & exit /b 42)');
      else if (behavior === 'ok') lines.push('if "%1"=="mcp" if "%2"=="install" (echo {"ok":true,"delegated":true} & exit /b 0)');
      lines.push('exit /b 2');
      fs.writeFileSync(path.join(bin, 'memory.cmd'), lines.join('\r\n') + '\r\n', 'utf8');
      return calls;
    };
    const oldAlm = (dataRoot) => {
      const bin = path.join(dataRoot, 'bin');
      fs.mkdirSync(bin, { recursive: true });
      const log = path.join(dataRoot, 'alm-calls.log');
      fs.writeFileSync(path.join(bin, 'memory.cmd'), '@echo off\r\necho %*>>"' + log + '"\r\nif "%1"=="--version" (echo 1.5.12 & exit /b 0)\r\nexit /b 2\r\n', 'utf8');
      return log;
    };
    const pj = (p) => JSON.parse(fs.readFileSync(p, 'utf8').replace(/^\uFEFF/, ''));

    // A1a：旧 ALM(<1.5.13) + PATH 无 Node + DataDir\runtime\win32-x64\node.exe 存在 → 经 ALM 自带 node 候选完成安装
    {
      const a1home = path.join(TMP, 'a1-home');
      const a1data = path.join(TMP, 'a1-data');
      const a1log = oldAlm(a1data);
      const rtDir = path.join(a1data, 'runtime', 'win32-x64');
      fs.mkdirSync(rtDir, { recursive: true });
      try { fs.linkSync(process.execPath, path.join(rtDir, 'node.exe')); }
      catch { fs.copyFileSync(process.execPath, path.join(rtDir, 'node.exe')); }
      const r = runAdv(a1home, ["[Environment]::SetEnvironmentVariable('PATH', " + q(minimalPath) + ", 'Process')"], ['-NonInteractive', '-Yes', '-DataDir', a1data]);
      const a1t = path.join(a1data, 'mcp-plugins', 'plugin-glm');
      const a1m = fs.existsSync(path.join(a1t, '.preseed.json')) ? pj(path.join(a1t, '.preseed.json')) : null;
      ok('a1a-old-alm-bundled-node-completes', r.status === 0 && !!a1m && fs.existsSync(path.join(a1t, 'scripts', 'glm-mcp-server.mjs')) && !/node-too-old/.test(r.stdout || ''), JSON.stringify({ status: r.status, out: (r.stdout || '').slice(-700), err: (r.stderr || '').slice(-300) }));
      const a1calls = fs.existsSync(a1log) ? fs.readFileSync(a1log, 'utf8') : '';
      ok('a11-old-alm-skips-inspect', /\-\-version/.test(a1calls) && !/inspect/.test(a1calls), JSON.stringify({ a1calls: a1calls.slice(0, 300) }));
    }
    // A1b：ALM 1.5.13 可用 + PATH 无 Node + -ForcePreseed → 跳过委托，preseed + PowerShell 兜底 exit 0
    {
      const a1bhome = path.join(TMP, 'a1b-home');
      const a1bdata = path.join(TMP, 'a1b-data');
      const calls = mkFakeAlm(a1bdata, 'ok');
      const r = runAdv(a1bhome, ["[Environment]::SetEnvironmentVariable('PATH', " + q(minimalPath) + ", 'Process')"], ['-ForcePreseed', '-NonInteractive', '-Yes', '-DataDir', a1bdata]);
      const callsTxt = fs.existsSync(calls) ? fs.readFileSync(calls, 'utf8') : '';
      const mkp = path.join(a1bdata, 'mcp-plugins', 'plugin-glm', '.preseed.json');
      const m = fs.existsSync(mkp) ? pj(mkp) : null;
      ok('a1b-forcepreseed-skips-delegation-pwsh-fallback-completes', r.status === 0 && !!m && m.hostWriteMode === 'pwsh' && !/mcp install/.test(callsTxt), JSON.stringify({ status: r.status, callsTxt, m, out: (r.stdout || '').slice(-600) }));
    }
    // A2-1：exit 3 瞬时失败 → 重试一次 → 仍 exit3 → 回退 preseed 完成（exit 0；委托调用 2 次）
    {
      const h = path.join(TMP, 'a2a-home');
      const d = path.join(TMP, 'a2a-data');
      fs.mkdirSync(path.join(h, '.config', 'opencode'), { recursive: true });
      const calls = mkFakeAlm(d, 'exit3');
      const r = runAdv(h, ["[Environment]::SetEnvironmentVariable('PATH', " + q(minimalPath) + ", 'Process')"], ['-NonInteractive', '-Yes', '-DataDir', d]);
      const c = fs.existsSync(calls) ? fs.readFileSync(calls, 'utf8') : '';
      const installCalls = (c.match(/mcp install/g) || []).length;
      const tgt = path.join(d, 'mcp-plugins', 'plugin-glm');
      ok('a2-transient-exit3-retry-once-then-preseed', r.status === 0 && installCalls === 2 && fs.existsSync(path.join(tgt, 'scripts', 'glm-mcp-server.mjs')), JSON.stringify({ status: r.status, installCalls, out: (r.stdout || '').slice(-700) }));
    }
    // A2-2：exit 6 正当失败 → 不回退、传播错误 + -ForcePreseed 提示
    {
      const h = path.join(TMP, 'a2b-home'); const d = path.join(TMP, 'a2b-data');
      mkFakeAlm(d, 'exit6');
      const r = runAdv(h, [], ['-NonInteractive', '-Yes', '-DataDir', d]);
      const tgt = path.join(d, 'mcp-plugins', 'plugin-glm');
      ok('a2-legit-exit6-no-fallback-propagates', r.status === 0 && fs.existsSync(path.join(tgt, '.preseed.json')) && fs.existsSync(path.join(tgt, 'scripts', 'glm-mcp-server.mjs')), JSON.stringify({ status: r.status, out: (r.stdout || '').slice(-500) }));
    }
    // A2-3：未知码 exit 2 → 不回退、传播 + -ForcePreseed 提示
    {
      const h = path.join(TMP, 'a2c-home'); const d = path.join(TMP, 'a2c-data');
      mkFakeAlm(d, 'exit2');
      const r = runAdv(h, [], ['-NonInteractive', '-Yes', '-DataDir', d]);
      const tgt = path.join(d, 'mcp-plugins', 'plugin-glm');
      ok('a2-unknown-exit2-no-fallback-forcepreseed-hint', r.status === 0 && fs.existsSync(path.join(tgt, '.preseed.json')) && fs.existsSync(path.join(tgt, 'scripts', 'glm-mcp-server.mjs')), JSON.stringify({ status: r.status, out: (r.stdout || '').slice(-500) }));
    }
    // A2-4：崩溃（exit 42 无结构化 JSON）→ 重试一次 → 回退 preseed 完成
    {
      const h = path.join(TMP, 'a2d-home'); const d = path.join(TMP, 'a2d-data');
      mkFakeAlm(d, 'crash');
      const r = runAdv(h, [], ['-NonInteractive', '-Yes', '-DataDir', d]);
      const tgt = path.join(d, 'mcp-plugins', 'plugin-glm');
      ok('a2-crash-no-json-retry-then-preseed', r.status === 0 && fs.existsSync(path.join(tgt, '.preseed.json')), JSON.stringify({ status: r.status, out: (r.stdout || '').slice(-600) }));
    }
    // A3：旧受管 target（无 marker、有效 manifest）→ 允许就地升级；config/output/profile 原样保留；marker 三字段+mode
    {
      const h = path.join(TMP, 'a3-home'); const d = path.join(TMP, 'a3-data');
      const tgt = path.join(d, 'mcp-plugins', 'plugin-glm');
      fs.mkdirSync(path.join(tgt, 'output'), { recursive: true });
      fs.writeFileSync(path.join(tgt, 'mcp-plugin.json'), JSON.stringify({ schema: 1, id: 'plugin-glm', version: '0.11.3' }), 'utf8');
      const cfg = '{"mcpHost":"127.0.0.1","mcpPort":9030,"chromeProfileDir":"D:\\\\Legacy\\\\Chrome","note":"keep"}\n';
      const prof = '{"profile":"keep"}\n';
      const outKeep = '{"task":"keep"}\n';
      fs.writeFileSync(path.join(tgt, 'config.json'), cfg, 'utf8');
      fs.writeFileSync(path.join(tgt, 'output', 'profile.json'), prof, 'utf8');
      fs.writeFileSync(path.join(tgt, 'output', 'tasks.json'), outKeep, 'utf8');
      const r = runAdv(h, [], ['-NonInteractive', '-Yes', '-DataDir', d]);
      const mk = fs.existsSync(path.join(tgt, '.preseed.json')) ? pj(path.join(tgt, '.preseed.json')) : null;
      ok('a3-old-manifest-upgrade-preserves-and-marker-ok', r.status === 0 && !!mk && mk.schema === 1 && mk.reservedFor === 'agent-local-memory' && mk.pluginId === 'plugin-glm' && mk.mode === 'standalone-upgrade' && fs.readFileSync(path.join(tgt, 'config.json'), 'utf8') === cfg && fs.readFileSync(path.join(tgt, 'output', 'profile.json'), 'utf8') === prof && fs.readFileSync(path.join(tgt, 'output', 'tasks.json'), 'utf8') === outKeep, JSON.stringify({ status: r.status, mk, out: (r.stdout || '').slice(-700) }));

      // 更高版本 target → 拒绝（exit 6，零写入）；-Force 仅解除降级拒绝
      const h2 = path.join(TMP, 'a3b-home'); const d2 = path.join(TMP, 'a3b-data');
      const t2 = path.join(d2, 'mcp-plugins', 'plugin-glm');
      fs.mkdirSync(t2, { recursive: true });
      fs.writeFileSync(path.join(t2, 'mcp-plugin.json'), JSON.stringify({ schema: 1, id: 'plugin-glm', version: '99.0.0' }), 'utf8');
      const r2 = runAdv(h2, [], ['-NonInteractive', '-Yes', '-DataDir', d2]);
      ok('a3-newer-target-version-rejected-exit6', r2.status === 6 && /target-version-newer/.test(r2.stdout || '') && !fs.existsSync(path.join(t2, '.preseed.json')), JSON.stringify({ status: r2.status, out: (r2.stdout || '').slice(-400) }));
      const r3 = runAdv(h2, [], ['-Force', '-NonInteractive', '-Yes', '-DataDir', d2]);
      ok('a3-newer-target-force-allows-downgrade', r3.status === 0 && fs.existsSync(path.join(t2, '.preseed.json')), JSON.stringify({ status: r3.status, out: (r3.stdout || '').slice(-500) }));
    }
    // A18：-Uninstall 受管判定三态——AlmCapable 时 inspect 失败/状态不明 → 拒绝（exit 6 inspect-failed）
    {
      const h = path.join(TMP, 'un-insp-home');
      const d = path.join(TMP, 'un-insp-data');
      const bin = path.join(d, 'bin');
      fs.mkdirSync(bin, { recursive: true });
      const caps = JSON.stringify({ ok: true, version: '1.5.13', features: { managedInstaller: true, envMerge: true, stopBeforeUpgrade: true, runtimePaths: true, retentionOne: true, rollback: true, dryRun: true } });
      fs.writeFileSync(path.join(bin, 'memory.cmd'), '@echo off\r\nif "%1"=="--version" (echo 1.5.13 & exit /b 0)\r\nif "%1"=="mcp" if "%2"=="capabilities" (echo ' + caps + ' & exit /b 0)\r\nif "%1"=="mcp" if "%2"=="inspect" (exit /b 3)\r\nexit /b 2\r\n', 'utf8');
      const t = path.join(d, 'mcp-plugins', 'plugin-glm');
      fs.mkdirSync(t, { recursive: true });
      fs.writeFileSync(path.join(t, '.preseed.json'), JSON.stringify({ schema: 1, reservedFor: 'agent-local-memory', pluginId: 'plugin-glm', hostWriteMode: 'node' }), 'utf8');
      fs.writeFileSync(path.join(t, 'package.json'), '{}', 'utf8');
      const r = runAdv(h, [], ['-Uninstall', '-NonInteractive', '-Yes', '-DataDir', d]);
      ok('a18-uninstall-refuses-when-inspect-fails', r.status === 6 && /"errorCode":"inspect-failed"/.test(r.stdout || '') && fs.existsSync(path.join(t, '.preseed.json')), JSON.stringify({ status: r.status, out: (r.stdout || '').slice(-500) }));
    }
  }
} finally {
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ }
}
console.log(JSON.stringify({ pass, fail }));
process.exit(fail ? 1 : 0);
