import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const cfgPath = path.join(os.homedir(), '.config', 'opencode', 'opencode.json');
const mcpScript = path.join(root, 'scripts', 'glm-mcp.mjs');

const useStdio = process.argv.includes('--stdio');
const stampArg = process.argv.find((a) => a.startsWith('--stamp='));
const wantStamp = stampArg ? String(stampArg.slice('--stamp='.length)).replace(/[^0-9A-Za-z._-]/g, '').slice(0, 64) : '';
let mcpHost = '127.0.0.1';
let mcpPort = 9030;
for (const f of ['config.json', 'config.example.json']) {
  try {
    const c = JSON.parse(fs.readFileSync(path.join(root, f), 'utf8').replace(/^\uFEFF/, ''));
    const h = String(c.mcpHost || '').trim().toLowerCase();
    if (['127.0.0.1', 'localhost', '::1', '[::1]'].includes(h)) mcpHost = h;
    const p = Number(c.mcpPort);
    if (Number.isInteger(p) && p > 0 && p < 65536) mcpPort = p;
    break;
  } catch { /* try next */ }
}
const hostForUrl = mcpHost === '::1' ? '[::1]' : mcpHost;
const remoteEntry = {
  type: 'remote',
  url: `http://${hostForUrl}:${mcpPort}/mcp`,
  enabled: true,
};
const stdioEntry = {
  type: 'local',
  command: [process.execPath, mcpScript],
  enabled: true,
};
const entry = useStdio ? stdioEntry : remoteEntry;
const mode = useStdio ? 'stdio' : 'remote';

fs.mkdirSync(path.dirname(cfgPath), { recursive: true });

if (!fs.existsSync(cfgPath)) {
  const cfg = {
    $schema: 'https://opencode.ai/config.json',
    mcp: { 'plugin-glm': entry },
  };
  fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2) + '\n', 'utf8');
  console.log('CREATED ' + mode + ' ' + cfgPath);
  process.exit(0);
}

const raw = fs.readFileSync(cfgPath, 'utf8');
let cfg;
try {
  cfg = JSON.parse(raw);
} catch {
  console.log('PARSE_FAILED');
  process.exit(2);
}

cfg.mcp = cfg.mcp || {};
cfg.mcp['plugin-glm'] = entry;
const stamp = wantStamp || new Date().toISOString().replace(/[:.]/g, '-');
const bakPath = cfgPath + '.bak-' + stamp;
if (!fs.existsSync(bakPath)) fs.copyFileSync(cfgPath, bakPath);
fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2) + '\n', 'utf8');
console.log('INSTALLED ' + mode + ' backup=opencode.json.bak-' + stamp);
