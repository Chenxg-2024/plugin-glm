// 0.8.10-fixed-v4 profile 分离回归：默认 C、运行时 D 持久化、config 迁移、PS 解析链。
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { defaultProfileDir, resolveProfile, ensureProfile, setProfile } from './lib/profile.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TMP = path.join(ROOT, 'output', 'tmp', 'test-profile-' + process.pid);
fs.mkdirSync(TMP, { recursive: true });
let pass = 0;
let fail = 0;
const ok = (name, cond, extra = '') => {
  if (cond) { pass++; console.log('PASS', name); }
  else { fail++; console.log('FAIL', name, extra); }
};
const mkdir = (p) => fs.mkdirSync(p, { recursive: true });
const writeJson = (p, obj) => { mkdir(path.dirname(p)); fs.writeFileSync(p, JSON.stringify(obj, null, 2), 'utf8'); };
const readJson = (p) => JSON.parse(fs.readFileSync(p, 'utf8'));

const expectedDefault = path.join(os.homedir(), 'chrome-profile');
ok('default-profile-home', path.resolve(defaultProfileDir()) === path.resolve(expectedDefault), defaultProfileDir());
ok('config-example-empty', readJson(path.join(ROOT, 'config.example.json')).chromeProfileDir === '', 'config.example.json should be empty');

// 1) config-only 升级：无 profile.json，config.chromeProfileDir 必须迁移，不得写 C 默认。
const rootA = path.join(TMP, 'root-a');
const cfgProfile = path.join(TMP, 'profile-from-config');
writeJson(path.join(rootA, 'config.json'), { chromeProfileDir: cfgProfile });
const ensuredA = ensureProfile({ root: rootA });
ok('ensure-config-migrated', path.resolve(ensuredA.profileDir) === path.resolve(cfgProfile), JSON.stringify(ensuredA));
ok('ensure-config-migrated-file', path.resolve(readJson(path.join(rootA, 'output', 'profile.json')).profileDir) === path.resolve(cfgProfile), 'profile.json mismatch');

// 2) 已有 profile.json 不得被 ensure/install 覆盖。
const rootB = path.join(TMP, 'root-b');
const existingProfile = path.join(TMP, 'profile-existing');
const configProfileB = path.join(TMP, 'profile-config-b');
writeJson(path.join(rootB, 'output', 'profile.json'), { profileDir: existingProfile, source: 'custom' });
writeJson(path.join(rootB, 'config.json'), { chromeProfileDir: configProfileB });
const ensuredB = ensureProfile({ root: rootB });
ok('ensure-existing-kept', path.resolve(ensuredB.profileDir) === path.resolve(existingProfile), JSON.stringify(ensuredB));
ok('ensure-existing-file-kept', path.resolve(readJson(path.join(rootB, 'output', 'profile.json')).profileDir) === path.resolve(existingProfile), 'profile.json overwritten');

// 3) 解析优先级：profile.json > config.json > default。
const resolvedB = resolveProfile({ root: rootB });
ok('resolve-profile-first', path.resolve(resolvedB.profileDir) === path.resolve(existingProfile), JSON.stringify(resolvedB));
const rootC = path.join(TMP, 'root-c');
writeJson(path.join(rootC, 'config.json'), { chromeProfileDir: cfgProfile });
const resolvedC = resolveProfile({ root: rootC });
ok('resolve-config-second', path.resolve(resolvedC.profileDir) === path.resolve(cfgProfile) && resolvedC.resolvedFrom === 'config', JSON.stringify(resolvedC));
const rootD = path.join(TMP, 'root-d');
mkdir(rootD);
const resolvedD = resolveProfile({ root: rootD });
ok('resolve-default-last', path.resolve(resolvedD.profileDir) === path.resolve(expectedDefault) && resolvedD.resolvedFrom === 'default', JSON.stringify(resolvedD));

// 4) setProfile 持久化：写入 profile.json，之后 resolve 按它执行。
const rootE = path.join(TMP, 'root-e');
mkdir(rootE);
const setDir = path.join(TMP, 'profile-set');
const setInfo = setProfile(setDir, { root: rootE });
ok('set-persisted', path.resolve(readJson(path.join(rootE, 'output', 'profile.json')).profileDir) === path.resolve(setDir), JSON.stringify(setInfo));
ok('set-source-custom', setInfo.source === 'custom', JSON.stringify(setInfo));
ok('set-empty-warning', setInfo.profileLooksEmpty === true && /空 profile/.test(String(setInfo.warning || '')), JSON.stringify(setInfo));
const populated = path.join(TMP, 'profile-populated');
mkdir(populated);
fs.writeFileSync(path.join(populated, 'Local State'), '{}', 'utf8');
const populatedInfo = setProfile(populated, { root: path.join(TMP, 'root-f') });
ok('set-populated-no-warning', populatedInfo.profileLooksEmpty === false, JSON.stringify(populatedInfo));

// 6) 运行时代码/脚本不得再写死本机 D 盘 profile 路径。
const hardcoded = [];
function walk(dir) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, ent.name);
    if (ent.isDirectory()) walk(p);
    else if (/\.(mjs|ps1|bat)$/i.test(ent.name)) {
      const txt = fs.readFileSync(p, 'utf8');
      if (/D:\\chrome-[a-z-]+/i.test(txt)) hardcoded.push(path.relative(ROOT, p));
    }
  }
}
walk(path.join(ROOT, 'scripts'));
ok('no-hardcoded-d-profile', hardcoded.length === 0, hardcoded.join(', '));

// 5) PowerShell 解析链：默认值 + profile.json/config 优先级（powershell.exe 与 pwsh 可用时各测一次）。
const psHelper = path.join(ROOT, 'scripts', 'lib', 'profile-default.ps1');
const psScript = `. '${psHelper}'; Get-DefaultChromeProfileDir; Resolve-ChromeProfileDir -Root '${rootB}'`;
function runPs(exe) {
  const r = spawnSync(exe, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', psScript], { encoding: 'utf8' });
  if (r.error && r.error.code === 'ENOENT') return null;
  if (r.status !== 0) return { error: (r.stderr || r.stdout || '').trim(), status: r.status };
  return { lines: String(r.stdout).trim().split(/\r?\n/).map((x) => x.trim()).filter(Boolean) };
}
const ps51 = runPs('powershell.exe');
ok('ps51-default', !!ps51 && ps51.lines && path.resolve(ps51.lines[0]).toLowerCase() === path.resolve(expectedDefault).toLowerCase(), JSON.stringify(ps51));
ok('ps51-resolve-profile', !!ps51 && ps51.lines && path.resolve(ps51.lines[1]).toLowerCase() === path.resolve(existingProfile).toLowerCase(), JSON.stringify(ps51));
const pwsh = runPs('pwsh');
if (pwsh === null) {
  console.log('SKIP pwsh (not installed)');
} else {
  ok('pwsh-default', !!pwsh.lines && path.resolve(pwsh.lines[0]).toLowerCase() === path.resolve(expectedDefault).toLowerCase(), JSON.stringify(pwsh));
  ok('pwsh-resolve-profile', !!pwsh.lines && path.resolve(pwsh.lines[1]).toLowerCase() === path.resolve(existingProfile).toLowerCase(), JSON.stringify(pwsh));
}

console.log(JSON.stringify({ pass, fail }));
try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ }
process.exitCode = fail ? 1 : 0;
