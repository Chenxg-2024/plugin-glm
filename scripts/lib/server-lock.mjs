import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');
const OUTPUT_DIR = path.join(ROOT, 'output');
const LOCK_FILE = path.join(OUTPUT_DIR, 'mcp-server.lock');

function readLock() {
  try { return JSON.parse(fs.readFileSync(LOCK_FILE, 'utf8')); } catch { return null; }
}

export function acquireLock(port, meta = {}) {
  const record = {
    pid: process.pid,
    port: Number(port),
    ownerPid: Number(meta.ownerPid || 0),
    ownerStartedAt: String(meta.ownerStartedAt || ''),
    mode: String(meta.mode || 'detached'),
    version: String(meta.version || ''),
    startedAt: new Date().toISOString(),
  };
  try {
    fs.mkdirSync(OUTPUT_DIR, { recursive: true });
    fs.writeFileSync(LOCK_FILE, JSON.stringify(record), 'utf8');
  } catch { /* 锁失败不阻断 */ }
  return { started: true, pid: process.pid, lock: record };
}

export function releaseLock() {
  try {
    const cur = readLock();
    if (cur && Number(cur.pid) === process.pid) fs.unlinkSync(LOCK_FILE);
  } catch { /* 忽略 */ }
}

export function lockInfo() {
  return readLock();
}
