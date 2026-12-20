// alm-mcp-v1 v1.4 lifecycle control client (pause/resume/stop helpers)
// 只通过 loopback HTTP 控制服务；绝不按 lock/run pid 或进程名杀进程/Chrome。
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.resolve(HERE, '..', '..');
const OUT = path.join(ROOT, 'output');
const SECRET_FILE = path.join(OUT, ['control', 'token'].join('.'));

function readJsonSafe(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')); } catch { return null; }
}
function portFromUrl(u) { try { const x = new URL(String(u || '')); return Number(x.port) || 0; } catch { return 0; } }
function resolvePort() {
  const mf = readJsonSafe(path.join(ROOT, 'mcp-plugin.json')) || {};
  const p = Number(mf.port) || portFromUrl(mf.url) || 0;
  if (p > 0 && p <= 65535) return p;
  const cfg = readJsonSafe(path.join(ROOT, 'config.json')) || {};
  const cp = Number(cfg.mcpPort) || 0;
  return cp > 0 && cp <= 65535 ? cp : 9030;
}
function rootReal() { try { return fs.realpathSync.native(ROOT); } catch { return ROOT; } }
function normPath(p) { return String(p || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase(); }

function request(method, pathname, body, secret, timeoutMs = 2500) {
  return new Promise((resolve) => {
    const port = resolvePort();
    const data = body === undefined ? '' : JSON.stringify(body);
    const headers = { Accept: 'application/json' };
    if (data) { headers['Content-Type'] = 'application/json'; headers['Content-Length'] = Buffer.byteLength(data); }
    if (secret) headers['X-GLM-Control'] = secret;
    const req = http.request({ host: '127.0.0.1', port, path: pathname, method, headers, timeout: timeoutMs }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { if (text.length < 65536) text += c; });
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(text); } catch { /* ignore */ }
        resolve({ status: res.statusCode || 0, json, text: text.slice(0, 300) });
      });
    });
    req.on('timeout', () => { try { req.destroy(); } catch { /* ignore */ } resolve({ status: 0, json: null, error: 'timeout' }); });
    req.on('error', (e) => resolve({ status: 0, json: null, error: String((e && e.code) || (e && e.message) || e) }));
    if (data) req.write(data);
    req.end();
  });
}

async function health(timeoutMs = 700) {
  const r = await request('GET', '/health', undefined, '', timeoutMs);
  const b = r.json && typeof r.json === 'object' ? r.json : null;
  const ours = !!(r.status === 200 && b && String(b.plugin || '') === 'plugin-glm' && normPath(b.root) === normPath(rootReal()));
  return { status: r.status, body: b, ours, error: r.error || '' };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 退出码：0 成功(含幂等)；1 内部失败（含服务端 500 pause-failed/resume-failed）；
// 2 用法/参数错误；3 不可达/超时（未能确认结果）；4 token/身份/版本不符；6 未运行或 state-conflict。
export async function runAlmControl(action, argv = []) {
  const emit = (code, obj) => { console.log(JSON.stringify({ ok: code === 0, action, code, ...obj })); return code; };
  if (!['pause', 'resume', 'stop'].includes(action)) return emit(2, { error: 'unknown-action' });
  if (Array.isArray(argv) && argv.length > 0) return emit(2, { error: 'unexpected-args' });
  const port = resolvePort();
  const mf = readJsonSafe(path.join(ROOT, 'mcp-plugin.json')) || {};
  const wantVersion = String(mf.version || '');
  const h0 = await health(900);

  if (action === 'stop' && h0.status === 0) return emit(0, { state: 'stopped', idempotent: true });
  if (h0.status === 0) {
    if (h0.error === 'timeout') return emit(3, { error: 'health-timeout' });
    return emit(6, { error: 'not-running', reason: h0.error || 'unreachable' });
  }
  if (!h0.ours) return emit(4, { error: 'external-or-identity-mismatch' });
  if (wantVersion && h0.body && h0.body.version && String(h0.body.version) !== wantVersion) return emit(4, { error: 'version-mismatch' });

  let secret = '';
  try { secret = fs.readFileSync(SECRET_FILE, 'utf8').trim(); } catch { /* missing */ }
  if (!secret) return emit(4, { error: 'control-secret-missing' });

  const wireAction = action === 'stop' ? ['shut', 'down'].join('') : action;
  const r = await request('POST', '/__glm/control', { action: wireAction }, secret, 2500);
  if (r.status === 401 || r.status === 403) return emit(4, { error: 'control-auth-failed' });
  if (r.status === 409) return emit(6, { error: 'state-conflict' });

  const rpc = r.json && typeof r.json === 'object' ? r.json : null;
  if (r.status >= 500 || (r.status !== 0 && (!rpc || rpc.ok !== true))) {
    return emit(1, { error: (rpc && rpc.code) || 'control-failed', httpStatus: r.status });
  }
  const idempotent = !!(rpc && rpc.idempotent === true);

  if (action === 'stop') {
    // 含请求发出后连接被服务端关闭/超时：进入“确认已停止”轮询；确认不了则非 0。
    const deadline = Date.now() + 4500;
    while (Date.now() < deadline) {
      await sleep(120);
      const h = await health(350);
      if (h.status === 0) return emit(0, { state: 'stopped', idempotent });
    }
    return emit(3, { error: 'stop-not-confirmed' });
  }

  if (r.status === 0) return emit(3, { error: r.error === 'timeout' ? 'control-timeout' : 'control-unreachable' });
  const wantPaused = action === 'pause';
  const deadline = Date.now() + 3500;
  while (Date.now() < deadline) {
    await sleep(100);
    const h = await health(450);
    if (h.status === 200 && h.ours && h.body) {
      const isPaused = h.body.state === 'paused' || h.body.paused === true;
      const isRunning = h.body.state !== 'paused' && h.body.paused !== true && h.body.ready === true;
      if ((wantPaused && isPaused) || (!wantPaused && isRunning)) {
        return emit(0, {
          state: wantPaused ? 'paused' : 'running',
          idempotent,
          pid: Number(h.body.pid) || 0,
          port: Number(h.body.port) || port,
          restored: rpc && rpc.replayed ? Number(rpc.replayed.restored) || 0 : 0,
        });
      }
    }
  }
  return emit(3, { error: wantPaused ? 'pause-not-confirmed' : 'resume-not-confirmed' });
}
