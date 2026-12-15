// 0.8.10 启动回归：用户级 Chrome 定位 + 非回环端口监听不得判定为外来占用。
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { findChromePath } from './lib/chrome-path.mjs';
import { collectChromeSnapshot } from './lib/chrome-provider.mjs';
import { classifyChromeSnapshot } from './lib/chrome-guard.mjs';

let pass = 0;
let fail = 0;
const ok = (name, cond, extra = '') => {
  if (cond) { pass++; console.log('PASS', name); } else { fail++; console.log('FAIL', name, extra); }
};

const chrome = findChromePath('');
ok('chrome-path-exists', !!chrome && fs.existsSync(chrome), chrome);

const snap = await collectChromeSnapshot({ cdpPort: 9024 });
const listenerIsChrome = snap.portListenerPid === 0
  || (Array.isArray(snap.processes) && snap.processes.some((p) => Number(p.pid) === Number(snap.portListenerPid)));
ok('port-listener-is-chrome-or-idle', listenerIsChrome, JSON.stringify({ portListenerPid: snap.portListenerPid }));

const testProfile = path.join(os.tmpdir(), 'chrome-profile-test');
const cls = classifyChromeSnapshot({
  processes: [{
    pid: 101,
    name: 'chrome.exe',
    cmdline: 'chrome.exe --remote-debugging-port=9024 --user-data-dir="' + testProfile + '"',
    creationTime: new Date().toISOString(),
  }],
  portListenerPid: 101,
  cdpProbe: { ok: true },
}, { profileDir: testProfile });
ok('non-loopback-listener-not-foreign', !cls.rejectedForeign, JSON.stringify({
  portListenerPid: 101,
  listener: cls.listener && cls.listener.pid,
  mains: cls.mains.map((m) => m.pid),
}));

console.log(JSON.stringify({ pass, fail }));
if (fail > 0) process.exitCode = 1;
