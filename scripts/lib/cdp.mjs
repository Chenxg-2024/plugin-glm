// CDP 通道：发现页面 target、通过 PowerShell 客户端发送命令
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PS_SCRIPT = path.join(HERE, 'cdp.ps1');
const TMP_DIR = path.resolve(HERE, '..', '..', 'output', 'tmp');
const CONFIG_FILE = path.resolve(HERE, '..', '..', 'config.json');

let configWarned = false;
function readConfig() {
  try {
    return JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8').replace(/^\uFEFF/, ''));
  } catch (e) {
    if (!configWarned) {
      configWarned = true;
      try { console.error('[WARN] config.json 缺失或不可解析，使用默认值: ' + String((e && e.message) || e)); } catch { /* ignore */ }
    }
    return {};
  }
}

const CFG = readConfig();
export const CDP_PORT = Number(CFG.cdpPort || 9024);
export const CHAT_URL = String(CFG.chatUrl || 'https://chatglm.cn/');
export const MODEL_NAME = String(CFG.model || 'GLM-5.4 深度思考');

// 仅测试：把 CDP 端口指向死端口，验证离线降级。
let CDP_PORT_OVERRIDE = 0;
export function configureCdpTest({ port = 0 } = {}) {
  CDP_PORT_OVERRIDE = Number(port) || 0;
}

function httpJson(method, urlPath) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port: CDP_PORT_OVERRIDE || CDP_PORT, path: urlPath, method, timeout: 5000 },
      (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (c) => (body += c));
        res.on('end', () => {
          try { resolve(JSON.parse(body)); } catch { resolve(body); }
        });
      }
    );
    req.on('timeout', () => req.destroy(new Error('CDP HTTP 超时')));
    req.on('error', reject);
    req.end();
  });
}

export async function listTargets() {
  const list = await httpJson('GET', '/json/list');
  return Array.isArray(list) ? list : [];
}

export function isChatPage(t) {
  return t && t.type === 'page' && /chatglm\.cn/i.test(t.url || '');
}

export async function findChatPage() {
  const list = await listTargets();
  return list.find(isChatPage) || null;
}

export async function createChatPage(url = CHAT_URL) {
  const created = await httpJson('PUT', '/json/new?' + encodeURIComponent(url));
  if (!created || !created.webSocketDebuggerUrl) {
    throw new Error('无法新建 chatglm 页面：Chrome/CDP 状态异常；请重试，仍失败请告知用户/维护者检查 Chrome');
  }
  return created;
}

// 0.8.8：在指定 Chrome 窗口内建页；W1 实测 Target.createTarget(windowId) 可用。
export async function createChatPageInWindow(url = CHAT_URL, windowId = 0) {
  if (!windowId) return createChatPage(url);
  const ver = await getVersion();
  if (!ver || !ver.webSocketDebuggerUrl) return createChatPage(url);
  const r = await sendCommand(ver.webSocketDebuggerUrl, 'Target.createTarget', {
    url,
    newWindow: false,
    windowId: Number(windowId),
  }, 30);
  if (!r || !r.targetId) throw new Error('create-in-window-failed');
  let page = null;
  for (let i = 0; i < 20; i++) {
    const list = await listTargets();
    page = list.find((t) => t.id === r.targetId);
    if (page && page.webSocketDebuggerUrl && !/^about:blank/i.test(page.url || '')) break;
    await new Promise((resolve) => setTimeout(resolve, 400));
  }
  if (!page || !page.webSocketDebuggerUrl) throw new Error('create-in-window-page-missing');
  return ensurePageUrl(page, url);
}

async function ensurePageUrl(page, url, timeoutMs = 15000) {
  if (!page || !/^about:blank/i.test(page.url || '')) return page;
  try { await sendCommand(page.webSocketDebuggerUrl, 'Page.navigate', { url }, 20); } catch { /* ignore */ }
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    await new Promise((resolve) => setTimeout(resolve, 500));
    const next = (await listTargets()).find((t) => t.id === page.id);
    if (next && !/^about:blank/i.test(next.url || '')) return next;
  }
  throw new Error('page-navigate-timeout');
}

// 0.8.8：新建一个 Chrome 窗口并在其中打开指定页面（窗口池扩容）。
export async function createWindowWithPage(url = CHAT_URL) {
  const ver = await getVersion();
  if (!ver || !ver.webSocketDebuggerUrl) throw new Error('chrome-unavailable');
  const r = await sendCommand(ver.webSocketDebuggerUrl, 'Target.createTarget', {
    url,
    newWindow: true,
  }, 30);
  if (!r || !r.targetId) throw new Error('create-window-failed');
  let page = null;
  for (let i = 0; i < 20; i++) {
    const list = await listTargets();
    page = list.find((t) => t.id === r.targetId);
    if (page && page.webSocketDebuggerUrl && !/^about:blank/i.test(page.url || '')) break;
    await new Promise((resolve) => setTimeout(resolve, 400));
  }
  if (!page || !page.webSocketDebuggerUrl) throw new Error('create-window-page-missing');
  return ensurePageUrl(page, url);
}

export async function ensureChatPage() {
  const page = await findChatPage();
  if (page) return page;
  return createChatPage();
}

export async function getVersion() {
  return httpJson('GET', '/json/version');
}

// 0.8.8：Chrome 窗口归属。窗口 ID 由 Browser.getWindowForTarget 返回；用于 agent/标签页对齐与审计。
export async function getWindowForTarget(targetId) {
  if (!targetId) return 0;
  const ver = await getVersion();
  if (!ver || !ver.webSocketDebuggerUrl) return 0;
  const r = await sendCommand(ver.webSocketDebuggerUrl, 'Browser.getWindowForTarget', { targetId }, 15);
  return Number(r && r.windowId) || 0;
}

export async function activateTarget(targetId) {
  if (!targetId) return false;
  const ver = await getVersion();
  if (!ver || !ver.webSocketDebuggerUrl) return false;
  await sendCommand(ver.webSocketDebuggerUrl, 'Target.activateTarget', { targetId }, 15);
  return true;
}

export async function closeTarget(targetId) {
  return httpJson('GET', '/json/close/' + encodeURIComponent(targetId));
}

function runPowerShell(args, timeoutMs) {
  return new Promise((resolve, reject) => {
    execFile(
      'powershell.exe',
      args,
      { timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024, windowsHide: true },
      (err, stdout, stderr) => {
        if (err && !stdout) {
          reject(new Error((stderr || err.message || 'PowerShell 执行失败').trim()));
          return;
        }
        resolve(String(stdout || '').trim());
      }
    );
  });
}

function pickResponse(stdout) {
  const lines = String(stdout || '').split(/\r?\n/).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (!line.startsWith('{')) continue;
    try {
      const obj = JSON.parse(line);
      if (obj.id === 1 || obj.ok === false) return obj;
    } catch { /* 非 JSON 行，继续 */ }
  }
  return null;
}

export async function sendCommand(wsUrl, method, params = {}, timeoutSec = 600) {
  if (!/^ws:\/\/(127\.0\.0\.1|localhost):\d+\//.test(wsUrl)) {
    throw new Error('拒绝连接非本机 CDP 地址');
  }
  // 0.8.10-fixed：优先 Node 原生 WebSocket；Node 可用时不自动 fallback 到 powershell，避免非幂等 CDP 命令双执行。
  if (typeof WebSocket === 'function') {
    return sendCommandNode(wsUrl, method, params, timeoutSec);
  }
  return sendCommandPs(wsUrl, method, params, timeoutSec);
}

function sendCommandNode(wsUrl, method, params = {}, timeoutSec = 600) {
  return new Promise((resolve, reject) => {
    let ws = null;
    let done = false;
    const finish = (fn, v) => { if (done) return; done = true; try { clearTimeout(timer); } catch { /* ignore */ } try { ws && ws.close(); } catch { /* ignore */ } fn(v); };
    const timer = setTimeout(() => finish(reject, new Error('cdp-timeout：CDP WebSocket 超时（' + method + '）')), Math.max(5000, (Number(timeoutSec) || 600) * 1000));
    try {
      ws = new WebSocket(wsUrl);
    } catch (e) {
      finish(reject, e);
      return;
    }
    ws.onopen = () => { try { ws.send(JSON.stringify({ id: 1, method, params })); } catch (e) { finish(reject, e); } };
    ws.onmessage = (ev) => {
      let obj = null;
      try { obj = JSON.parse(String(ev.data)); } catch { return; }
      if (!obj || obj.id !== 1) return;
      if (obj.error) finish(reject, new Error(typeof obj.error === 'string' ? obj.error : JSON.stringify(obj.error)));
      else finish(resolve, obj.result);
    };
    ws.onerror = () => {
      const err = new Error('cdp-disconnected：CDP WebSocket 连接错误（' + method + '；Chrome/页面可能被重启或关闭，会话 cid 已保留，重试即可）');
      err.code = 'cdp-disconnected';
      finish(reject, err);
    };
    ws.onclose = () => {
      const err = new Error('cdp-disconnected：CDP WebSocket 已关闭（' + method + '；Chrome/页面可能被重启或关闭，会话 cid 已保留，重试即可）');
      err.code = 'cdp-disconnected';
      finish(reject, err);
    };
  });
}

async function sendCommandPs(wsUrl, method, params = {}, timeoutSec = 600) {
  fs.mkdirSync(TMP_DIR, { recursive: true });
  const paramsFile = path.join(TMP_DIR, `cdp-${process.pid}-${Date.now()}.json`);
  fs.writeFileSync(paramsFile, JSON.stringify(params), 'utf8');
  try {
    const stdout = await runPowerShell(
      [
        '-NoProfile',
        '-ExecutionPolicy', 'Bypass',
        '-File', PS_SCRIPT,
        '-WsUrl', wsUrl,
        '-Method', method,
        '-ParamsFile', paramsFile,
        '-TimeoutSec', String(timeoutSec),
      ],
      Math.max(30000, (timeoutSec + 15) * 1000)
    );
    const obj = pickResponse(stdout);
    if (!obj) throw new Error('CDP 响应解析失败：' + stdout.slice(0, 300));
    if (obj.ok === false) throw new Error(obj.error || 'CDP 调用失败');
    if (obj.error) throw new Error(JSON.stringify(obj.error));
    return obj.result;
  } finally {
    try { fs.unlinkSync(paramsFile); } catch { /* 忽略清理失败 */ }
  }
}

export async function runCommandsFile(wsUrl, commands, timeoutSec = 600) {
  if (!/^ws:\/\/(127\.0\.0\.1|localhost):\d+\//.test(wsUrl)) {
    throw new Error('拒绝连接非本机 CDP 地址');
  }
  fs.mkdirSync(TMP_DIR, { recursive: true });
  const file = path.join(TMP_DIR, `chain-${process.pid}-${Date.now()}.json`);
  fs.writeFileSync(file, JSON.stringify(commands), 'utf8');
  try {
    const stdout = await runPowerShell(
      [
        '-NoProfile',
        '-ExecutionPolicy', 'Bypass',
        '-File', PS_SCRIPT,
        '-WsUrl', wsUrl,
        '-CommandsFile', file,
        '-TimeoutSec', String(timeoutSec),
      ],
      Math.max(30000, (timeoutSec + 15) * 1000)
    );
    const lines = String(stdout || '').split(/\r?\n/).filter(Boolean);
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i].trim();
      if (!line.startsWith('[')) continue;
      try { return JSON.parse(line); } catch { /* 继续 */ }
    }
    throw new Error('CDP 序列响应解析失败：' + stdout.slice(0, 300));
  } finally {
    try { fs.unlinkSync(file); } catch { /* 忽略 */ }
  }
}

export async function evaluate(wsUrl, expression, timeoutSec = 300) {
  const result = await sendCommand(
    wsUrl,
    'Runtime.evaluate',
    { expression, returnByValue: true, awaitPromise: true, userGesture: true },
    timeoutSec
  );
  if (result && result.exceptionDetails) {
    const d = result.exceptionDetails;
    throw new Error('页面脚本异常：' + (d.exception?.description || d.text || JSON.stringify(d)));
  }
  return result?.result?.value;
}

export async function waitForChatPage({ timeoutSec = 15 } = {}) {
  const deadline = Date.now() + timeoutSec * 1000;
  while (Date.now() < deadline) {
    try {
      const page = await findChatPage();
      if (page) return page;
    } catch { /* CDP 尚未就绪 */ }
    await new Promise((r) => setTimeout(r, 800));
  }
  throw new Error('未找到 chatglm.cn 页面：请重试，仍失败请告知用户/维护者检查 Chrome');
}
