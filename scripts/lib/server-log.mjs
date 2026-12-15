import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');
const OUTPUT_DIR = path.join(ROOT, 'output');
const LOG_FILE = path.join(OUTPUT_DIR, 'mcp-server.log');
const MAX_LOG_BYTES = 5 * 1024 * 1024;
const LOG_KEEP = 3;

function rotateLog() {
  try {
    if (!fs.existsSync(LOG_FILE)) return;
    if (fs.statSync(LOG_FILE).size < MAX_LOG_BYTES) return;
    for (let i = LOG_KEEP - 1; i >= 1; i--) {
      const from = LOG_FILE + '.' + i;
      const to = LOG_FILE + '.' + (i + 1);
      if (fs.existsSync(from)) {
        if (fs.existsSync(to)) fs.unlinkSync(to);
        fs.renameSync(from, to);
      }
    }
    if (fs.existsSync(LOG_FILE + '.1')) fs.unlinkSync(LOG_FILE + '.1');
    fs.renameSync(LOG_FILE, LOG_FILE + '.1');
  } catch { /* 忽略轮转失败 */ }
}

export function log(msg) {
  const line = `${new Date().toISOString()} ${msg}`;
  try {
    fs.mkdirSync(OUTPUT_DIR, { recursive: true });
    rotateLog();
    fs.appendFileSync(LOG_FILE, line + '\n', 'utf8');
  } catch { /* 忽略 */ }
  process.stderr.write(line + '\n');
}
