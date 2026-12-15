// 0.8.8 插件自启 Chrome 的 PID 台账：启动/停止/重启/交接都写记录。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const FILE = path.join(ROOT, 'output', 'chrome-instances.json');
const LOG = path.join(ROOT, 'output', 'chrome-instances.log');

function read() {
  try {
    const d = JSON.parse(fs.readFileSync(FILE, 'utf8').replace(/^\uFEFF/, ''));
    return d && typeof d === 'object' ? d : { version: 1, nextGeneration: 1, instances: {} };
  } catch { return { version: 1, nextGeneration: 1, instances: {} }; }
}
function write(d) {
  fs.mkdirSync(path.dirname(FILE), { recursive: true });
  const tmp = FILE + '.' + process.pid + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(d, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, FILE);
}
function log(event) {
  try {
    fs.mkdirSync(path.dirname(LOG), { recursive: true });
    try { if (fs.statSync(LOG).size > 10 * 1024 * 1024) fs.renameSync(LOG, LOG + '.1'); } catch { /* ignore */ }
    fs.appendFileSync(LOG, JSON.stringify({ ts: new Date().toISOString(), ...event }) + '\n', 'utf8');
  } catch { /* ignore */ }
}
function alive(pid) {
  try { process.kill(Number(pid), 0); return true; } catch (e) { return e && e.code === 'EPERM'; }
}

export function registerChrome({ pid, profileDir = '', port = 0, owner = 'plugin', reason = 'start' }) {
  const n = Number(pid);
  if (!n) return null;
  const d = read();
  for (const rec of Object.values(d.instances || {})) {
    if (rec && rec.status === 'running' && Number(rec.pid) !== n && !alive(rec.pid)) {
      rec.status = 'lost';
      rec.stoppedAt = new Date().toISOString();
      rec.reason = 'pid-gone';
      log({ action: 'lost', pid: rec.pid, generation: rec.generation });
    }
  }
  const generation = Number(d.nextGeneration) || 1;
  d.nextGeneration = generation + 1;
  d.instances[n] = {
    pid: n,
    generation,
    profileDir: String(profileDir || ''),
    port: Number(port) || 0,
    owner: String(owner || 'plugin'),
    status: 'running',
    startedAt: new Date().toISOString(),
    stoppedAt: '',
    reason: String(reason || ''),
  };
  write(d);
  log({ action: 'register', pid: n, generation, profileDir, port, owner, reason });
  return d.instances[n];
}

export function markStopped(pid, reason = 'stop') {
  const n = Number(pid); const d = read(); const rec = d.instances[n];
  if (!rec) return null;
  rec.status = 'stopped'; rec.stoppedAt = new Date().toISOString(); rec.reason = String(reason || 'stop');
  write(d); log({ action: 'stop', pid: n, generation: rec.generation, reason });
  return rec;
}

export function reconcileChrome() {
  const d = read(); const changed = [];
  for (const rec of Object.values(d.instances || {})) {
    if (rec.status === 'running' && !alive(rec.pid)) {
      rec.status = 'lost'; rec.stoppedAt = new Date().toISOString(); rec.reason = 'pid-gone';
      changed.push(rec); log({ action: 'lost', pid: rec.pid, generation: rec.generation });
    }
  }
  if (changed.length) write(d);
  return changed;
}

export function listChromeInstances() {
  return read();
}

export function instanceFile() { return FILE; }
