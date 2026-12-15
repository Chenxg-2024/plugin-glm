// Chrome 自愈：正常关闭自动拉起；进程在但 CDP 不通/崩溃不拉起；冷却与熔断
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { getVersion } from './cdp.mjs';
import { resolveProfile } from './profile.mjs';
import { ensureSingleChrome, clearChromePaused, readGuardState } from './chrome-guard.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');
const CONFIG_FILE = path.join(ROOT, 'config.json');
const HEAL_FILE = path.join(ROOT, 'output', 'heal-state.json');

function readConfig() {
  try { return JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8').replace(/^\uFEFF/, '')); } catch { return {}; }
}

function readHeal() {
  try { return JSON.parse(fs.readFileSync(HEAL_FILE, 'utf8').replace(/^\uFEFF/, '')); } catch { return {}; }
}

function writeHeal(obj) {
  try {
    fs.mkdirSync(path.dirname(HEAL_FILE), { recursive: true });
    fs.writeFileSync(HEAL_FILE, JSON.stringify(obj, null, 2) + '\n', 'utf8');
  } catch { /* 忽略 */ }
}

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

export function profileDir() {
  return resolveProfile().profileDir;
}

function runPowerShell(args, timeoutMs = 60000) {
  return new Promise((resolve, reject) => {
    execFile('powershell.exe', args, { timeout: timeoutMs, windowsHide: true, maxBuffer: 4 * 1024 * 1024 }, (err, stdout) => {
      if (err) reject(err);
      else resolve(String(stdout || ''));
    });
  });
}

async function cdpReachable() {
  try {
    const v = await getVersion();
    return !!(v && v.Browser);
  } catch { return false; }
}

async function chromeProcessExists(cfg) {
  const chromePs = path.join(ROOT, 'scripts', 'lib', 'chrome.ps1');
  const args = [
    '-NoProfile', '-ExecutionPolicy', 'Bypass',
    '-File', chromePs,
    '-Action', 'status',
    '-Port', String(cfg.cdpPort || 9024),
    '-ProfileDir', profileDir(),
  ];
  try {
    const out = await runPowerShell(args, 20000);
    const obj = JSON.parse(out);
    return Array.isArray(obj.instances) && obj.instances.length > 0;
  } catch { return false; }
}

export async function ensureChromeReady() {
  clearChromePaused();   // 需要 Chrome 的工具/显式 ensure：解除 force stop 的 paused
  // 快速路径：CDP 已通 → 复用；只做轻量 adopt 检查，不 spawn guard CLI。
  if (await cdpReachable()) {
    const g = readGuardState();
    try {
      if (g.generation) {
        const { adoptStartupPage } = await import('./tab-registry.mjs');
        await adoptStartupPage(g.generation, g.startupTargetIds);
      }
    } catch { /* adopt 失败不阻断复用 */ }
    return { ok: true, action: 'reuse', generation: g.generation };
  }

  const cfg = readConfig();
  if (cfg.autoStart === false) {
    throw new Error('Chrome CDP 不可达（autoStart=false）；请运行 start.bat -visible');
  }
  const r = await ensureSingleChrome();
  if (r && r.action === 'refused') {
    throw new Error('Chrome 启动被拒绝：' + (r.reason || 'unknown'));
  }
  if (r && (r.action === 'started' || r.action === 'reuse')) {
    try {
      const { adoptStartupPage } = await import('./tab-registry.mjs');
      await adoptStartupPage(r.generation, r.startupTargetIds);
    } catch { /* adopt 失败由 watchdog 兜底 */ }
  }
  return { ok: true, ...(r || {}) };
}

export function healState() {
  return readHeal();
}

export function resetHeal() {
  const state = { lastAttemptAt: null, failures: 0, fused: false, lastReason: 'manual-reset' };
  writeHeal(state);
  return state;
}
