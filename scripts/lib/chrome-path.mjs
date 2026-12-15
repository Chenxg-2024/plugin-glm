// 0.8.9 Chrome 可执行文件定位（与 chrome.ps1 的 Find-Chrome 等价）。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const CANDIDATES = [
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  path.join(os.homedir(), 'AppData', 'Local', 'Google', 'Chrome', 'Application', 'chrome.exe'),
];

export function findChromePath(configured = '') {
  const c = String(configured || '').trim();
  if (c && fs.existsSync(c)) return c;
  for (const p of CANDIDATES) {
    try { if (fs.existsSync(p)) return p; } catch { /* ignore */ }
  }
  try {
    const out = execFileSync('where.exe', ['chrome.exe'], { encoding: 'utf8', timeout: 5000, windowsHide: true });
    const first = String(out || '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean)[0];
    if (first && fs.existsSync(first)) return first;
  } catch { /* ignore */ }
  return '';
}
