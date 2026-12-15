import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const src = path.join(root, 'programfiles', 'skills', 'plugin-glm', 'SKILL.md');
const destDir = path.join(os.homedir(), '.config', 'opencode', 'skills', '工程工具', 'plugin-glm');
const dest = path.join(destDir, 'SKILL.md');

if (!fs.existsSync(src)) {
  console.log('SKILL_SOURCE_MISSING ' + src);
  process.exit(2);
}
fs.mkdirSync(destDir, { recursive: true });
fs.copyFileSync(src, dest);
console.log('SKILL_INSTALLED ' + dest);
