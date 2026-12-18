import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const AGENTS_FILE = path.join(ROOT, 'output', 'agents.json');
function healthUrl() {
  try {
    const c = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8').replace(/^\uFEFF/, ''));
    const rawHost = String(c.mcpHost || '127.0.0.1').trim().toLowerCase();
    const host = ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(rawHost) ? rawHost : '127.0.0.1';
    const hp = host === '::1' ? '[::1]' : host;
    const portN = Number(c.mcpPort);
    const port = Number.isInteger(portN) && portN > 0 && portN < 65536 ? portN : 9030;
    return `http://${hp}:${port}/health`;
  } catch { return 'http://127.0.0.1:9030/health'; }
}
function normPath(p) {
  return String(p || '').replace(/\//g, '\\').replace(/\\+$/g, '').toLowerCase();
}
function isPluginHealth(h) {
  return !!(h && h.ok === true && h.plugin === 'plugin-glm' && h.root && normPath(h.root) === normPath(ROOT));
}

function getHealth() {
  return new Promise((resolve) => {
    const req = http.get(healthUrl(), (res) => {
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

function readAgents() {
  try {
    const obj = JSON.parse(fs.readFileSync(AGENTS_FILE, 'utf8'));
    return { agents: obj.agents || {}, error: '' };
  } catch (e) { return { agents: {}, error: 'agents.json: ' + String((e && e.message) || e) }; }
}

const rawHealth = await getHealth();
const health = isPluginHealth(rawHealth) ? rawHealth : null;
const foreignHealth = rawHealth && !health ? rawHealth : null;
const localResult = readAgents();
const local = localResult.agents;
const json = process.argv.includes('--json');

function readTabs() {
  try {
    const obj = JSON.parse(fs.readFileSync(path.join(ROOT, 'output', 'tabs.json'), 'utf8'));
    return { tabs: obj.tabs || {}, error: '' };
  } catch (e) {
    return { tabs: {}, error: 'tabs.json: ' + String((e && e.message) || e) };
  }
}

const tabsResult = readTabs();
const tabs = tabsResult.tabs;
const cfg = (() => {
  try { return JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8').replace(/^\uFEFF/, '')); } catch { return {}; }
})();
const ttlDays = Math.max(1, Number(cfg.sessionTtlDays) || 7);
const readError = [localResult.error, tabsResult.error].filter(Boolean).join('; ');
const staleAgents = Object.entries(local).filter(([, r]) => {
  if (!r) return false;
  const base = Date.parse(r.lastUsedAt || r.createdAt || '') || 0;
  if (!base) return false;
  return Date.now() - base >= ttlDays * 86400000;
}).map(([id]) => id);
const tabsSummary = { managed: Object.keys(tabs).length, staleAgents: staleAgents.length, readError };

if (!health) {
  if (json) console.log(JSON.stringify({ ok: false, running: false, foreignHealth: foreignHealth ? { plugin: foreignHealth.plugin || '', version: foreignHealth.version || '', root: foreignHealth.root || '' } : null, agents: local }, null, 2));
  else console.log(foreignHealth ? ('MCP server: foreign health on port (not plugin-glm this root)') : 'MCP server: not running');
  process.exit(0);
}

const ids = Array.isArray(health.agents) ? health.agents : Object.keys(local);
const rows = ids.map((id) => ({
  agentId: id,
  targetId: local[id]?.targetId || '(remote)',
  updatedAt: local[id]?.updatedAt || '',
}));
const lock = health.lock || {};
const mode = health.mode || lock.mode || 'unknown';
const ownerPid = Number(health.ownerPid || lock.ownerPid || 0);
const ownerStartedAt = health.ownerStartedAt || lock.ownerStartedAt || '';
const bound = health.bound !== undefined ? Boolean(health.bound) : mode === 'bound';

if (json) {
  console.log(JSON.stringify({
    ok: true,
    running: true,
    mode,
    ownerPid,
    ownerStartedAt,
    bound,
    health,
    agents: rows,
    tabs: tabsSummary,
    staleAgents,
  }, null, 2));
  process.exit(0);
}

console.log('plugin-glm MCP server');
console.log(`  pid: ${health.pid}  port: ${health.port}  version: ${health.version}`);
console.log(`  mode: ${mode}  ownerPid: ${ownerPid}  bound: ${bound}`);
console.log(`  uptime: ${health.uptimeSec}s  rss: ${health.rssMB || 0} MB`);
console.log(`  agents: ${rows.length}/${health.maxAgents || 8}`);
console.log(`  tabs: managed=${tabsSummary.managed}  staleAgents=${tabsSummary.staleAgents}`);
for (const row of rows) {
  console.log(`    - ${row.agentId}  target=${row.targetId}  updated=${row.updatedAt}`);
}
