// 0.11.6 selfActionLog：插件自身关页/导航/删除动作环形记录，保留 5 分钟（供停止来源矩阵判定）
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
let FILE = path.join(ROOT, 'output', 'self-action-log.json');
let NOW_FN = () => Date.now();
export const SELF_ACTION_TTL_MS = 5 * 60 * 1000;
export const SELF_ACTION_MAX = 200;
export function configureSelfActionLog({ file = '', now = null } = {}) {
  if (file) FILE = path.resolve(ROOT, file);
  if (typeof now === 'function') NOW_FN = now;
  else if (now === null) NOW_FN = () => Date.now();
}
export function selfActionLogPath() { return FILE; }
export function resetSelfActionLog() { try { fs.rmSync(FILE, { force: true }); } catch { /* ignore */ } }
export function readSelfActions(now = NOW_FN()) {
  try {
    const arr = JSON.parse(fs.readFileSync(FILE, 'utf8').replace(/^\uFEFF/, ''));
    if (!Array.isArray(arr)) return [];
    return arr.filter((x) => x && (now - Number(x.ts || 0)) <= SELF_ACTION_TTL_MS);
  } catch { return []; }
}
export function recordSelfAction({ tabId = '', targetId = '', action = '', reason = '' } = {}) {
  const now = NOW_FN();
  const list = readSelfActions(now);
  list.push({ at: new Date(now).toISOString(), ts: now, tabId: String(tabId || ''), targetId: String(targetId || tabId || ''), action: String(action || ''), reason: String(reason || ''), source: 'plugin' });
  try {
    fs.mkdirSync(path.dirname(FILE), { recursive: true });
    const tmp = FILE + '.' + process.pid + '.' + Math.random().toString(36).slice(2, 8) + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(list.slice(-SELF_ACTION_MAX), null, 2) + '\n', 'utf8');
    fs.renameSync(tmp, FILE);
  } catch { /* ignore */ }
  return true;
}
export function hasRecentSelfAction({ tabId = '', windowMs = SELF_ACTION_TTL_MS, now = NOW_FN() } = {}) {
  const id = String(tabId || '');
  return readSelfActions(now).some((x) => (now - Number(x.ts || 0)) <= windowMs && (!id || x.tabId === id || x.targetId === id));
}
