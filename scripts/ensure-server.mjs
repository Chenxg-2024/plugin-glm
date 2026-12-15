import http from 'node:http';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const HEALTH = 'http://127.0.0.1:9030/health';

function argValue(name) {
  const i = process.argv.indexOf(name);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : '';
}

const ownerRaw = Number(argValue('--owner-pid'));
const ownerPid = Number.isFinite(ownerRaw) && ownerRaw > 0 ? Math.floor(ownerRaw) : 0;
const ownerStartedAt = argValue('--owner-started-at');
const wait = process.argv.includes('--wait');
const detach = process.argv.includes('--detach');

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

function getHealth() {
  return new Promise((resolve) => {
    const req = http.get(HEALTH, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { text += c; });
      res.on('end', () => {
        try { resolve(JSON.parse(text)); } catch { resolve(null); }
      });
    });
    req.setTimeout(2000, () => req.destroy(new Error('timeout')));
    req.on('error', () => resolve(null));
  });
}

const current = await getHealth();
if (current && current.ok) {
  console.log(`RUNNING pid=${current.pid} port=${current.port} mode=${current.mode || 'unknown'} ownerPid=${current.ownerPid || 0}`);
  process.exit(0);
}

const childArgs = [path.join(ROOT, 'scripts', 'glm-mcp-server.mjs')];
if (ownerPid > 0) {
  childArgs.push('--owner-pid', String(ownerPid));
  if (ownerStartedAt) childArgs.push('--owner-started-at', ownerStartedAt);
}

function buildStdio() {
  return detach ? 'ignore' : ['ignore', 'ignore', 'ignore'];
}

const child = spawn(process.execPath, childArgs, {
  detached: detach,
  stdio: buildStdio(),
  windowsHide: true,
});

let exited = false;
let exitCode = 0;
child.on('exit', (code) => {
  exited = true;
  exitCode = Number(code || 0);
});

if (detach) child.unref();

for (let i = 0; i < 30; i++) {
  if (exited) break;
  await sleep(500);
  const h = await getHealth();
  if (h && h.ok) {
    console.log(`STARTED pid=${h.pid} port=${h.port} mode=${h.mode || 'unknown'} ownerPid=${h.ownerPid || 0}`);
    if (wait && !detach) {
      if (!exited) await new Promise((resolve) => child.on('exit', resolve));
      process.exit(exitCode || 0);
    }
    process.exit(0);
  }
}

if (exited) {
  console.log(`FAILED child exited code=${exitCode}`);
  process.exit(exitCode || 1);
}
console.log('FAILED');
process.exit(1);
