import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const src = path.join(root, 'programfiles', 'skills', 'plugin-glm', 'SKILL.md');
const stampArg = process.argv.find((a) => a.startsWith('--stamp='));
const wantStamp = stampArg ? String(stampArg.slice('--stamp='.length)).replace(/[^0-9A-Za-z._-]/g, '').slice(0, 64) : '';
const destDir = path.join(os.homedir(), '.config', 'opencode', 'skills', '工程工具', 'plugin-glm');
const dest = path.join(destDir, 'SKILL.md');

if (!fs.existsSync(src)) {
  console.log('SKILL_SOURCE_MISSING ' + src);
  process.exit(2);
}
fs.mkdirSync(destDir, { recursive: true });
if (fs.existsSync(dest)) {
  const stamp = wantStamp || new Date().toISOString().replace(/[:.]/g, '-');
  const bak = dest + '.bak-' + stamp;
  if (!fs.existsSync(bak)) fs.copyFileSync(dest, bak);
}
fs.copyFileSync(src, dest);
console.log('SKILL_INSTALLED ' + dest);
