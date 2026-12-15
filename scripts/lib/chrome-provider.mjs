// 0.8.9 Chrome 事实采集：CIM 进程 + 端口监听 + CDP /json/version。只采集，不判定。
import http from 'node:http';
import { execFile } from 'node:child_process';

export function httpJson(port, urlPath, timeoutMs = 2000) {
  return new Promise((resolve) => {
    const req = http.request({ host: '127.0.0.1', port, path: urlPath, method: 'GET', timeout: timeoutMs }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => (body += c));
      res.on('end', () => {
        try { resolve({ ok: true, data: JSON.parse(body) }); } catch { resolve({ ok: false, error: 'bad-json' }); }
      });
    });
    req.on('timeout', () => { req.destroy(); resolve({ ok: false, error: 'timeout' }); });
    req.on('error', (e) => resolve({ ok: false, error: String((e && e.message) || e) }));
    req.end();
  });
}

function runPowerShell(script, timeoutMs = 20000) {
  return new Promise((resolve) => {
    execFile('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', script],
      { timeout: timeoutMs, windowsHide: true, maxBuffer: 8 * 1024 * 1024 },
      (err, stdout, stderr) => resolve({ err, stdout: String(stdout || ''), stderr: String(stderr || '') }));
  });
}

export async function collectChromeSnapshot({ cdpPort = 9024 } = {}) {
  const ps = `
[Console]::OutputEncoding=[System.Text.Encoding]::UTF8
$procs = @(Get-CimInstance Win32_Process -Filter "Name='chrome.exe'" -ErrorAction SilentlyContinue | ForEach-Object {
  $ct = ''
  try { $ct = $_.CreationDate.ToUniversalTime().ToString('o') } catch { $ct = '' }
  [pscustomobject]@{ pid=[int]$_.ProcessId; name=[string]$_.Name; cmdline=[string]$_.CommandLine; creationTime=$ct }
})
$conn = @()
try { $conn = @(Get-NetTCPConnection -LocalPort ${Number(cdpPort)} -State Listen -ErrorAction SilentlyContinue |
  Where-Object { $_.LocalAddress -in @('127.0.0.1', '0.0.0.0', '::', '::1') } |
  Select-Object -First 1) } catch { }
$listener = 0
if ($conn.Count -gt 0) { $listener = [int]$conn[0].OwningProcess }
[pscustomobject]@{ processes=$procs; portListenerPid=$listener } | ConvertTo-Json -Depth 5 -Compress
`;
  const r = await runPowerShell(ps);
  let snap = { processes: [], portListenerPid: 0, error: '' };
  if (r.err) snap.error = String(r.err.message || r.err);
  const text = r.stdout.trim();
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start >= 0 && end > start) {
    try {
      const obj = JSON.parse(text.slice(start, end + 1));
      snap.processes = Array.isArray(obj.processes) ? obj.processes : (obj.processes ? [obj.processes] : []);
      snap.portListenerPid = Number(obj.portListenerPid) || 0;
    } catch (e) { snap.error = 'parse: ' + String((e && e.message) || e); }
  } else if (!snap.error) {
    snap.error = 'no-output';
  }
  const probe = await httpJson(cdpPort, '/json/version', 2500);
  snap.cdpProbe = probe.ok ? { ok: true, version: probe.data } : { ok: false, error: probe.error || 'unreachable' };
  return snap;
}

export async function probeCdp(cdpPort = 9024, timeoutMs = 2000) {
  const r = await httpJson(cdpPort, '/json/version', timeoutMs);
  return r.ok ? { ok: true, version: r.data } : { ok: false, error: r.error || 'unreachable' };
}

export async function listPages(cdpPort = 9024) {
  const r = await httpJson(cdpPort, '/json/list', 3000);
  if (!r.ok || !Array.isArray(r.data)) return [];
  return r.data.filter((t) => t && t.type === 'page');
}
