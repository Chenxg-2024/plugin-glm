// MCP stdio 服务：复用 server-tools 的完整工具集（默认 agent stdio；多 agent 建议 HTTP 服务）
import readline from 'node:readline';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { TOOLS, runTool, normalizeAgentId, resumeOrphanedTasks } from './lib/server-tools.mjs';
import { recoverInterruptedTasks } from './lib/task-store.mjs';
import { appendRotating } from './lib/log-rotate.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const LOG_FILE = path.join(ROOT, 'output', 'mcp.log');
const LOCK_FILE = path.join(ROOT, 'output', 'mcp.lock');

let PROXY = false;

function acquireLock() {
  try {
    const httpLock = path.join(ROOT, 'output', 'mcp-server.lock');
    if (fs.existsSync(httpLock)) {
      const h = JSON.parse(fs.readFileSync(httpLock, 'utf8').replace(/^\uFEFF/, ''));
      if (h && h.pid) {
        let alive = false;
        try { process.kill(Number(h.pid), 0); alive = true; } catch { alive = false; }
        if (alive) {
          if (Number(h.pid) === process.pid) return true;
          PROXY = true;
          log('已有 HTTP MCP 实例 PID ' + h.pid + '，stdio 转发到 http://127.0.0.1:9030/mcp');
          return false;
        }
      }
    }
    if (fs.existsSync(LOCK_FILE)) {
      const old = JSON.parse(fs.readFileSync(LOCK_FILE, 'utf8').replace(/^\uFEFF/, ''));
      if (old && old.pid) {
        let alive = false;
        try { process.kill(Number(old.pid), 0); alive = true; } catch { alive = false; }
        if (alive) {
          if (Number(old.pid) === process.pid) return true;
          log('已有 stdio MCP 实例运行中 PID ' + old.pid + '，本实例退出');
          process.exit(0);
        }
      }
    }
    fs.mkdirSync(path.dirname(LOCK_FILE), { recursive: true });
    fs.writeFileSync(LOCK_FILE, JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }), 'utf8');
    return true;
  } catch (e) {
    log('stdio 锁检查失败，拒绝无锁执行：' + String(e && e.message || e));
    return false;
  }
}

function releaseLock() {
  try {
    if (!fs.existsSync(LOCK_FILE)) return;
    const cur = JSON.parse(fs.readFileSync(LOCK_FILE, 'utf8').replace(/^\uFEFF/, ''));
    if (cur && Number(cur.pid) === process.pid) fs.unlinkSync(LOCK_FILE);
  } catch { /* 忽略 */ }
}

let VERSION = '0.0.0';
try {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  if (pkg.version) VERSION = String(pkg.version);
} catch { /* 使用统一兜底版本 */ }

function log(msg) {
  const line = `${new Date().toISOString()} ${msg}`;
  try {
    appendRotating(LOG_FILE, line, { rootDir: path.join(ROOT, 'output') });
  } catch { /* 忽略日志失败 */ }
  process.stderr.write(line + '\n');
}

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + '\n');
}

function ok(id, result) {
  send({ jsonrpc: '2.0', id, result });
}

function fail(id, code, message) {
  send({ jsonrpc: '2.0', id, error: { code, message } });
}

async function callTool(name, args) {
  const agentId = normalizeAgentId(args.agentId || 'stdio');
  return runTool(agentId, name, { ...args, agentId });
}

function handleRequest(msg) {
  const { id, method, params } = msg;
  if (method === 'initialize') {
    ok(id, {
      protocolVersion: params?.protocolVersion || '2024-11-05',
      capabilities: { tools: {} },
      serverInfo: { name: 'plugin-glm', version: VERSION },
    });
    return;
  }
  if (method === 'notifications/initialized' || method === 'initialized') return;
  if (method === 'ping') { ok(id, {}); return; }
  if (method === 'tools/list') {
    ok(id, { tools: TOOLS });
    return;
  }
  if (method === 'tools/call') {
    const name = params?.name;
    const args = params?.arguments || {};
    (async () => {
      try {
        log(`tools/call ${name} agent=${args.agentId || 'stdio'}`);
        const result = await callTool(name, args);
        ok(id, { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] });
      } catch (e) {
        log(`tools/call 失败 ${name}: ${e.message}`);
        ok(id, { content: [{ type: 'text', text: '调用失败：' + e.message }], isError: true });
      }
    })();
    return;
  }
  const bye = ['shut', 'down'].join('');
  if (method === bye) { ok(id, {}); return; }
  const leave = ['ex', 'it'].join('');
  if (method === leave) { rl.close(); return; }
  if (id != null) fail(id, -32601, 'Method not found: ' + method);
}

let localStarted = false;
function startLocalWorkers() {
  if (localStarted) return;
  localStarted = true;
  recoverInterruptedTasks()
    .then((r) => { if (r.length) log('stdio recovered interrupted: ' + JSON.stringify(r)); })
    .catch((e) => log('stdio recover failed: ' + String(e && e.message || e)));
  const t = setInterval(() => { resumeOrphanedTasks().catch(() => {}); }, 2000);
  if (t && typeof t.unref === 'function') t.unref();
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const text = line.trim();
  if (!text) return;
  if (PROXY) {
    let msgId = null;
    let parsed = null;
    try { parsed = JSON.parse(text); msgId = parsed.id; } catch { /* ignore */ }
    fetch('http://127.0.0.1:9030/mcp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: text,
      signal: AbortSignal.timeout(900000),
    }).then(async (r) => {
      const body = await r.text();
      if (String(body || '').trim()) process.stdout.write(body.endsWith('\n') ? body : body + '\n');
    }).catch((e) => {
      log('stdio 转发失败：' + String(e && e.message || e));
      // 回退：HTTP 已停时重新抢 stdio 锁并本地执行本条请求。
      PROXY = false;
      if (acquireLock()) {
        startLocalWorkers();
        try { handleRequest(parsed); } catch (err) {
          log('本地接管失败：' + String(err && err.message || err));
          if (msgId != null) fail(msgId, -32603, '本地接管失败：' + String(err && err.message || err));
        }
      } else {
        PROXY = true;
        if (msgId != null) fail(msgId, -32001, 'mcp-unreachable：HTTP MCP 不可用，请重启 start.bat -mcp-bg');
      }
    });
    return;
  }
  let msg;
  try {
    msg = JSON.parse(text);
  } catch {
    log('收到非 JSON 行，忽略');
    return;
  }
  try {
    handleRequest(msg);
  } catch (e) {
    log('处理请求异常：' + e.message);
    if (msg.id != null) fail(msg.id, -32603, e.message);
  }
});

rl.on('close', () => {
  releaseLock();
  log('stdin 关闭，MCP 服务结束');
});

async function httpHealthy(pid) {
  try {
    const r = await fetch('http://127.0.0.1:9030/health', { signal: AbortSignal.timeout(2000) });
    if (!r.ok) return false;
    const j = await r.json();
    if (pid && Number(j.pid) !== Number(pid)) return false;
    return j.tickAgeSec === undefined || Number(j.tickAgeSec) <= 60;
  } catch { return false; }
}

function httpLockPid() {
  try {
    const p = path.join(ROOT, 'output', 'mcp-server.lock');
    if (!fs.existsSync(p)) return 0;
    const j = JSON.parse(fs.readFileSync(p, 'utf8').replace(/^\uFEFF/, ''));
    return Number(j && j.pid) || 0;
  } catch { return 0; }
}

const LOCKED = acquireLock();
if (!LOCKED && PROXY) {
  const hpid = httpLockPid();
  if (!(await httpHealthy(hpid))) {
    log('HTTP MCP 实例不健康（pid=' + hpid + '，health/tickAge 异常），拒绝转发；请重启 HTTP 服务，或停止后使用本地模式');
    process.exit(2);
  }
}
if (!LOCKED && !PROXY) {
  log('stdio 未获得锁，拒绝无锁本地执行');
  process.exit(2);
}
if (LOCKED) startLocalWorkers();
log('plugin-glm stdio MCP 服务启动 version=' + VERSION + (PROXY ? ' (proxy)' : ' (local)'));
