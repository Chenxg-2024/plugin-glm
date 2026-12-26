// Author: Ansel · Chen
// 0.11.6-fixed-r1 宿主 MCP 注册适配器（6 类标准宿主，与 ALM mcp-hosts 对齐；失败不阻断安装）
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

export const HOST_IDS = ['opencode', 'codex', 'workbuddy', 'pi', 'loomy', 'hermes'];
export const HOST_NAMES = { opencode: 'OpenCode', codex: 'Codex', workbuddy: 'WorkBuddy', pi: 'Pi', loomy: 'Loomy', hermes: 'Hermes' };
const ENTRY_ID = 'plugin-glm';
const BLOCK_BEGIN = '# ── plugin-glm begin ──';
const BLOCK_END = '# ── plugin-glm end ──';

function safeHome(home) { return path.resolve(String(home || os.homedir())); }
function exists(p) { try { return fs.existsSync(p); } catch { return false; } }
function commandExists(cmd) {
  try {
    const r = os.platform() === 'win32'
      ? spawnSync('where', [cmd], { encoding: 'utf8', timeout: 3000, windowsHide: true })
      : spawnSync('sh', ['-c', 'command -v ' + cmd], { encoding: 'utf8', timeout: 3000 });
    return r.status === 0 && !r.error;
  } catch { return false; }
}
function parseJsonc(text) {
  let t = String(text || '').replace(/^\uFEFF/, '');
  if (!t.trim()) return {};
  try { return JSON.parse(t); } catch { /* strip comments */ }
  let out = '';
  let inStr = false; let esc = false;
  for (let i = 0; i < t.length; i++) {
    const c = t[i];
    if (inStr) { out += c; if (esc) esc = false; else if (c === '\\') esc = true; else if (c === '"') inStr = false; continue; }
    if (c === '"') { inStr = true; out += c; continue; }
    if (c === '/' && t[i + 1] === '/') { while (i < t.length && t[i] !== '\n') i++; out += '\n'; continue; }
    if (c === '/' && t[i + 1] === '*') { i += 2; while (i < t.length && !(t[i] === '*' && t[i + 1] === '/')) i++; i++; continue; }
    out += c;
  }
  out = out.replace(/,\s*([}\]])/g, '$1');
  return JSON.parse(out);
}
function atomicWrite(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.' + process.pid + '.' + Date.now().toString(36) + '.tmp';
  fs.writeFileSync(tmp, text, 'utf8');
  try { fs.renameSync(tmp, file); } catch { try { fs.writeFileSync(file, text, 'utf8'); fs.rmSync(tmp, { force: true }); } catch { /* ignore */ } }
}
function backup(file, stamp) {
  if (!exists(file)) return '';
  const bak = file + '.bak-' + (stamp || 'install');
  try { if (!exists(bak)) fs.copyFileSync(file, bak); return bak; } catch { return ''; }
}
function restore(file, bak) {
  try {
    if (bak && exists(bak)) { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.copyFileSync(bak, file); }
    else if (!bak && exists(file)) fs.rmSync(file, { force: true });
  } catch { /* ignore */ }
}

function resolveLoomyRoot(home, allowPublic) {
  const roots = [];
  if (allowPublic) {
    try {
      const pub = path.join(path.dirname(path.dirname(home)), 'Public', 'Loomy');
      for (const name of fs.readdirSync(pub)) roots.push(path.join(pub, name));
    } catch { /* ignore */ }
  }
  roots.push(path.join(home, '.local', 'share', 'loomy'), path.join(home, '.config', 'loomy-opencode'), path.join(home, '.config', 'loomy'));
  for (const root of roots) {
    for (const rel of [path.join('opencode', 'opencode.json'), 'opencode.json']) {
      const p = path.join(root, rel);
      if (exists(p)) return { root, configPath: p };
    }
  }
  for (const root of roots) {
    if (exists(root)) return { root, configPath: path.join(root, 'opencode', 'opencode.json') };
  }
  return null;
}

export function hostDescriptor(id, { home = '' } = {}) {
  const h = safeHome(home);
  const allowPublic = !home;
  if (!HOST_IDS.includes(id)) return null;
  const base = { id, name: HOST_NAMES[id] };
  if (id === 'opencode') {
    const dir = path.join(h, '.config', 'opencode');
    const cfg = path.join(dir, 'opencode.json');
    const present = exists(dir) || exists(cfg) || commandExists('opencode');
    return { ...base, kind: 'json', objectKey: 'mcp', configPath: cfg, transport: 'remote', present, skillPath: path.join(dir, 'skills', '工程工具', 'plugin-glm', 'SKILL.md') };
  }
  if (id === 'codex') {
    const dir = path.join(h, '.codex');
    const cfg = path.join(dir, 'config.toml');
    return { ...base, kind: 'toml', configPath: cfg, transport: 'stdio', present: exists(dir) || exists(cfg) || commandExists('codex'), skillPath: path.join(dir, 'skills', 'plugin-glm', 'SKILL.md') };
  }
  if (id === 'workbuddy') {
    const dir = path.join(h, '.workbuddy');
    return { ...base, kind: 'json', objectKey: 'mcpServers', configPath: path.join(dir, 'settings.json'), transport: 'stdio', present: exists(dir) || exists(path.join(dir, 'settings.json')), skillPath: path.join(dir, 'skills', 'plugin-glm', 'SKILL.md'), pluginFile: path.join(dir, 'plugins', 'mcp', 'plugin-glm', '.codebuddy-plugin', 'plugin.json') };
  }
  if (id === 'pi') {
    const dir = path.join(h, '.pi', 'agent');
    return { ...base, kind: 'json', objectKey: 'mcpServers', configPath: path.join(dir, 'mcp.json'), transport: 'stdio', present: exists(dir) || exists(path.join(dir, 'mcp.json')), skillPath: path.join(dir, 'skills', 'plugin-glm', 'SKILL.md') };
  }
  if (id === 'loomy') {
    const found = resolveLoomyRoot(h, allowPublic);
    const cfg = found ? found.configPath : path.join(h, '.config', 'loomy-opencode', 'opencode.json');
    return { ...base, kind: 'json', objectKey: 'mcp', configPath: cfg, transport: 'remote', present: !!found, skillPath: path.join(path.dirname(cfg), 'skills', 'plugin-glm', 'SKILL.md') };
  }
  return { ...base, kind: 'hermes', configPath: 'hermes mcp', transport: 'stdio', present: exists(path.join(h, '.hermes')) || commandExists('hermes'), skillPath: path.join(h, '.hermes', 'skills', 'plugin-glm', 'SKILL.md') };
}

export function detectHosts(opts = {}) {
  return HOST_IDS.map((id) => hostDescriptor(id, opts)).filter(Boolean).map((d) => ({ id: d.id, name: d.name, present: !!d.present, configPath: d.configPath, transport: d.transport, skillPath: d.skillPath }));
}

function entryFor(d, { port }) {
  if (d.transport === 'remote') return { type: 'remote', url: 'http://127.0.0.1:' + Number(port || 9030) + '/mcp', enabled: true };
  return { command: 'node', args: [d.mcpJs] };
}
function readJsonHost(d) {
  if (!exists(d.configPath)) return { obj: {}, raw: '' };
  const raw = fs.readFileSync(d.configPath, 'utf8');
  const obj = parseJsonc(raw);
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) throw new Error('root-not-object');
  return { obj, raw };
}
function readEntry(d, obj) {
  const c = obj && obj[d.objectKey];
  return c && typeof c === 'object' && !Array.isArray(c) ? c[ENTRY_ID] : undefined;
}
function verifyEntry(d, expected) {
  if (d.kind === 'toml') {
    const text = exists(d.configPath) ? fs.readFileSync(d.configPath, 'utf8') : '';
    const ok = text.includes(BLOCK_BEGIN) && text.includes(BLOCK_END) && text.includes('[mcp_servers.' + ENTRY_ID + ']') && (text.includes(expected.mcpJs) || text.includes(expected.mcpJs.replace(/\\/g, '\\\\')));
    return { ok: !!ok, detail: ok ? '' : 'toml-block-missing' };
  }
  const { obj } = readJsonHost(d);
  const got = readEntry(d, obj);
  if (!got) return { ok: false, detail: 'entry-missing' };
  if (expected.transport === 'remote') return { ok: got.type === 'remote' && got.url === expected.url && got.enabled === true, detail: 'entry-mismatch' };
  return { ok: got.command === 'node' && Array.isArray(got.args) && got.args.includes(expected.mcpJs), detail: 'entry-mismatch' };
}
function installSkill(d, skillSource) {
  if (!skillSource || !exists(skillSource)) throw new Error('skill-source-missing');
  fs.mkdirSync(path.dirname(d.skillPath), { recursive: true });
  if (exists(d.skillPath)) backup(d.skillPath, 'install');
  fs.copyFileSync(skillSource, d.skillPath);
}

function runHermes(mode, { mcpJs, hermesBin } = {}) {
  const bin = String(hermesBin || 'hermes');
  const args = mode === 'add'
    ? 'mcp add ' + ENTRY_ID + ' --command node --args ' + JSON.stringify(mcpJs || '')
    : 'mcp remove ' + ENTRY_ID;
  const cmd = '"' + bin + '" ' + args;
  const r = spawnSync(cmd, { shell: true, encoding: 'utf8', timeout: 15000, windowsHide: true });
  return { ok: r.status === 0 && !r.error, status: r.status, error: String(r.error ? r.error.message : (r.stderr || '')).slice(0, 200) };
}

export function registerHost(id, { home = '', targetDir = '', port = 9030, version = '', skillSource = '', stamp = '', hermesBin = '' } = {}) {
  const d = hostDescriptor(id, { home });
  if (!d) return { id, status: 'SKIP', error: 'unsupported-host' };
  if (!d.present) return { id, status: 'SKIP', error: 'not-detected', path: d.configPath, transport: d.transport, skill: d.skillPath };
  d.mcpJs = path.join(targetDir, 'scripts', 'glm-mcp.mjs');
  const entry = entryFor(d, { port });
  const result = { id, status: 'FAILED', path: d.configPath, transport: d.transport, skill: d.skillPath, error: '' };
  let bak = '';
  try {
    if (d.kind === 'toml') {
      const text = exists(d.configPath) ? fs.readFileSync(d.configPath, 'utf8') : '';
      if (/^\s*\[mcp_servers\.plugin-glm\]\s*$/m.test(text) && !text.includes(BLOCK_BEGIN)) throw new Error('unmarked-existing-table');
    } else if (d.kind === 'json') {
      const { obj } = readJsonHost(d);
      if (obj[d.objectKey] !== undefined && (typeof obj[d.objectKey] !== 'object' || Array.isArray(obj[d.objectKey]))) throw new Error('object-key-not-object');
    } else if (d.kind === 'hermes') {
      if (!commandExists(hermesBin || 'hermes') && !hermesBin) throw new Error('hermes-cli-missing');
    }
    if (d.kind === 'hermes') {
      const r = runHermes('add', { mcpJs: d.mcpJs, hermesBin });
      if (!r.ok) throw new Error('hermes-add-failed(exit=' + r.status + ')');
    } else if (d.kind === 'toml') {
      bak = backup(d.configPath, stamp);
      const old = exists(d.configPath) ? fs.readFileSync(d.configPath, 'utf8') : '';
      const block = [BLOCK_BEGIN, '[mcp_servers.plugin-glm]', 'command = "node"', 'args = [' + JSON.stringify(d.mcpJs) + ']', BLOCK_END].join('\n');
      const esc = BLOCK_BEGIN.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); const escEnd = BLOCK_END.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const re = new RegExp(esc + '[\\s\\S]*?' + escEnd);
      const next = re.test(old) ? old.replace(re, block) : (old.replace(/\s+$/, '') + (old.trim() ? '\n\n' : '') + block + '\n');
      atomicWrite(d.configPath, next);
    } else {
      bak = backup(d.configPath, stamp);
      const { obj } = exists(d.configPath) ? readJsonHost(d) : { obj: {} };
      const prev = obj[d.objectKey] && typeof obj[d.objectKey] === 'object' && !Array.isArray(obj[d.objectKey]) ? obj[d.objectKey] : {};
      atomicWrite(d.configPath, JSON.stringify({ ...obj, [d.objectKey]: { ...prev, [ENTRY_ID]: entry } }, null, 2) + '\n');
      if (d.pluginFile) {
        const pf = { name: ENTRY_ID, version: String(version || ''), mcpServers: { [ENTRY_ID]: entry } };
        atomicWrite(d.pluginFile, JSON.stringify(pf, null, 2) + '\n');
      }
    }
    const expected = { targetDir, transport: d.transport, url: entry.url, mcpJs: d.mcpJs };
    if (d.kind === 'hermes') {
      if (!runHermes('add', { mcpJs: d.mcpJs, hermesBin }).ok) throw new Error('hermes-verify-failed');
    } else {
      const v = verifyEntry(d, expected);
      if (!v.ok) throw new Error('verify-failed:' + v.detail);
    }
    installSkill(d, skillSource);
    result.status = 'OK';
  } catch (e) {
    result.error = String((e && e.message) || e).slice(0, 160);
    result.status = 'FAILED';
    if (d.kind !== 'hermes') restore(d.configPath, bak || '');
  }
  return result;
}

export function verifyHosts(ids, opts = {}) {
  const out = [];
  const list = Array.isArray(ids) && ids.length ? ids : HOST_IDS;
  for (const id of list) {
    const d = hostDescriptor(id, { home: opts.home || '' });
    if (!d) { out.push({ id, status: 'FAILED', error: 'unsupported-host' }); continue; }
    if (!d.present) { out.push({ id, status: 'SKIP', error: 'not-detected' }); continue; }
    try {
      const skillOk = exists(d.skillPath);
      if (d.kind === 'hermes') { out.push({ id, status: skillOk ? 'OK' : 'FAILED', transport: d.transport, skill: d.skillPath, error: skillOk ? '' : 'skill-missing' }); continue; }
      d.mcpJs = path.join(opts.targetDir || '', 'scripts', 'glm-mcp.mjs');
      const expected = { transport: d.transport, url: 'http://127.0.0.1:' + Number(opts.port || 9030) + '/mcp', mcpJs: d.mcpJs };
      const v = verifyEntry(d, expected);
      out.push({ id, status: v.ok && skillOk ? 'OK' : 'FAILED', path: d.configPath, transport: d.transport, skill: d.skillPath, error: v.ok ? (skillOk ? '' : 'skill-missing') : v.detail });
    } catch (e) { out.push({ id, status: 'FAILED', error: String((e && e.message) || e).slice(0, 120) }); }
  }
  return out;
}

export function unregisterHost(id, { home = '', targetDir = '', hermesBin = '' } = {}) {
  const d = hostDescriptor(id, { home });
  if (!d) return { id, status: 'SKIP', error: 'unsupported-host' };
  if (!d.present) return { id, status: 'SKIP', error: 'not-detected' };
  const res = { id, status: 'OK', removed: false, error: '' };
  try {
    if (d.kind === 'hermes') { const r = runHermes('remove', { mcpJs: targetDir, hermesBin }); res.removed = r.ok; }
    else if (exists(d.configPath)) {
      if (d.kind === 'toml') {
        backup(d.configPath, 'uninstall');
        const old = fs.readFileSync(d.configPath, 'utf8');
        const esc = BLOCK_BEGIN.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); const escEnd = BLOCK_END.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const re = new RegExp('\\n?' + esc + '[\\s\\S]*?' + escEnd + '\\n?');
        if (re.test(old)) { atomicWrite(d.configPath, old.replace(re, '\n')); res.removed = true; }
      } else {
        const { obj } = readJsonHost(d);
        if (readEntry(d, obj) !== undefined) {
          backup(d.configPath, 'uninstall');
          delete obj[d.objectKey][ENTRY_ID];
          atomicWrite(d.configPath, JSON.stringify(obj, null, 2) + '\n');
          res.removed = true;
        }
      }
      if (d.pluginFile && exists(d.pluginFile)) { try { fs.rmSync(d.pluginFile, { force: true }); } catch { /* ignore */ } }
    }
    if (exists(d.skillPath)) { try { fs.rmSync(d.skillPath, { force: true }); res.removed = true; } catch { /* ignore */ } }
  } catch (e) { res.status = 'FAILED'; res.error = String((e && e.message) || e).slice(0, 120); }
  return res;
}

export function registerAll({ home = '', targetDir = '', port = 9030, version = '', skillSource = '', ids = null, stamp = '', hermesBin = '' } = {}) {
  const detected = detectHosts({ home });
  const wanted = Array.isArray(ids) && ids.length ? ids.filter((id) => HOST_IDS.includes(id)) : detected.map((x) => x.id);
  const results = [];
  for (const id of wanted) {
    if (Array.isArray(ids) && ids.length && !detected.find((x) => x.id === id && x.present)) {
      results.push({ id, status: 'SKIP', error: 'not-detected' });
      continue;
    }
    results.push(registerHost(id, { home, targetDir, port, version, skillSource, stamp, hermesBin }));
  }
  const summary = { total: results.length, ok: results.filter((r) => r.status === 'OK').length, failed: results.filter((r) => r.status === 'FAILED').length, skipped: results.filter((r) => r.status === 'SKIP').length, detected: detected.filter((x) => x.present).length };
  return { ok: true, summary, results, detected };
}
