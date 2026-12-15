// 0.8.9 只读 CDP 探测：不新建页面，只确认 /json/version 与 /json/list。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { probeCdp, listPages } from './lib/chrome-provider.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let cfg = {};
try { cfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8').replace(/^\uFEFF/, '')); } catch { /* ignore */ }
const port = Number(cfg.cdpPort) || 9024;

const v = await probeCdp(port, 2500);
if (!v.ok) {
  process.stdout.write(JSON.stringify({ ok: false, error: v.error || 'cdp-unreachable' }) + '\n');
  process.exitCode = 1;
} else {
  const pages = await listPages(port).catch(() => []);
  process.stdout.write(JSON.stringify({ ok: true, port, pages: pages.length }) + '\n');
  process.exitCode = 0;
}
