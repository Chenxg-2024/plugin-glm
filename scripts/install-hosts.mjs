// Author: Ansel · Chen
// 0.11.6-fixed-r1 宿主注册/探测/校验/卸载 CLI（供 install.ps1 与测试调用）
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { HOST_IDS, detectHosts, registerAll, verifyHosts, unregisterHost } from './lib/host-registry.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const argv = process.argv.slice(2);
const opt = { mode: 'detect', hosts: [], target: ROOT, home: '', port: 9030, stamp: '', hermesBin: '' };
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === '--detect') opt.mode = 'detect';
  else if (a === '--register') opt.mode = 'register';
  else if (a === '--verify') opt.mode = 'verify';
  else if (a === '--uninstall') opt.mode = 'uninstall';
  else if (a === '--hosts') opt.hosts = String(argv[++i] || '').split(',').map((s) => s.trim()).filter(Boolean);
  else if (a === '--target') opt.target = path.resolve(String(argv[++i] || ROOT));
  else if (a === '--home') opt.home = String(argv[++i] || '');
  else if (a === '--port') opt.port = Number(argv[++i]) || 9030;
  else if (a === '--stamp') opt.stamp = String(argv[++i] || '');
  else if (a === '--hermes-bin') opt.hermesBin = String(argv[++i] || '');
  else if (a === '--json') { /* default json output */ }
  else if (a === '--help' || a === '-h') { console.log('用法: node install-hosts.mjs --detect|--register|--verify|--uninstall [--hosts a,b] [--target dir] [--home dir] [--port n] [--stamp s] [--hermes-bin p]'); process.exit(0); }
}
const unknown = opt.hosts.filter((h) => !HOST_IDS.includes(h));
const readVersion = () => { try { return String(JSON.parse(fs.readFileSync(path.join(opt.target, 'package.json'), 'utf8').replace(/^\uFEFF/, '')).version || ''); } catch { return ''; } };
const skillSource = path.join(opt.target, 'programfiles', 'skills', 'plugin-glm', 'SKILL.md');
const common = { home: opt.home, targetDir: opt.target, port: opt.port, version: readVersion(), skillSource, hermesBin: opt.hermesBin, stamp: opt.stamp || new Date().toISOString().replace(/[:.]/g, '-') };

try {
  if (opt.mode === 'detect') {
    const hosts = detectHosts({ home: opt.home });
    console.log(JSON.stringify({ ok: true, mode: 'detect', home: opt.home || '(default)', hosts, summary: { detected: hosts.filter((h) => h.present).length } }));
    process.exit(0);
  }
  if (unknown.length) { console.log(JSON.stringify({ ok: false, mode: opt.mode, error: 'unsupported-host:' + unknown.join(','), results: [] })); process.exit(2); }
  if (opt.mode === 'register') {
    const res = registerAll({ ...common, ids: opt.hosts.length ? opt.hosts : null });
    console.log(JSON.stringify({ ok: true, mode: 'register', ...res }));
    process.exit(0);
  }
  if (opt.mode === 'verify') {
    const results = verifyHosts(opt.hosts, common);
    const ok = results.every((r) => r.status !== 'FAILED');
    console.log(JSON.stringify({ ok, mode: 'verify', results }));
    process.exit(ok ? 0 : 1);
  }
  if (opt.mode === 'uninstall') {
    const hosts = opt.hosts.length ? opt.hosts : detectHosts({ home: opt.home }).filter((h) => h.present).map((h) => h.id);
    const results = hosts.map((id) => unregisterHost(id, common));
    console.log(JSON.stringify({ ok: results.every((r) => r.status !== 'FAILED'), mode: 'uninstall', results }));
    process.exit(0);
  }
  console.log(JSON.stringify({ ok: false, error: 'unknown-mode' }));
  process.exit(2);
} catch (e) {
  console.log(JSON.stringify({ ok: false, mode: opt.mode, error: String((e && e.message) || e).slice(0, 200), results: [] }));
  process.exit(1);
}
