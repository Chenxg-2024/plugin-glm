// 0.8.9 chrome-guard CLI：ensure / reconcile / stop / status。
import { ensureSingleChrome, stopChrome, guardStatus, reconcileChromeLedger, clearChromePaused } from './lib/chrome-guard.mjs';
import { collectChromeSnapshot } from './lib/chrome-provider.mjs';
import { resolveProfile } from './lib/profile.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const cfg = (() => { try { return JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8').replace(/^\uFEFF/, '')); } catch { return {}; } })();

async function main() {
  const cmd = String(process.argv[2] || 'status');
  let out;
  let code = 0;
  try {
    if (cmd === 'ensure') { clearChromePaused(); out = await ensureSingleChrome(); }
    else if (cmd === 'stop') out = await stopChrome(process.argv.includes('--force'));
    else if (cmd === 'status') out = await guardStatus();
    else if (cmd === 'reconcile') {
      const profile = resolveProfile().profileDir;
      const snap = await collectChromeSnapshot({ cdpPort: cfg.cdpPort || 9024 });
      out = { ok: true, entry: reconcileChromeLedger(snap, { profileDir: profile, port: cfg.cdpPort || 9024 }) };
    } else {
      out = { ok: false, error: 'usage: ensure|stop|status|reconcile' };
      code = 1;
    }
  } catch (e) {
    out = { ok: false, error: String((e && e.message) || e) };
    code = 1;
  }
  process.stdout.write(JSON.stringify(out) + '\n');
  if (out && out.action === 'refused') code = 3;
  if (out && out.reason === 'active-tasks') code = 3;
  process.exitCode = code;
}

main();
