// profile CLI：解析/迁移/设置/恢复默认。输出 JSON 供 PowerShell 消费。
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  resolveProfile,
  ensureProfile,
  setProfile,
  resetProfile,
  defaultProfileDir,
} from './lib/profile.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);

function has(flag) {
  return args.includes(flag);
}

function valueOf(flag) {
  const i = args.indexOf(flag);
  if (i < 0) return '';
  return args[i + 1] && !args[i + 1].startsWith('--') ? args[i + 1] : '';
}

function usage() {
  console.error([
    '用法：node scripts/profile.mjs [选项]',
    '  --status | --json       只解析并输出当前 profile',
    '  --ensure                解析、首次迁移、创建目录',
    '  --set <dir>             设置并保存 profile',
    '  --default               恢复默认 ' + defaultProfileDir() + ' 并保存',
    '  --reset                 删除 profile.json，回到默认解析',
    '  --cli <dir>             临时覆盖，不写入（优先级最高）',
  ].join('\n'));
}

try {
  const cliDir = valueOf('--cli');
  let result;

  if (has('--set')) {
    const dir = valueOf('--set');
    if (!dir) throw new Error('--set 需要目录参数');
    result = setProfile(dir, { root: ROOT });
  } else if (has('--default')) {
    result = setProfile(defaultProfileDir(), { root: ROOT, source: 'default' });
  } else if (has('--reset')) {
    result = resetProfile({ root: ROOT });
  } else if (has('--ensure')) {
    result = ensureProfile({ root: ROOT, cliDir });
  } else if (has('--status') || has('--json')) {
    result = resolveProfile({ root: ROOT, cliDir });
  } else {
    usage();
    process.exitCode = 0;
  }

  if (result) {
    console.log(JSON.stringify(result, null, 2));
  }
} catch (err) {
  console.error('[profile] ' + (err && err.message ? err.message : String(err)));
  process.exitCode = 2;
}
