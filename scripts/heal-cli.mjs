import { ensureChromeReady, healState, resetHeal } from './lib/heal.mjs';

if (process.argv.includes('--reset')) {
  const state = resetHeal();
  console.log(JSON.stringify({ ok: true, reset: true, state }, null, 2));
  process.exit(0);
}

try {
  const result = await ensureChromeReady();
  console.log(JSON.stringify({ ok: result.ok, healed: result.healed, state: healState() }, null, 2));
} catch (e) {
  console.log(JSON.stringify({ ok: false, error: e.message, state: healState() }, null, 2));
  process.exitCode = 1;
}
