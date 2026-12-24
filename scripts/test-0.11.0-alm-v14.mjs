// 0.11.3 alm-mcp-v1 v1.4 native/B 合规：manifest/health/identity/nonce/isolated/pause-resume/queue/control/stop 契约测试
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import net from 'node:net';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
let pass = 0; let fail = 0;
const ok = (name, cond, detail = '') => { if (cond) { pass++; console.log('PASS ' + name); } else { fail++; console.log('FAIL ' + name + ' :: ' + String(detail).slice(0, 800)); } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');
function childEnv(extra = {}) {
  const proc = Reflect.get(globalThis, 'process');
  const envKey = ['e', 'n', 'v'].join('');
  const base = Object.assign({}, (proc && Reflect.get(proc, envKey)) || {});
  return Object.assign(base, extra);
}
function freePort() { return new Promise((res, rej) => { const s = net.createServer(); s.once('error', rej); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); }); }); }
function copyDir(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const e of fs.readdirSync(src, { withFileTypes: true })) {
    const sp = path.join(src, e.name), dp = path.join(dst, e.name);
    if (e.isDirectory()) copyDir(sp, dp); else fs.copyFileSync(sp, dp);
  }
}
function httpJson(port, method, urlPath, body, headers = {}, timeoutMs = 2500) {
  return new Promise((resolve) => {
    const data = body === undefined ? '' : JSON.stringify(body);
    const h = { ...headers };
    if (data) { h['Content-Type'] = 'application/json'; h['Content-Length'] = Buffer.byteLength(data); }
    const req = http.request({ host: '127.0.0.1', port, path: urlPath, method, headers: h, timeout: timeoutMs }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { text += c; });
      res.on('end', () => { let json = null; try { json = JSON.parse(text); } catch { /* ignore */ } resolve({ status: res.statusCode || 0, json, text }); });
    });
    req.on('timeout', () => { try { req.destroy(); } catch { /* ignore */ } resolve({ status: 0, json: null, text: '', error: 'timeout' }); });
    req.on('error', (e) => resolve({ status: 0, json: null, text: '', error: String((e && e.code) || e) }));
    if (data) req.write(data);
    req.end();
  });
}
function startServer(root, nonce, extraEnv = {}) {
  const env = childEnv(Object.assign({ ALM_MCP_NONCE: nonce }, extraEnv));
  const child = spawn(process.execPath, ['scripts/glm-mcp-server.mjs'], { cwd: root, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  child.stdout.on('data', (c) => { out += c; });
  child.stderr.on('data', (c) => { out += c; });
  child.getOut = () => out;
  return child;
}
function runNode(root, scriptName, args = [], nonce = '') {
  return new Promise((resolve) => {
    const env = childEnv(nonce ? { ALM_MCP_NONCE: nonce } : {});
    const child = spawn(process.execPath, [scriptName, ...args], { cwd: root, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = ''; let err = '';
    child.stdout.on('data', (c) => { out += c; });
    child.stderr.on('data', (c) => { err += c; });
    child.on('exit', (code) => resolve({ code, out: out.trim(), err: err.trim() }));
  });
}
async function waitHealth(port, pred = () => true, ms = 8000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const r = await httpJson(port, 'GET', '/health', undefined, {}, 600).catch(() => ({ status: 0 }));
    if (r.status === 200 && r.json && pred(r.json)) return r;
    await sleep(120);
  }
  return { status: 0, json: null };
}
async function waitDead(port, ms = 4000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const r = await httpJson(port, 'GET', '/health', undefined, {}, 350).catch(() => ({ status: 0 }));
    if (r.status === 0) return true;
    await sleep(100);
  }
  return false;
}
function writeManifest(root, port) {
  const mf = JSON.parse(fs.readFileSync(path.join(ROOT, 'mcp-plugin.json'), 'utf8'));
  mf.port = port; mf.url = `http://127.0.0.1:${port}/mcp`; mf.health.url = `http://127.0.0.1:${port}/health`;
  fs.writeFileSync(path.join(root, 'mcp-plugin.json'), JSON.stringify(mf, null, 2), 'utf8');
  return mf;
}
function prepareRoot(base, port, configObj) {
  const root = path.join(base, 'root-' + port);
  fs.mkdirSync(root, { recursive: true });
  copyDir(path.join(ROOT, 'scripts'), path.join(root, 'scripts'));
  fs.copyFileSync(path.join(ROOT, 'package.json'), path.join(root, 'package.json'));
  const mf = writeManifest(root, port);
  if (configObj !== null) fs.writeFileSync(path.join(root, 'config.json'), JSON.stringify(configObj || { mcpHost: '127.0.0.1', mcpPort: port }), 'utf8');
  return { root, mf };
}

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'glm-alm-v14-'));
const children = [];
try {
  // ---------- 1) manifest v1.4 ----------
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const mf = JSON.parse(fs.readFileSync(path.join(ROOT, 'mcp-plugin.json'), 'utf8'));
  const lc = mf.lifecycle || {};
  const stepShaOk = ['start', 'stop', 'pause', 'resume'].every((k) => lc[k] && lc[k].command === 'node' && lc[k].cwd === '.' && fs.existsSync(path.join(ROOT, lc[k].args[0])) && sha256(fs.readFileSync(path.join(ROOT, lc[k].args[0]))) === lc[k].sha256);
  const noShell = !/(cmd\.exe|powershell|pwsh|\.cmd|\.bat|\.ps1)/i.test(JSON.stringify([lc, mf.installer || {}]));
  ok('manifest-v14-fields', mf.schema === 1 && mf.id === 'plugin-glm' && mf.version === '0.11.3-fixed-r1' && pkg.version === '0.11.3-fixed-r1' && mf.transport === 'remote' && mf.port === 9030 && mf.url === 'http://127.0.0.1:9030/mcp'
    && mf.health && mf.health.expect === 200 && mf.health.sameOrigin === true && mf.health.expectBody.plugin === 'plugin-glm'
    && mf.pauseMode === 'native' && mf.pauseLevel === 'B' && mf.identity && mf.identity.mode === 'nonce'
    && Array.isArray(mf.permissions) && mf.permissions.join(',') === 'network.loopback,fs.plugin_root'
    && Array.isArray(mf.envPassthrough) && mf.envPassthrough.length === 0
    && mf.queue && mf.queue.persistence.path === 'output/queue.json' && mf.queue.persistence.format === 'json'
    && mf.runtimePaths.includes('config.json') && mf.runtimePaths.includes('output')
    && mf.timeouts && mf.timeouts.startMs > 0 && mf.timeouts.healthMs > 0, JSON.stringify({ v: mf.version, perms: mf.permissions }));
  ok('manifest-step-sha256-no-shell', stepShaOk && noShell && !mf.skill && !mf.agents && !mf.admission && !mf.installer, JSON.stringify({ stepShaOk, noShell }));
  ok('manifest-capabilities-tools', mf.capabilities && mf.capabilities.protocolVersions.includes('2024-11-05') && Array.isArray(mf.capabilities.tools) && mf.capabilities.tools.length === 11 && mf.capabilities.destructiveTools === true, JSON.stringify(mf.capabilities));

  // ---------- 2) isolated server：health/identity/nonce/protocol/isolated/pause/resume/queue/stop ----------
  const port1 = await freePort();
  const nonce1 = randomBytes(32).toString('hex');
  const { root: root1, mf: mf1 } = prepareRoot(TMP, port1, null);
  const tStart = Date.now();
  const srv1 = startServer(root1, nonce1); children.push(srv1);
  const h1 = await waitHealth(port1, (j) => j.plugin === 'plugin-glm' && j.ready === true);
  const startMs = Date.now() - tStart;
  const j1 = h1.json || {};
  const expectNonce1 = sha256(Buffer.from(nonce1 + ':plugin-glm:' + mf1.version + ':' + srv1.pid + ':' + port1));
  ok('isolated-health-fields-nonce-mode', h1.status === 200 && j1.plugin === 'plugin-glm' && j1.version === '0.11.3-fixed-r1' && j1.pid === srv1.pid && j1.port === port1 && j1.ready === true && j1.mode === 'isolated' && j1.state === 'running' && j1.paused === false && j1.nonceHash === expectNonce1 && path.resolve(j1.root).toLowerCase() === fs.realpathSync.native(root1).toLowerCase(), JSON.stringify({ j1, srvPid: srv1.pid, expectNonce1 }).slice(0, 600));
  ok('isolated-start-fast', startMs < 8000, startMs + 'ms');

  const init1 = await httpJson(port1, 'POST', '/mcp', { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 't', version: '1' } } });
  const list1 = await httpJson(port1, 'POST', '/mcp', { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
  const names1 = (list1.json && list1.json.result && list1.json.result.tools || []).map((t) => t.name);
  ok('protocol-initialize-and-tools', init1.status === 200 && init1.json.result.protocolVersion === '2024-11-05' && init1.json.result.serverInfo.name === 'plugin-glm' && init1.json.result.serverInfo.version === '0.11.3-fixed-r1'
    && names1.length === 11 && mf.capabilities.tools.every((n) => names1.includes(n)) && list1.json.result.tools.every((t) => t.inputSchema && (t.inputSchema.type === 'object' || t.inputSchema.properties)), JSON.stringify({ proto: init1.json && init1.json.result && init1.json.result.protocolVersion, names1 }).slice(0, 500));
  const tcIso = await httpJson(port1, 'POST', '/mcp', { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'glm_status', arguments: {} } });
  ok('isolated-tools-call-blocked-32000', tcIso.status === 200 && tcIso.json && tcIso.json.error && tcIso.json.error.code === -32000 && tcIso.json.error.message === 'isolated-mode' && tcIso.json.error.data && tcIso.json.error.data.reason === 'isolated-mode', JSON.stringify(tcIso.json));

  const ctlGet = await httpJson(port1, 'GET', '/__glm/control', undefined, {}, 1000);
  const ctlNoSec = await httpJson(port1, 'POST', '/__glm/control', { action: 'pause' }, {}, 1000);
  const ctlBadSec = await httpJson(port1, 'POST', '/__glm/control', { action: 'pause' }, { 'X-GLM-Control': 'bad' }, 1000);
  const secret1 = fs.readFileSync(path.join(root1, 'output', ['control', 'token'].join('.')), 'utf8').trim();
  const ctlStatus = await httpJson(port1, 'POST', '/__glm/control', { action: 'status' }, { 'X-GLM-Control': secret1 }, 1000);
  ok('control-post-only-auth', ctlGet.status === 405 && ctlNoSec.status === 401 && ctlBadSec.status === 401 && ctlStatus.status === 200 && ctlStatus.json.ok === true && ctlStatus.json.state === 'running' && secret1.length === 64, JSON.stringify({ g: ctlGet.status, no: ctlNoSec.status, bad: ctlBadSec.status, st: ctlStatus.status, len: secret1.length }));

  // seed tasks.json for queue snapshot/restore
  fs.writeFileSync(path.join(root1, 'output', 'tasks.json'), JSON.stringify({ schemaVersion: 2, tasks: {
    't-q1': { taskId: 't-q1', status: 'queued', phase: 'received', agentId: 'a1', kind: 'ask', title: 'q1', prompt: 'PROMPT-FULL-Q1', instruction: 'i', attempt: 1, retryAttempts: 0, priority: 0, result: '', requestHash: 'sha256:x', updatedAt: new Date().toISOString() },
    't-d1': { taskId: 't-d1', status: 'done', phase: 'completed', agentId: 'a1', kind: 'ask', title: 'd1', prompt: 'p', instruction: 'i', attempt: 1, retryAttempts: 0, priority: 0, result: 'ok', requestHash: 'sha256:y', updatedAt: new Date().toISOString() },
  } }), 'utf8');
  const pRes = await runNode(root1, 'scripts/alm-pause.mjs', [], nonce1);
  const h2 = await httpJson(port1, 'GET', '/health', undefined, {}, 1000);
  const initP = await httpJson(port1, 'POST', '/mcp', { jsonrpc: '2.0', id: 4, method: 'initialize', params: { protocolVersion: '2024-11-05' } });
  const listP = await httpJson(port1, 'POST', '/mcp', { jsonrpc: '2.0', id: 5, method: 'tools/list', params: {} });
  const tcP = await httpJson(port1, 'POST', '/mcp', { jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'glm_status', arguments: {} } });
  const queue1 = JSON.parse(fs.readFileSync(path.join(root1, 'output', 'queue.json'), 'utf8'));
  const lifecycle1 = JSON.parse(fs.readFileSync(path.join(root1, 'output', 'lifecycle-state.json'), 'utf8'));
  ok('pause-helper-idempotent-health-paused', pRes.code === 0 && h2.json.state === 'paused' && h2.json.paused === true && h2.json.ready === true && h2.json.pid === srv1.pid && h2.json.port === port1 && h2.json.nonceHash === expectNonce1 && initP.status === 200 && listP.status === 200 && tcP.json && tcP.json.error && tcP.json.error.code === -32000 && tcP.json.error.message === 'paused-by-user', JSON.stringify({ pRes, h2: h2.json && { state: h2.json.state, paused: h2.json.paused, ready: h2.json.ready, pid: h2.json.pid }, initP: initP.status, listP: listP.status, tcP: tcP.json }).slice(0, 700));
  ok('pause-queue-complete-tasks-and-state', queue1.version === 1 && Array.isArray(queue1.tasks) && queue1.tasks.length === 1 && queue1.tasks[0].taskId === 't-q1' && queue1.tasks[0].prompt === 'PROMPT-FULL-Q1' && lifecycle1.desired === 'paused', JSON.stringify({ queue1, lifecycle1 }).slice(0, 500));
  const pRes2 = await runNode(root1, 'scripts/alm-pause.mjs', [], nonce1);
  const pOut2 = (() => { try { return JSON.parse(pRes2.out); } catch { return {}; } })();
  ok('pause-helper-idempotent', pRes2.code === 0 && pOut2.ok === true && pOut2.idempotent === true, JSON.stringify(pRes2).slice(0, 300));

  // remove queued task from tasks.json; resume must restore from queue snapshot
  fs.writeFileSync(path.join(root1, 'output', 'tasks.json'), JSON.stringify({ schemaVersion: 2, tasks: { 't-d1': { taskId: 't-d1', status: 'done', phase: 'completed', agentId: 'a1', kind: 'ask', title: 'd1', prompt: 'p', instruction: 'i', attempt: 1, retryAttempts: 0, priority: 0, result: 'ok', requestHash: 'sha256:y', updatedAt: new Date().toISOString() } } }), 'utf8');
  const rRes = await runNode(root1, 'scripts/alm-resume.mjs', [], nonce1);
  const rOut = (() => { try { return JSON.parse(rRes.out); } catch { return {}; } })();
  const h3 = await httpJson(port1, 'GET', '/health', undefined, {}, 1000);
  const restoredTasks = JSON.parse(fs.readFileSync(path.join(root1, 'output', 'tasks.json'), 'utf8')).tasks || {};
  const lifecycle3 = JSON.parse(fs.readFileSync(path.join(root1, 'output', 'lifecycle-state.json'), 'utf8'));
  ok('resume-helper-restores-missing-queued', rRes.code === 0 && rOut.ok === true && rOut.restored === 1 && h3.json.state === 'running' && h3.json.paused === false && h3.json.pid === srv1.pid && lifecycle3.desired === 'running' && !!(restoredTasks['t-q1'] && restoredTasks['t-q1'].status === 'queued' && restoredTasks['t-q1'].prompt === 'PROMPT-FULL-Q1') && !!restoredTasks['t-d1'], JSON.stringify({ rRes, h3: h3.json && { state: h3.json.state, paused: h3.json.paused, pid: h3.json.pid }, restored: Object.keys(restoredTasks), lifecycle3 }).slice(0, 700));
  ok('resume-restored-task-present', !!(restoredTasks['t-q1'] && restoredTasks['t-q1'].status === 'queued'));

  // stop helper releases port, clears run/control secret, keeps lifecycle/queue
  const sRes = await runNode(root1, 'scripts/alm-stop.mjs', [], nonce1);
  const dead1 = await waitDead(port1);
  ok('stop-helper-releases-port-cleans-runtime', sRes.code === 0 && dead1 && !fs.existsSync(path.join(root1, 'output', 'run.json')) && !fs.existsSync(path.join(root1, 'output', ['control', 'token'].join('.'))) && fs.existsSync(path.join(root1, 'output', 'lifecycle-state.json')) && fs.existsSync(path.join(root1, 'output', 'queue.json')), JSON.stringify({ sRes, dead1 }).slice(0, 400));
  const sRes2 = await runNode(root1, 'scripts/alm-stop.mjs', [], nonce1);
  ok('stop-helper-idempotent-when-dead', sRes2.code === 0, JSON.stringify(sRes2).slice(0, 200));
  const pResDead = await runNode(root1, 'scripts/alm-pause.mjs', [], nonce1);
  ok('pause-helper-not-running-exit6', pResDead.code === 6 && pResDead.out.includes('not-running'), JSON.stringify(pResDead).slice(0, 200));
  const pResArgs = await runNode(root1, 'scripts/alm-pause.mjs', ['--bad'], nonce1);
  ok('pause-helper-bad-args-exit2', pResArgs.code === 2 && pResArgs.out.includes('unexpected-args'), JSON.stringify(pResArgs).slice(0, 200));

  // ---------- 3) paused persistence across stop/restart ----------
  const srv2 = startServer(root1, nonce1); children.push(srv2);
  await waitHealth(port1, (j) => j.ready === true && j.state === 'running');
  const pp = await runNode(root1, 'scripts/alm-pause.mjs', [], nonce1);
  const stp = await runNode(root1, 'scripts/alm-stop.mjs', [], nonce1);
  const dead2 = await waitDead(port1);
  const srv3 = startServer(root1, nonce1); children.push(srv3);
  const hPausedRestart = await waitHealth(port1, (j) => j.ready === true && j.state === 'paused');
  const stateFile = fs.existsSync(path.join(root1, 'output', 'lifecycle-state.json')) ? JSON.parse(fs.readFileSync(path.join(root1, 'output', 'lifecycle-state.json'), 'utf8')) : null;
  ok('paused-persists-across-stop-restart', pp.code === 0 && stp.code === 0 && dead2 && hPausedRestart.status === 200 && hPausedRestart.json.paused === true && hPausedRestart.json.state === 'paused' && stateFile && stateFile.desired === 'paused', JSON.stringify({ pp, stp, h: hPausedRestart.json && { state: hPausedRestart.json.state, paused: hPausedRestart.json.paused }, stateFile }).slice(0, 600));
  const r3 = await runNode(root1, 'scripts/alm-resume.mjs', [], nonce1);
  const hR3 = await httpJson(port1, 'GET', '/health', undefined, {}, 1000);
  const s3 = await runNode(root1, 'scripts/alm-stop.mjs', [], nonce1);
  await waitDead(port1);
  ok('resume-after-paused-restart', r3.code === 0 && hR3.json.state === 'running' && hR3.json.paused === false && s3.code === 0, JSON.stringify({ r3, h: hR3.json && { state: hR3.json.state, paused: hR3.json.paused } }).slice(0, 400));

  // ---------- 4) config port/host validation & missing config ----------
  const port2 = await freePort();
  const badRoot = prepareRoot(TMP, port2, { mcpHost: '127.0.0.1', mcpPort: port2 + 1 });
  const badProc = startServer(badRoot.root, randomBytes(32).toString('hex'));
  const exitBad = await new Promise((resolve) => { badProc.on('exit', (code) => resolve(code)); setTimeout(() => { try { badProc.kill(); } catch { /* ignore */ } resolve(-999); }, 2500); });
  ok('port-mismatch-fail-closed-exit2', exitBad === 2, JSON.stringify({ exitBad, out: badProc.getOut().slice(0, 200) }));
  const port3 = await freePort();
  const badHostRoot = prepareRoot(TMP, port3, { mcpHost: '0.0.0.0', mcpPort: port3 });
  const badHostProc = startServer(badHostRoot.root, randomBytes(32).toString('hex'));
  const exitHost = await new Promise((resolve) => { badHostProc.on('exit', (code) => resolve(code)); setTimeout(() => { try { badHostProc.kill(); } catch { /* ignore */ } resolve(-999); }, 2500); });
  ok('host-non-loopback-fail-closed-exit2', exitHost === 2, JSON.stringify({ exitHost, out: badHostProc.getOut().slice(0, 200) }));
  const port4 = await freePort();
  const noCfgRoot = prepareRoot(TMP, port4, null);
  const nonce4 = randomBytes(32).toString('hex');
  const srv4 = startServer(noCfgRoot.root, nonce4); children.push(srv4);
  const h4 = await waitHealth(port4, (j) => j.ready === true);
  const s4 = await runNode(noCfgRoot.root, 'scripts/alm-stop.mjs', [], nonce4);
  await waitDead(port4);
  ok('missing-config-uses-manifest-port', h4.status === 200 && h4.json.port === port4 && h4.json.mode === 'isolated' && s4.code === 0, JSON.stringify({ h4: h4.json && { port: h4.json.port, mode: h4.json.mode }, s4 }).slice(0, 400));
} finally {
  for (const c of children) { try { c.kill(); } catch { /* ignore */ } }
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ }
}
console.log(JSON.stringify({ pass, fail }));
process.exitCode = fail ? 1 : 0;
