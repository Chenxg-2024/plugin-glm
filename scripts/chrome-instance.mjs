// chrome-instance CLI：list / reconcile / register / stop。
import { registerChrome, markStopped, reconcileChrome, listChromeInstances } from './lib/chrome-registry.mjs';

const cmd = String(process.argv[2] || 'list');
const arg = (name, d = '') => {
  const i = process.argv.indexOf(name);
  return i >= 0 ? String(process.argv[i + 1] || d) : d;
};
if (cmd === 'list') {
  console.log(JSON.stringify(listChromeInstances(), null, 2));
} else if (cmd === 'reconcile') {
  console.log(JSON.stringify(reconcileChrome(), null, 2));
} else if (cmd === 'register') {
  console.log(JSON.stringify(registerChrome({
    pid: arg('--pid'), profileDir: arg('--profile'), port: arg('--port'), owner: arg('--owner', 'plugin'), reason: arg('--reason', 'start'),
  }), null, 2));
} else if (cmd === 'stop') {
  console.log(JSON.stringify(markStopped(arg('--pid'), arg('--reason', 'cli-stop')), null, 2));
} else {
  console.log('usage: node scripts/chrome-instance.mjs <list|reconcile|register --pid <pid> [--profile <dir>] [--port <port>] [--owner plugin|test] [--reason <text>]|stop --pid <pid> [--reason <text>]>');
  process.exitCode = 1;
}
