import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { appendRotating } from './log-rotate.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');
const OUTPUT_DIR = path.join(ROOT, 'output');
const LOG_FILE = path.join(OUTPUT_DIR, 'mcp-server.log');

export function log(msg) {
  const line = `${new Date().toISOString()} ${msg}`;
  try {
    appendRotating(LOG_FILE, line, { rootDir: OUTPUT_DIR });
  } catch { /* 忽略日志写入失败 */ }
  process.stderr.write(line + '\n');
}
