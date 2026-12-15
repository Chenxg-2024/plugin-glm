import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const cfgPath = path.join(os.homedir(), '.config', 'opencode', 'opencode.json');
const mcpScript = path.join(root, 'scripts', 'glm-mcp.mjs');

const useStdio = process.argv.includes('--stdio');
const remoteEntry = {
  type: 'remote',
  url: 'http://127.0.0.1:9030/mcp',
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
const stamp = new Date().toISOString().replace(/[:.]/g, '-');
fs.copyFileSync(cfgPath, cfgPath + '.bak-' + stamp);
fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2) + '\n', 'utf8');
console.log('INSTALLED ' + mode + ' backup=opencode.json.bak-' + stamp);
