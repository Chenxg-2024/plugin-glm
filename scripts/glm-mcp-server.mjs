// 单一 MCP 服务（Streamable HTTP）：127.0.0.1:9030/mcp
// 固定端口 9030，后续版本不得变更。
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { log } from './lib/server-log.mjs';
import { acquireLock, releaseLock, lockInfo } from './lib/server-lock.mjs';
import { readBody } from './lib/http-body.mjs';
import { sendJson, parseError } from './lib/http-response.mjs';
import { makeRpcHandler } from './lib/mcp-rpc-handler.mjs';
import { listAgents, reclaimTabs, adoptRecordedTabs, migrateSharedCids } from './lib/agent-sessions.mjs';
import { readGuardState } from './lib/chrome-guard.mjs';
import { adoptStartupPage } from './lib/tab-registry.mjs';
import { recoverInterruptedTasks, readTasks, healTaskStorageLockOnStartup } from './lib/task-store.mjs';
import { taskGateStats, resumeOrphanedTasks, resumeDoneApplies, reconcileTaskDelivery, patrolTasksAndSessions, localTaskIds, launchRecordedTask, probeBlockedTasksForScheduler } from './lib/server-tools.mjs';
import { dropPendingAllocations } from './lib/agent-sessions.mjs';
import { startWatchdog, stopWatchdog } from './lib/idle-watchdog.mjs';
import { checkLocalRequest } from './lib/local-origin.mjs';
import { sumLogBytes } from './lib/log-rotate.mjs';
import { startSchedulerLoop, stopSchedulerLoop, schedulerHealth } from './lib/task-scheduler.mjs';
import { diagnosticsBytes, healDiagnosticsLockOnStartup } from './lib/task-diagnostics.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const HOST = '127.0.0.1';
const PORT = 9030;

function argValue(name) {
  const i = process.argv.indexOf(name);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : '';
}

const ownerPidRaw = Number(argValue('--owner-pid'));
const OWNER_PID = Number.isFinite(ownerPidRaw) && ownerPidRaw > 0 ? Math.floor(ownerPidRaw) : 0;
const OWNER_STARTED_AT = argValue('--owner-started-at');
const MODE = OWNER_PID > 0 ? 'bound' : 'detached';

function isAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

function normalizeOversizedLogs(dir, maxBytes = 2 * 1024 * 1024) {
  const normalized = [];
  try {
    for (const name of fs.readdirSync(dir)) {
      if (!/\.log(?:\.\d+)?$/i.test(name)) continue;
      const f = path.join(dir, name);
      try {
        const st = fs.statSync(f);
        if (st.isFile() && st.size > maxBytes) {
          fs.truncateSync(f, maxBytes);
          normalized.push(name + ':' + st.size + '->' + maxBytes);
        }
      } catch { /* ignore */ }
    }
  } catch { /* ignore */ }
  return normalized;
}

function readVersion() {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
    return String(pkg.version || '0.0.0');
  } catch { return '0.0.0'; }
}

const VERSION = readVersion();
const startedAt = Date.now();
let lastTickAt = startedAt;
let lastHeartbeatAt = startedAt;
let lastPatrolAt = 0;
let lastPatrol = null;
let schedulerRunning = false;
let startupMigrated = false;
let startupRecoveryPending = false;
let startupRecoveryError = '';
let startupRecoveryRetrying = false;
let lastStartupRecoveryTryAt = 0;
let schedulerLastError = '';
const SCHEDULER_INTERVAL_MS = 2000;
// 0.8.8：stdio 与 HTTP 只能有一个执行进程；stdio 锁存在且存活时 HTTP 拒绝启动。
try {
  const stdioLock = path.join(ROOT, 'output', 'mcp.lock');
  if (fs.existsSync(stdioLock)) {
    const old = JSON.parse(fs.readFileSync(stdioLock, 'utf8').replace(/^\uFEFF/, ''));
    if (old && old.pid) {
      let alive = false;
      try { process.kill(Number(old.pid), 0); alive = true; } catch { alive = false; }
      if (alive) {
        log('stdio MCP 已在运行 PID ' + old.pid + '，HTTP 实例退出');
        process.exit(2);
      }
    }
  }
} catch { /* ignore */ }
const handleRpc = makeRpcHandler({ version: VERSION, log });

// 0.8.10-fixed：MCP Streamable HTTP 的服务端通知通道（GET /mcp SSE）。
// 客户端建立长连接后，任务状态变化会推送 notifications/glm/task；同时发标准 notifications/message。
const sseClients = new Set();
function sseMaxClients() {
  try {
    const c = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8').replace(/^\uFEFF/, ''));
    return Math.min(256, Math.max(8, Math.floor(Number(c.sseMaxClients)) || 64));
  } catch { return 64; }
}
let sseSeq = 0;
function sseWrite(res, payload) {
  try {
    res.write('event: message\ndata: ' + JSON.stringify(payload) + '\n\n');
    return true;
  } catch {
    try { res.end(); } catch { /* ignore */ }
    sseClients.delete(res);
    return false;
  }
}
function broadcast(payload) {
  for (const res of sseClients) sseWrite(res, payload);
}
const lastTaskSig = new Map();
function broadcastTaskChanges() {
  let tasks = {};
  try { tasks = readTasks().tasks || {}; } catch { return; }
  for (const t of Object.values(tasks)) {
    if (!t || !t.taskId) continue;
    const sig = [t.status, t.phase, t.deliveryState, t.errorCode || ''].join('|');
    const prev = lastTaskSig.get(t.taskId);
    if (prev === sig) continue;
    lastTaskSig.set(t.taskId, sig);

    const params = {
      taskId: t.taskId,
      agentId: t.agentId || '',
      kind: t.kind || '',
      status: t.status || '',
      phase: t.phase || '',
      deliveryState: t.deliveryState || '',
      errorCode: t.errorCode || '',
      availableAt: t.availableAt || '',
      resultPreview: String(t.result || '').slice(0, 200),
    };
    broadcast({ jsonrpc: '2.0', method: 'notifications/glm/task', params });
    broadcast({ jsonrpc: '2.0', method: 'notifications/message', params: { level: t.status === 'done' ? 'info' : 'warning', logger: 'plugin-glm', data: params } });
  }
}


const server = http.createServer(async (req, res) => {
  try {
    // S2：HTTP MCP 只接受本机 Host/Origin，防 DNS rebinding 与本机跨源页面调用。
    const localGate = checkLocalRequest(req, PORT);
    if (!localGate.ok) {
      log('rejected ' + localGate.error + ' host=' + String((req.headers && req.headers.host) || '').slice(0, 200) + ' origin=' + String((req.headers && req.headers.origin) || '').slice(0, 200));
      sendJson(res, 403, { ok: false, error: localGate.error });
      return;
    }
    if (req.method === 'GET' && req.url === '/health') {
      const agents = listAgents();
      const sched = await schedulerHealth();
      const logBytes = sumLogBytes(path.join(ROOT, 'output'));
      const diagBytes = diagnosticsBytes();
      const schedOut = {
        running: !!(sched.running || schedulerRunning),
        intervalMs: sched.intervalMs || SCHEDULER_INTERVAL_MS,
        heartbeatAt: sched.heartbeatAt || (lastHeartbeatAt ? new Date(lastHeartbeatAt).toISOString() : ''),
        lastTickAt: sched.lastTickAt || new Date(lastTickAt).toISOString(),
        queueDepth: sched.queueDepth,
        oldestQueuedSec: sched.oldestQueuedSec,
        activeTasks: sched.activeTasks,
        retryingTasks: sched.retryingTasks,
        blockedTasks: sched.blockedTasks,
        retryQueued: sched.retryQueued,
        agedPromoted: sched.agedPromoted,
        starvationForced: sched.starvationForced,
        diagLockFailures: sched.diagLockFailures,
        diagCleanupSkipped: sched.diagCleanupSkipped,
        diagWriteRejected: Number(sched.diagWriteRejected || 0),
        lastRecoveryAction: sched.lastRecoveryAction,
        lastError: sched.lastError || schedulerLastError,
        lastDiagId: sched.lastDiagId,
      };
      sendJson(res, 200, {
        ok: true,
        plugin: 'plugin-glm',
        ready: !!(schedulerRunning && startupMigrated),
        pid: process.pid,
        port: PORT,
        version: VERSION,
        root: ROOT,
        mode: MODE,
        bound: MODE === 'bound',
        ownerPid: OWNER_PID,
        ownerStartedAt: OWNER_STARTED_AT,
        uptimeSec: Math.round((Date.now() - startedAt) / 1000),
        scheduler: { ...schedOut },
        startup: { recoveryPending: startupRecoveryPending, lastRecoveryError: startupRecoveryError },
        logBytes: { agentAudit: logBytes.agentAudit, scheduler: logBytes.scheduler, diagnostics: diagBytes, total: logBytes.total },
        lastTickAt: schedOut.lastTickAt,
        tickAgeSec: Math.max(0, Math.round((Date.now() - lastTickAt) / 1000)),
        lastPatrolAt: lastPatrolAt ? new Date(lastPatrolAt).toISOString() : '',
        patrolAgeSec: lastPatrolAt ? Math.max(0, Math.round((Date.now() - lastPatrolAt) / 1000)) : null,
        patrol: lastPatrol,
        sseClients: sseClients.size,
        gate: taskGateStats(),
        agents: Object.keys(agents),
        agentCount: Object.keys(agents).length,
        rssMB: Math.round(process.memoryUsage().rss / 1048576),
        maxAgents: (() => {
          try { return Number(JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8').replace(/^\uFEFF/, '')).maxAgents ?? 0); } catch { return 0; }
        })(),
        lock: lockInfo(),
      });
      return;
    }

    if (req.method === 'GET' && req.url === '/mcp') {
      // SSE 服务端通知通道：客户端订阅后接收任务状态变化。
      const sseMax = sseMaxClients();
      if (sseClients.size >= sseMax) {
        sendJson(res, 503, { ok: false, error: 'sse-limit', max: sseMax });
        return;
      }
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });
      res.write(': connected\n\n');
      const id = ++sseSeq;
      sseClients.add(res);
      log('sse client connected #' + id + ' total=' + sseClients.size);
      const ping = setInterval(() => {
        try { res.write(': ping\n\n'); } catch { try { clearInterval(ping); } catch { /* ignore */ } sseClients.delete(res); }
      }, 15000);
      if (ping.unref) ping.unref();
      res.on('error', () => { try { clearInterval(ping); } catch { /* ignore */ } sseClients.delete(res); });
      req.on('close', () => {
        clearInterval(ping);
        sseClients.delete(res);
        log('sse client closed #' + id + ' total=' + sseClients.size);
      });
      return;
    }

    if (req.method === 'POST' && req.url === '/mcp') {
      const text = await readBody(req);
      let msg = null;
      try {
        msg = JSON.parse(text);
      } catch {
        sendJson(res, 400, parseError());
        return;
      }
      if (Array.isArray(msg)) {
        const results = [];
        for (const one of msg) {
          const r = await handleRpc(one);
          if (r) results.push(r);
        }
        sendJson(res, 200, results);
        return;
      }
      if (msg.id === undefined || msg.id === null) {
        await handleRpc(msg);
        res.writeHead(202);
        res.end();
        return;
      }
      sendJson(res, 200, await handleRpc(msg));
      return;
    }

    sendJson(res, 404, { ok: false, error: 'not found' });
  } catch (e) {
    log('HTTP 处理异常：' + e.message);
    try { sendJson(res, 500, { ok: false, error: e.message }); } catch { /* 忽略 */ }
  }
});

server.requestTimeout = 0;
server.headersTimeout = 0;

let ownerTimer = null;
let stopping = false;

const stopServer = (reason) => {
  if (stopping) return;
  stopping = true;
  if (ownerTimer) {
    clearInterval(ownerTimer);
    ownerTimer = null;
  }
  stopWatchdog();
  try { stopSchedulerLoop(); } catch { /* ignore */ }
  for (const res of sseClients) { try { res.end(); } catch { /* ignore */ } }
  sseClients.clear();
  log(`收到 ${reason}，服务停止`);
  releaseLock();
  server.close(() => { process.exitCode = 0; });
  setTimeout(() => { process.exitCode = 0; }, 3000).unref();
};

server.on('error', (err) => {
  if (err && err.code === 'EADDRINUSE') {
    const old = lockInfo() || {};
    // 端口已被占用：只有确认 9030 上是本 ROOT 的 plugin-glm 实例才幂等退出 0；
    // 旧版（无 plugin 字段）/其它 root/外部服务一律非 0（43），不得误当自身。
    const req = http.get({ host: '127.0.0.1', port: PORT, path: '/health', timeout: 800 }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { body += c; });
      res.on('end', () => {
        let j = null;
        try { j = JSON.parse(body); } catch { /* ignore */ }
        const norm = (p) => String(p || '').replace(/\//g, '\\').replace(/\\+$/g, '').toLowerCase();
        const same = !!(j && j.ok === true && j.plugin === 'plugin-glm' && norm(j.root) === norm(ROOT));
        log(`MCP 端口 ${PORT} 已被占用（${same ? '本实例' : '旧版/其它服务'}），${same ? '幂等退出 0' : '以 43 退出'} pid=${old.pid || 0}`);
        process.exit(same ? 0 : 43);
      });
    });
    req.on('timeout', () => { try { req.destroy(); } catch { /* ignore */ } log('MCP 端口被占用且 health 超时，以 43 退出'); process.exit(43); });
    req.on('error', () => { log('MCP 端口被占用且非可识别 health，以 43 退出'); process.exit(43); });
    return;
  }
  log('HTTP 服务错误：' + (err && err.message));
  process.exit(1);
});

server.listen(PORT, HOST, async () => {
  // 0.8.8：listen 后再查 stdio 锁，堵住“同时启动都通过检查”的竞态。
  try {
    const stdioLock = path.join(ROOT, 'output', 'mcp.lock');
    if (fs.existsSync(stdioLock)) {
      const old = JSON.parse(fs.readFileSync(stdioLock, 'utf8').replace(/^\uFEFF/, ''));
      let alive = false;
      try { if (old && old.pid) process.kill(Number(old.pid), 0), alive = true; } catch { alive = false; }
      if (alive) {
        log('listen 后发现 stdio MCP 仍在运行 PID ' + old.pid + '，HTTP 实例退出');
        process.exit(2);
      }
    }
  } catch { /* ignore */ }
  // listen 成功才写锁：端口占用是唯一互斥依据，避免残留锁 PID 复用误判。
  acquireLock(PORT, {
    ownerPid: OWNER_PID,
    ownerStartedAt: OWNER_STARTED_AT,
    mode: MODE,
    version: VERSION,
  });
  try {
    const healed = healDiagnosticsLockOnStartup();
    if (healed && healed.healed) log('diagnostics.lock startup self-heal: ' + JSON.stringify(healed));
  } catch { /* ignore */ }
  try {
    const healedTaskLock = healTaskStorageLockOnStartup();
    if (healedTaskLock && healedTaskLock.healed) log('tasks.json.lock startup self-heal: ' + JSON.stringify(healedTaskLock));
  } catch { /* ignore */ }
  try {
    const normalized = normalizeOversizedLogs(path.join(ROOT, 'output'));
    if (normalized.length) log('normalized oversized logs: ' + JSON.stringify(normalized));
  } catch { /* ignore */ }
  log(`plugin-glm MCP 服务启动 version=${VERSION} mode=${MODE} ownerPid=${OWNER_PID} http://${HOST}:${PORT}/mcp pid=${process.pid}`);
  // 0.9.0：迁移与崩溃恢复必须在 listen 成功之后执行，避免 EADDRINUSE 重复实例在退出前写台账。
  try {
    const migrated = migrateSharedCids();
    if (migrated.length) log('migrated shared cids: ' + JSON.stringify(migrated));
  } catch (e) {
    log('migrate shared cids failed: ' + String((e && e.message) || e));
    process.exit(1);
  }
  startupRecoveryPending = false;
  startupRecoveryError = '';
  try {
    const recovered = await recoverInterruptedTasks();
    if (recovered.length) log('recovered interrupted tasks: ' + JSON.stringify(recovered));
  } catch (e) {
    startupRecoveryPending = true;
    startupRecoveryError = String((e && e.message) || e).slice(0, 200);
    log('recover interrupted tasks failed (pending retry): ' + startupRecoveryError);
  }
  startupMigrated = true;
  try {
    const loopStarted = startSchedulerLoop({ runner: launchRecordedTask, probeBlocked: probeBlockedTasksForScheduler, skipTaskIds: localTaskIds });
    schedulerRunning = !!loopStarted;
    if (!loopStarted) log('scheduler loop not started (another instance owns lock or disabled)');
    else log('scheduler loop started interval=' + SCHEDULER_INTERVAL_MS + 'ms');
  } catch (e) {
    schedulerRunning = false;
    schedulerLastError = String((e && e.message) || e).slice(0, 200);
    log('scheduler loop start failed: ' + schedulerLastError);
  }
  // 0.8.9：启动后补登记记录里的 targetId，再启动 watchdog（每 15s 空闲回收/adopt/孤儿扫描）。
  setTimeout(() => {
    adoptRecordedTabs()
      .then(async () => {
        try {
          const dropped = dropPendingAllocations();
          if (dropped.length) log('drop pending allocations: ' + JSON.stringify(dropped));
        } catch { /* ignore */ }
        const g = readGuardState();
        if (g.generation) await adoptStartupPage(g.generation, g.startupTargetIds).catch(() => {});
        startWatchdog({ localTasks: localTaskIds });
        return reclaimTabs({ reason: 'startup' });
      })
      .catch(() => {});
  }, 800).unref();
  setTimeout(() => {
    resumeOrphanedTasks({ boot: true })
      .then((r) => { lastTickAt = Date.now(); lastHeartbeatAt = lastTickAt; schedulerLastError = ''; if (r.resumed.length || r.abandoned.length) log('resume orphaned tasks: ' + JSON.stringify(r)); })
      .catch((e) => { schedulerLastError = String(e && e.message || e).slice(0, 200); log('resume orphaned tasks failed: ' + String(e && e.message || e)); });
    resumeDoneApplies()
      .then((ids) => { if (ids.length) log('resume done applies: ' + JSON.stringify(ids)); })
      .catch((e) => log('resume done applies failed: ' + String(e && e.message || e)));
  }, 1500).unref();
  // 0.9.0：每 30s 主动巡检查询浏览器会话/任务/缓存交付状态（默认 30s，可配 patrolIntervalSec）。
  let patrolMs = 30000;
  try {
    const pc = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8').replace(/^\uFEFF/, ''));
    const patrolSec = Math.min(600, Math.max(5, Math.floor(Number(pc.patrolIntervalSec)) || 30));
    patrolMs = patrolSec * 1000;
  } catch { /* default 30s */ }
  let patrolRunning = false;
  const runPatrol = () => {
    if (patrolRunning) return;
    patrolRunning = true;
    patrolTasksAndSessions()
      .then((stats) => {
        lastPatrolAt = Date.now();
        lastPatrol = stats;
        try { broadcastTaskChanges(); } catch { /* ignore */ }
        if (stats.active || stats.queued || stats.grabbed || stats.cacheBackfilled || stats.cacheSynced) {
          log('patrol ' + JSON.stringify(stats));
        }
      })
      .catch((e) => log('patrol failed: ' + String(e && e.message || e)))
      .finally(() => { patrolRunning = false; });
  };
  const retryStartupRecovery = async () => {
    if (!startupRecoveryPending || startupRecoveryRetrying) return;
    const nowMs = Date.now();
    if (nowMs - lastStartupRecoveryTryAt < 15000) return;
    lastStartupRecoveryTryAt = nowMs;
    startupRecoveryRetrying = true;
    try {
      const recovered = await recoverInterruptedTasks();
      startupRecoveryPending = false;
      startupRecoveryError = '';
      if (recovered && recovered.length) log('retry recovered interrupted tasks: ' + JSON.stringify(recovered));
    } catch (e) {
      startupRecoveryError = String((e && e.message) || e).slice(0, 200);
      log('retry recover interrupted tasks failed: ' + startupRecoveryError);
    } finally {
      startupRecoveryRetrying = false;
    }
  };
  const reconcileTimer = setInterval(() => {
    retryStartupRecovery().catch(() => {});
    resumeOrphanedTasks()
      .then(() => { lastTickAt = Date.now(); lastHeartbeatAt = lastTickAt; schedulerLastError = ''; })
      .catch((e) => { schedulerLastError = String(e && e.message || e).slice(0, 200); log('reconcile failed: ' + String(e && e.message || e)); });
    if (!lastPatrolAt || Date.now() - lastPatrolAt >= patrolMs) runPatrol();
  }, SCHEDULER_INTERVAL_MS);
  reconcileTimer.unref();
  const doneApplyTimer = setInterval(() => {
    resumeDoneApplies().catch((e) => log('done apply scan failed: ' + String(e && e.message || e)));
  }, 60000);
  doneApplyTimer.unref();
  const deliveryTimer = setInterval(() => {
    reconcileTaskDelivery()
      .then(() => { try { broadcastTaskChanges(); } catch { /* ignore */ } })
      .catch((e) => log('delivery reconcile failed: ' + String(e && e.message || e)));
  }, 5000);
  deliveryTimer.unref();
  setTimeout(runPatrol, 2000).unref();
  // 0.8.9：不再使用 1 小时 reclaimTimer；watchdog 每 15s 处理空闲回收。
});

if (OWNER_PID > 0) {
  ownerTimer = setInterval(() => {
    if (!isAlive(OWNER_PID)) {
      try {
        const active = Object.values(readTasks().tasks || {}).filter((t) => ['queued', 'running'].includes(String(t.status || ''))).length;
        if (active > 0) {
          log('owner gone pid=' + OWNER_PID + '，仍有 ' + active + ' 个排队/执行任务，延迟停服');
          return;
        }
      } catch { /* ignore */ }
      stopServer(`owner gone (pid=${OWNER_PID})`);
    }
  }, 2000);
  ownerTimer.unref();
}

process.on('SIGINT', () => stopServer('SIGINT'));
process.on('SIGTERM', () => stopServer('SIGTERM'));
