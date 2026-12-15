// profile 解析：CLI > profile.json > config.json（仅首次迁移）> 默认 用户目录\chrome-profile（C 盘；D 盘需显式指定并保存）
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(HERE, '..', '..');

function computeDefaultProfile() {
  return normalizeDir(path.join(os.homedir(), 'chrome-profile'));
}
const DEFAULT_PROFILE = computeDefaultProfile();

function profileFile(root) {
  return path.join(root, 'output', 'profile.json');
}

function configFile(root) {
  return path.join(root, 'config.json');
}

function readJson(file) {
  try {
    if (!fs.existsSync(file)) return null;
    return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  } catch {
    return null;
  }
}

function normalizeDir(dir) {
  return path.resolve(String(dir).trim()).replace(/[\\/]+$/, '');
}

function isDiskRoot(dir) {
  const resolved = path.resolve(dir);
  return path.dirname(resolved) === resolved;
}

function isSystemDir(dir) {
  const d = normalizeDir(dir).toLowerCase();
  const blocked = [
    'c:\\windows',
    'c:\\program files',
    'c:\\program files (x86)',
    'c:\\programdata',
  ];
  return blocked.some((b) => d === b || d.startsWith(b + '\\'));
}

export function profileFilePath(root = PROJECT_ROOT) {
  return profileFile(root);
}

export function defaultProfileDir() {
  return normalizeDir(DEFAULT_PROFILE);
}

export function readProfileFile(root = PROJECT_ROOT) {
  const file = profileFile(root);
  if (!fs.existsSync(file)) return null;
  try {
    const obj = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
    if (!obj || typeof obj.profileDir !== 'string' || !obj.profileDir.trim()) {
      return { profileDir: '', source: '', warning: 'profile.json 缺少有效 profileDir' };
    }
    return obj;
  } catch {
    return { profileDir: '', source: '', warning: 'profile.json 无法解析' };
  }
}

export function readConfig(root = PROJECT_ROOT) {
  return readJson(configFile(root)) || {};
}

export function writeProfileFile(root, dir, source = 'custom') {
  const obj = {
    profileDir: normalizeDir(dir),
    source,
    updatedAt: new Date().toISOString(),
  };
  const file = profileFile(root);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(obj, null, 2) + '\n', 'utf8');
  return obj;
}

export function resolveProfile({ cliDir = '', root = PROJECT_ROOT, defaultProfile = DEFAULT_PROFILE } = {}) {
  const file = profileFile(root);

  if (cliDir && String(cliDir).trim()) {
    return {
      profileDir: normalizeDir(cliDir),
      source: 'cli',
      resolvedFrom: 'cli',
      profileFile: file,
      configValue: '',
      warning: '',
    };
  }

  const profile = readProfileFile(root);
  if (profile && profile.profileDir) {
    return {
      profileDir: normalizeDir(profile.profileDir),
      source: profile.source || 'profile',
      resolvedFrom: 'profile',
      profileFile: file,
      configValue: '',
      warning: '',
    };
  }

  const cfg = readConfig(root);
  const configValue = cfg.chromeProfileDir ? String(cfg.chromeProfileDir).trim() : '';
  if (configValue) {
    return {
      profileDir: normalizeDir(configValue),
      source: 'migrated',
      resolvedFrom: 'config',
      profileFile: file,
      configValue,
      warning: profile && profile.warning ? profile.warning : '',
    };
  }

  return {
    profileDir: normalizeDir(defaultProfile),
    source: 'default',
    resolvedFrom: 'default',
    profileFile: file,
    configValue: '',
    warning: profile && profile.warning ? profile.warning : '',
  };
}

export function ensureProfile(opts = {}) {
  const root = opts.root || PROJECT_ROOT;
  const info = resolveProfile({ ...opts, root });
  const existed = fs.existsSync(profileFile(root));
  if (!existed && (info.source === 'migrated' || info.source === 'default')) {
    writeProfileFile(root, info.profileDir, info.source);
  }
  fs.mkdirSync(info.profileDir, { recursive: true });
  return { ...info, created: !existed };
}

export function setProfile(dir, opts = {}) {
  const root = opts.root || PROJECT_ROOT;
  if (!dir || !String(dir).trim()) throw new Error('profile 路径不能为空');
  const normalized = normalizeDir(dir);
  if (isDiskRoot(normalized)) throw new Error('profile 路径不能是磁盘根目录');
  if (isSystemDir(normalized)) throw new Error('profile 路径不能是系统目录');
  if (fs.existsSync(normalized) && !fs.statSync(normalized).isDirectory()) {
    throw new Error('profile 路径已存在且不是目录：' + normalized);
  }
  fs.mkdirSync(normalized, { recursive: true });
  const looksEmpty = !fs.existsSync(path.join(normalized, 'Local State')) && !fs.existsSync(path.join(normalized, 'Default'));
  writeProfileFile(root, normalized, opts.source || 'custom');
  const info = resolveProfile({ root, defaultProfile: opts.defaultProfile || DEFAULT_PROFILE });
  return {
    ...info,
    profileLooksEmpty: looksEmpty,
    warning: looksEmpty ? 'profile 目录缺少 Local State/Default，可能是空 profile；Chrome 会新建登录态' : '',
  };
}

export function resetProfile(opts = {}) {
  const root = opts.root || PROJECT_ROOT;
  try {
    const file = profileFile(root);
    if (fs.existsSync(file)) fs.unlinkSync(file);
  } catch { /* 忽略删除失败 */ }
  return { ...resolveProfile({ root, defaultProfile: opts.defaultProfile || DEFAULT_PROFILE }), reset: true };
}
