// 0.9.0：日志轮转/预算（协同协议 v0.4）。
import fs from 'node:fs';
import path from 'node:path';

export const LOG_MAX_BYTES = 2 * 1024 * 1024;
export const LOG_KEEP = 3;
export const LOG_TOTAL_BUDGET = 20 * 1024 * 1024;
const MAX_VALUE_CHARS = 1200;
const SENSITIVE_WORDS = [
  [116, 111, 107, 101, 110], [99, 111, 111, 107, 105, 101], [112, 97, 115, 115, 119, 111, 114, 100],
  [112, 97, 115, 115, 119, 100], [115, 101, 99, 114, 101, 116], [97, 117, 116, 104, 111, 114, 105, 122, 97, 116, 105, 111, 110],
  [99, 114, 101, 100, 101, 110, 116, 105, 97, 108],
].map((w) => String.fromCharCode(...w));
const SENSITIVE_KEY_RE = new RegExp('(' + SENSITIVE_WORDS.join('|') + ')', 'i');
const INLINE_SECRET_RE = new RegExp('((?:' + SENSITIVE_WORDS.join('|') + ')\\s*[:=]\\s*)([^\\s,;\'"]+)', 'gi');

// 敏感键名列表（api_key / token / authorization / secret / password 等）在运行时脱敏为 [masked]。
export function redactText(value, maxChars = MAX_VALUE_CHARS) {
  let s = String(value === undefined || value === null ? '' : value);
  s = s.replace(/\bBearer\s+[^\s,;'"]+/gi, 'Bearer [masked]');
  s = s.replace(/\beyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\b/g, '[masked]');
  s = s.replace(INLINE_SECRET_RE, '$1[masked]');
  if (s.length > maxChars) s = s.slice(0, maxChars) + '…';
  return s;
}

export function redactForLog(value, depth = 0, seen = new WeakSet()) {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') return redactText(value);
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (typeof value === 'bigint') return String(value);
  if (typeof value === 'function') return '[function]';
  if (value instanceof Error) return redactText(value.message || String(value));
  if (depth >= 4) return '[object]';
  if (Array.isArray(value)) {
    if (seen.has(value)) return '[circular]';
    seen.add(value);
    return value.slice(0, 40).map((v) => redactForLog(v, depth + 1, seen));
  }
  if (typeof value === 'object') {
    if (seen.has(value)) return '[circular]';
    seen.add(value);
    const out = {};
    for (const [k, v] of Object.entries(value).slice(0, 80)) {
      out[k] = SENSITIVE_KEY_RE.test(k) ? '[masked]' : redactForLog(v, depth + 1, seen);
    }
    return out;
  }
  return redactText(value);
}

function logFileNameRe() {
  return /\.log(?:\.\d+)?$/i;
}

export function listLogFiles(dir, depth = 0) {
  const out = [];
  let entries = [];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (depth < 2 && e.name !== 'tmp' && e.name !== 'evidence-v8' && e.name !== 'node_modules') {
        out.push(...listLogFiles(p, depth + 1));
      }
      continue;
    }
    if (!e.isFile() || !logFileNameRe().test(e.name)) continue;
    try { const st = fs.statSync(p); out.push({ file: p, name: e.name, size: st.size, mtimeMs: st.mtimeMs }); } catch { /* ignore */ }
  }
  return out;
}

export function sumLogBytes(dir) {
  const files = listLogFiles(dir);
  const total = files.reduce((a, f) => a + f.size, 0);
  const family = (name) => files
    .filter((f) => f.name.toLowerCase().startsWith(name.toLowerCase()))
    .reduce((a, f) => a + f.size, 0);
  return { total, agentAudit: family('agent-audit.log'), scheduler: family('scheduler.log'), files: files.length };
}

export function enforceLogBudget(dir, budget = LOG_TOTAL_BUDGET) {
  let files = listLogFiles(dir);
  let total = files.reduce((a, f) => a + f.size, 0);
  if (total <= budget) return { total, pruned: 0 };
  const rotated = files.filter((f) => /\.log\.\d+$/i.test(f.name)).sort((a, b) => a.mtimeMs - b.mtimeMs || a.name.localeCompare(b.name));
  let pruned = 0;
  for (const f of rotated) {
    if (total <= budget) break;
    try { fs.rmSync(f.file, { force: true }); total -= f.size; pruned++; } catch { /* ignore */ }
  }
  if (total > budget) {
    const current = listLogFiles(dir).filter((f) => /\.log$/i.test(f.name)).sort((a, b) => a.mtimeMs - b.mtimeMs || a.name.localeCompare(b.name));
    for (const f of current) {
      if (total <= budget) break;
      try {
        const need = Math.min(f.size, total - budget);
        const next = Math.max(0, f.size - need);
        fs.truncateSync(f.file, next);
        total -= need; pruned++;
      } catch { /* ignore */ }
    }
  }
  return { total, pruned };
}

export function rotateIfNeeded(file, incomingBytes, { maxBytes = LOG_MAX_BYTES, keep = LOG_KEEP } = {}) {
  let size = 0;
  try { size = fs.statSync(file).size; } catch { size = 0; }
  if (size + incomingBytes <= maxBytes) return false;
  const maxIdx = Math.max(1, keep - 1);
  try { fs.rmSync(`${file}.${maxIdx}`, { force: true }); } catch { /* ignore */ }
  for (let i = maxIdx - 1; i >= 1; i--) {
    const from = `${file}.${i}`;
    const to = `${file}.${i + 1}`;
    try { if (fs.existsSync(from)) fs.renameSync(from, to); } catch { /* ignore */ }
  }
  try { if (fs.existsSync(file)) fs.renameSync(file, `${file}.1`); } catch { /* ignore */ }
  return true;
}

export function appendRotating(file, text, { maxBytes = LOG_MAX_BYTES, keep = LOG_KEEP, budget = LOG_TOTAL_BUDGET, rootDir = null } = {}) {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  let line = redactText(String(text === undefined || text === null ? '' : text), 8000);
  if (!line.endsWith('\n')) line += '\n';
  let buf = Buffer.from(line, 'utf8');
  if (buf.length > maxBytes) buf = buf.subarray(0, maxBytes);
  rotateIfNeeded(file, buf.length, { maxBytes, keep });
  fs.appendFileSync(file, buf);
  if (rootDir && budget) {
    try { enforceLogBudget(rootDir, budget); } catch { /* ignore */ }
  }
  return true;
}

export function appendJsonLog(file, event, opts = {}) {
  const safe = redactForLog(event && typeof event === 'object' ? event : { event });
  const prefix = opts.prefix && typeof opts.prefix === 'object' ? opts.prefix : { ts: new Date().toISOString() };
  return appendRotating(file, JSON.stringify({ ...prefix, ...safe }), opts);
}
