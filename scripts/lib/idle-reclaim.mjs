// v8：idle 回收标记。只记录最近一次回收，供 glm_status 区分 idle-reclaimed / no-page。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const FILE = path.join(ROOT, 'output', 'idle-reclaim.json');

function readAll() {
  try {
    const j = JSON.parse(fs.readFileSync(FILE, 'utf8').replace(/^\uFEFF/, ''));
    return j && typeof j === 'object' ? j : {};
  } catch { return {}; }
}

function writeAll(data) {
  try {
    fs.mkdirSync(path.dirname(FILE), { recursive: true });
    fs.writeFileSync(FILE, JSON.stringify(data), 'utf8');
  } catch { /* 标记失败不影响回收/任务 */ }
}

export function markIdleReclaim({ agentId = '', targetId = '', cid = '', at = Date.now() } = {}) {
  const key = String(agentId || '_global');
  const data = readAll();
  data[key] = { at: Number(at) || Date.now(), targetId: String(targetId || ''), cid: String(cid || '') };
  // 只保留最近 50 个键，避免文件无限增长。
  const entries = Object.entries(data).sort((a, b) => Number(b[1] && b[1].at || 0) - Number(a[1] && a[1].at || 0));
  writeAll(Object.fromEntries(entries.slice(0, 50)));
}

export function clearIdleReclaim(agentId = '') {
  const key = String(agentId || '_global');
  const data = readAll();
  if (!(key in data)) return;
  delete data[key];
  writeAll(data);
}

export function readIdleReclaim(agentId = '') {
  const data = readAll();
  const hit = data[String(agentId || '_global')] || data._global || null;
  return Number(hit && hit.at) || 0;
}
