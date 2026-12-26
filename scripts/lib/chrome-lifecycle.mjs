// 0.10.1 Chrome 生命周期统一入口：ensureChromeForWork（按端口单飞）、keepalive、/health.chrome。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getVersion } from './cdp.mjs';
import { ensureChromeReady, profileDir } from './heal.mjs';
import { readGuardState } from './chrome-guard.mjs';
import { readTasks, rearmTaskRecovery } from './task-store.mjs';
import { recoveryClass } from './auto-recovery.mjs';
import { computeFlapping, recordRestartHistory } from './scheduler-resilience.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const CONFIG_FILE = path.join(ROOT, 'config.json');
const inflight = new Map();
let keepaliveTimer = null;
const state = {
  ensureCount: 0,
  lastEnsureAt: '',
  lastError: '',
  lastResult: '',
  lastReason: '',
  quickExits: [],
  pausedUntil: 0,
  keepaliveRuns: 0,
  keepaliveSkips: 0,
  lastKeepaliveAt: '',
  lastStartedAt: 0,
  lastGeneration: 0,
  wasReachable: null,
  lastLoginState: '',
  restartHistory: [],
  lastRestartAt: 0,
  lastFlappingAuditAt: 0,
};

export function noteChromeLoginState(loginState) {
  state.lastLoginState = String(loginState || '');
}

// Chrome 新代际（外部状态变化）→ 重置 chrome 类 blocked 任务的 autoRecovery totalCount/count（P1-2）。
async function rearmChromeBlockedForNewGeneration(gen, force = false) {
  const g = Number(gen) || 0;
  if (!g) return 0;
  const changed = g !== state.lastGeneration;
  const firstSeen = !state.lastGeneration;
  state.lastGeneration = g;
  if (!changed && !(firstSeen && force)) return 0;
  if (firstSeen && !force) return 0;
  let n = 0;
  try {
    const tasks = readTasks().tasks || {};
    for (const [id, t] of Object.entries(tasks)) {
      if (!t || String(t.status || '') !== 'blocked') continue;
      const effErr = String(t.errorCode || '') === 'recovery-flapping' ? String(t.flappingFrom || '') : String(t.errorCode || t.reason || '');
      if (recoveryClass(effErr) !== 'chrome') continue;
      const out = await rearmTaskRecovery(id, { external: true });
      if (out) n++;
    }
  } catch { /* ignore */ }
  return n;
}

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

function readConfig() {
  try { return JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8').replace(/^\uFEFF/, '')); } catch { return {}; }
}

export async function cdpReachable() {
  try {
    const v = await getVersion();
    return !!(v && v.Browser);
  } catch { return false; }
}

export function ensureChromeForWork(reason = 'work') {
  const cfg = readConfig();
  const port = Number(cfg.cdpPort) || 9024;
  const key = 'port:' + port;
  if (inflight.has(key)) return inflight.get(key);
  const p = (async () => {
    state.ensureCount++;
    state.lastEnsureAt = new Date().toISOString();
    state.lastReason = String(reason || '');
    try {
      if (await cdpReachable()) {
        state.lastResult = 'reuse';
        state.lastError = '';
        state.wasReachable = true;
        const g = readGuardState();
        const gen = Number(g && g.generation) || 0;
        await rearmChromeBlockedForNewGeneration(gen, false);
        return { ok: true, reused: true, started: false, generation: gen, pid: Number(g && (g.chromePid || g.pid)) || 0 };
      }
      if (cfg.autoStart === false) {
        state.lastResult = 'refused';
        state.lastError = 'chrome-unavailable(autoStart=false)';
        return { ok: false, errorCode: 'chrome-unavailable', retryAfterSec: 5, detail: 'autoStart=false，不自动拉起 Chrome' };
      }
      let r = null;
      try { r = await ensureChromeReady(); }
      catch (e) {
        const msg = String((e && e.message) || e || '');
        state.lastResult = 'failed';
        state.lastError = msg.slice(0, 200);
        const code = /refused|拒绝|foreign|占用|port .*in use|listener/i.test(msg) ? 'chrome-port-foreign' : 'chrome-start-failed';
        return { ok: false, errorCode: code, retryAfterSec: 5, detail: msg.slice(0, 200) };
      }
      const startedAt = Date.now();
      for (let i = 0; i < 16; i++) {
        if (await cdpReachable()) {
          state.lastResult = 'started';
          state.lastError = '';
          state.lastStartedAt = Date.now();
          state.lastRestartAt = state.lastStartedAt;
          state.restartHistory = recordRestartHistory(state.restartHistory, state.lastStartedAt, 600000);
          state.wasReachable = true;
          const g = readGuardState();
          const gen = Number((g && g.generation) || (r && r.generation)) || 0;
          await rearmChromeBlockedForNewGeneration(gen || (state.lastGeneration + 1), true);
          try { const bs = await import('./blank-tab-sweep.mjs'); await bs.sweepBlankTabs({ graceSec: 0, reason: 'chrome-start', keepAtLeastOneTab: true }); } catch { /* ignore */ }
          return { ok: true, reused: false, started: true, generation: gen, pid: Number(g && (g.chromePid || g.pid)) || 0 };
        }
        if (Date.now() - startedAt > 15000) break;
        await sleep(1000);
      }
      state.lastResult = 'failed';
      state.lastError = 'cdp-timeout after ensure';
      return { ok: false, errorCode: 'cdp-timeout', retryAfterSec: 5, detail: 'ensureChromeReady 后 15s CDP 仍不可达' };
    } finally {
      inflight.delete(key);
    }
  })();
  inflight.set(key, p);
  return p;
}

function hasChromeDemand() {
  try {
    const tasks = readTasks().tasks || {};
    const chromeCodes = new Set(['chrome-unavailable', 'chrome-start-failed', 'cdp-timeout', 'chrome-port-foreign', 'cdp-down']);
    for (const t of Object.values(tasks)) {
      if (!t) continue;
      const st = String(t.status || '');
      if (st === 'queued' || st === 'running') return true;
      if (st === 'blocked') {
        const ph = String(t.phase || '');
        if (ph === 'blocked_login' || ph === 'blocked_model') return true;
        if (ph === 'blocked_runtime' && (chromeCodes.has(String(t.errorCode || '')) || chromeCodes.has(String(t.reason || '')))) return true;
      }
    }
  } catch { /* ignore */ }
  return false;
}

export async function chromeKeepaliveTick({ now = Date.now(), force = false } = {}) {
  state.lastKeepaliveAt = new Date(now).toISOString();
  if (!force && !hasChromeDemand()) { state.keepaliveSkips++; return { action: 'skip-no-demand' }; }
  if (now < state.pausedUntil) { state.keepaliveSkips++; return { action: 'paused', pausedUntil: new Date(state.pausedUntil).toISOString() }; }
  if (await cdpReachable()) { state.wasReachable = true; state.keepaliveSkips++; return { action: 'reachable' }; }
  // 设计口径：仅统计“拉起后 60s 内退出”的快退事件；10 分钟内 ≥3 次 → 暂停自动拉起 10 分钟。
  if (state.wasReachable !== false) {
    if (state.lastResult === 'started' && state.lastStartedAt && now - state.lastStartedAt <= 60000) {
      state.quickExits = state.quickExits.filter((t) => now - t <= 10 * 60 * 1000);
      state.quickExits.push(now);
      if (state.quickExits.length >= 3) {
        state.pausedUntil = now + 10 * 60 * 1000;
        state.lastError = 'chrome-keepalive-paused: 60s 内快退 ≥3 次/10 分钟，暂停自动拉起 10 分钟';
      }
    } else {
      state.quickExits = state.quickExits.filter((t) => now - t <= 10 * 60 * 1000);
    }
    state.wasReachable = false;
  }
  if (now < state.pausedUntil) { state.keepaliveSkips++; return { action: 'paused', pausedUntil: new Date(state.pausedUntil).toISOString() }; }
  state.keepaliveRuns++;
  const r = await ensureChromeForWork('keepalive');
  if (!r.ok) {
    state.lastError = String(r.detail || r.errorCode || 'ensure-failed').slice(0, 200);
    return { action: 'ensure-failed', errorCode: r.errorCode || '', pausedUntil: state.pausedUntil ? new Date(state.pausedUntil).toISOString() : '' };
  }
  return { action: r.started ? 'started' : 'reused' };
}

export function startChromeKeepalive({ intervalSec = 20, tick = null } = {}) {
  if (keepaliveTimer) return keepaliveTimer;
  const ms = Math.max(5, Number(intervalSec) || 20) * 1000;
  keepaliveTimer = setInterval(() => {
    try { Promise.resolve(typeof tick === 'function' ? tick() : chromeKeepaliveTick()).catch(() => {}); } catch { /* ignore */ }
  }, ms);
  if (keepaliveTimer.unref) keepaliveTimer.unref();
  return keepaliveTimer;
}

export function stopChromeKeepalive() {
  if (keepaliveTimer) { try { clearInterval(keepaliveTimer); } catch { /* ignore */ } keepaliveTimer = null; }
}

export function chromeHealth() {
  const g = readGuardState();
  const cfg = readConfig();
  return {
    reachable: false, // overwritten by async chromeHealthLive when needed
    pid: Number(g && (g.chromePid || g.pid)) || 0,
    profile: (() => { try { return profileDir(); } catch { return String(cfg.profileDir || cfg.chromeProfile || ''); } })(),
    generation: Number(g && g.generation) || 0,
    lastEnsureAt: state.lastEnsureAt,
    lastError: state.lastError,
    ensureCount: state.ensureCount,
    lastResult: state.lastResult,
    loginState: state.lastLoginState || '',
    keepaliveRuns: state.keepaliveRuns,
    keepaliveSkips: state.keepaliveSkips,
    pausedUntil: state.pausedUntil ? new Date(state.pausedUntil).toISOString() : '',
    recentRestarts: (() => { const f = computeFlapping(state.restartHistory, Date.now()); return f.recent.map((t) => new Date(t).toISOString()); })(),
    flapping: computeFlapping(state.restartHistory, Date.now()).flapping,
    lastRestartAt: state.lastRestartAt ? new Date(state.lastRestartAt).toISOString() : '',
  };
}

export async function chromeHealthLive() {
  const base = chromeHealth();
  base.reachable = await cdpReachable();
  return base;
}

export function configureChromeLifecycleTest(overrides = {}) {
  if (overrides.pausedUntil !== undefined) state.pausedUntil = Number(overrides.pausedUntil) || 0;
  if (overrides.quickExits !== undefined) state.quickExits = Array.isArray(overrides.quickExits) ? overrides.quickExits.slice() : [];
  if (overrides.reset) {
    state.ensureCount = 0; state.lastEnsureAt = ''; state.lastError = ''; state.lastResult = '';
    state.quickExits = []; state.pausedUntil = 0; state.keepaliveRuns = 0; state.keepaliveSkips = 0;
    state.lastStartedAt = 0; state.lastGeneration = 0; state.wasReachable = null; state.lastLoginState = '';
    state.restartHistory = []; state.lastRestartAt = 0; state.lastFlappingAuditAt = 0;
    inflight.clear();
  }
}
