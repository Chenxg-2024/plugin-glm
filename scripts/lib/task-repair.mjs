// 0.8.10-fixed 任务接受层：格式不对先修复，不直接退回；只有完全无法调度才 fatal。
// 纯函数为主，便于单测；文件存在性可注入。
import fs from 'node:fs';

export const LIMITS = {
  agentId: 32,
  batch: 32,
  title: 30,
  promptId: 64,
  text: 75000,
};

const LOCAL_PATH_RE = /(?<![A-Za-z0-9+.-])[A-Za-z]:[\\/]|\\\\[^\\\s"'`]+\\|file:\/\/|\/Users\/|\/home\//g;
const CONTROL_RE = /[\u0000-\u001f\u007f]/g;
const BAD_TITLE_PREFIX_RE = /^(?:Done-)?(M|A|T)-\d{4}\s+/i;
const ANY_NUMBER_PREFIX_RE = /^(?:Done-)?(?:M|A|T)-\d{0,4}\s*/i;

export function redactLocalPaths(text) {
  const s = String(text == null ? '' : text);
  let hits = 0;
  const out = s.replace(LOCAL_PATH_RE, () => { hits++; return '[本机路径已移除]'; });
  return { text: out, hits };
}

export function normalizeVersionString(raw, serverVersion = '') {
  const s = String(raw == null ? '' : raw).trim();
  const pick = (v) => {
    const m = String(v || '').match(/(\d+)\.(\d+)\.(\d+)/);
    return m ? m[1] + '.' + m[2] + '.' + m[3] : '';
  };
  if (!s) return { version: pick(serverVersion) || '0.0.0', repaired: true, reason: 'version-default' };
  if (/^\d+\.\d+\.\d+$/.test(s)) return { version: s, repaired: false, reason: '' };
  const cleaned = pick(s);
  if (cleaned) return { version: cleaned, repaired: true, reason: 'version-normalized' };
  return { version: pick(serverVersion) || '0.0.0', repaired: true, reason: 'version-fallback' };
}

export function sanitizeAgentId(raw, { allowGenerate = true } = {}) {
  const s = String(raw == null ? '' : raw).trim();
  let fixed = s.replace(/[^A-Za-z0-9._-]/g, '-').replace(/-{2,}/g, '-').replace(/^-+|-+$/g, '');
  let repaired = false;
  let action = 'normalized';
  if (!fixed) {
    fixed = allowGenerate ? 'agent-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 6) : 'default';
    repaired = true;
    action = allowGenerate ? 'generated' : 'defaulted';
  }
  if (fixed.length > LIMITS.agentId) { fixed = fixed.slice(0, LIMITS.agentId); repaired = true; }
  return { agentId: fixed, repaired: repaired || fixed !== s, action };
}

export function sanitizeBatch(raw) {
  const s = String(raw == null ? '' : raw).trim();
  if (!s) return { batch: 'default', repaired: true };
  let fixed = s.replace(/[^A-Za-z0-9._-]/g, '-').slice(0, LIMITS.batch);
  if (!fixed) fixed = 'default';
  return { batch: fixed, repaired: fixed !== s };
}

export function sanitizeTitle(raw, code = '') {
  const original = String(raw == null ? '' : raw);
  let s = original.replace(CONTROL_RE, ' ').replace(/\s+/g, ' ').trim();
  let repaired = s !== original.trim();
  if (!s) return { title: '', repaired: false };
  if (/^Done-/i.test(s)) { s = s.replace(/^Done-/i, '').trim(); repaired = true; }
  const m = s.match(BAD_TITLE_PREFIX_RE);
  if (m) {
    const prefix = m[0].trim();
    const want = String(code || '').trim().toUpperCase();
    const got = prefix.replace(/^Done-/i, '').split(/\s+/)[0].toUpperCase();
    if (!want || got !== want) {
      s = s.slice(m[0].length).trim();
      repaired = true;
    }
  } else if (ANY_NUMBER_PREFIX_RE.test(s) && /^(?:Done-)?(?:M|A|T)-/i.test(s)) {
    s = s.replace(ANY_NUMBER_PREFIX_RE, '').trim();
    repaired = true;
  }
  if (s.length > LIMITS.title) { s = s.slice(0, LIMITS.title).trim(); repaired = true; }
  if (!s) return { title: '', repaired: true };
  return { title: s, repaired };
}

export function toText(value) {
  if (value == null) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  try { return JSON.stringify(value); } catch { return String(value); }
}

export function clipText(text, max = LIMITS.text) {
  const s = String(text == null ? '' : text);
  if (s.length <= max) return { text: s, clipped: false };
  return { text: s.slice(0, max), clipped: true };
}

function normalizeFiles(files, fileExists) {
  const list = Array.isArray(files) ? files : (files == null || files === '' ? [] : [files]);
  const out = [];
  const seen = new Set();
  const removed = [];
  for (const item of list) {
    const raw = typeof item === 'string' ? item : toText(item && (item.path || item.file || item.name) || item);
    const p = String(raw || '').trim();
    if (!p) continue;
    if (seen.has(p)) { removed.push({ path: p, why: 'duplicate' }); continue; }
    let ok = false;
    try { ok = !!fileExists(p); } catch { ok = false; }
    if (!ok) { removed.push({ path: p, why: 'missing-or-not-file' }); continue; }
    seen.add(p);
    out.push(p);
  }
  return { files: out, removed };
}

/**
 * 修复一次任务提交。返回 { ok, agentId, args, repairs, fatal }。
 * fatal 仅用于“完全无法调度”：没有任何可发送内容（文字、文件都为空）。
 */
export function repairTaskInput({ name, agentId, args = {}, serverVersion = '', code = '', fileExists = (p) => { try { return fs.statSync(p).isFile(); } catch { return false; } } } = {}) {
  const repairs = [];
  const out = { ...(args || {}) };
  const add = (field, action, detail) => repairs.push({ field, action, detail: String(detail == null ? '' : detail).slice(0, 200) });

  const createsTask = name === 'glm_ask' || name === 'glm_review' || name === 'glm_self_review';
  const a = sanitizeAgentId(agentId, { allowGenerate: createsTask });
  if (a.repaired) add('agentId', a.action, a.agentId);

  const v = normalizeVersionString(out.version, serverVersion);
  out.version = v.version;
  if (v.repaired) add('version', v.reason, v.version);

  const b = sanitizeBatch(out.batch);
  out.batch = b.batch;
  if (b.repaired) add('batch', 'normalized', b.batch);

  const t = sanitizeTitle(out.title, code);
  out.title = t.title;
  if (t.repaired) add('title', 'sanitized', t.title || '(auto)');

  let prompt = toText(out.prompt);
  let instruction = toText(out.instruction);
  const nf = normalizeFiles(out.files, fileExists);
  let files = nf.files;
  const removed = nf.removed;

  if (!prompt && instruction) { prompt = instruction; add('prompt', 'filled-from-instruction', '使用 instruction 作为提问'); }
  if (!instruction && prompt && (name === 'glm_review' || name === 'glm_self_review')) {
    instruction = prompt;
    add('instruction', 'filled-from-prompt', '使用 prompt 作为评审要求');
  }
  if (name === 'glm_review' || name === 'glm_self_review') {
    if (!instruction && files.length) {
      instruction = '请评审附件内容并给出结论。';
      add('instruction', 'filled-default', instruction);
    }
    if (!files.length && (prompt || instruction) && !repairs.some((x) => x.action === 'review-as-text')) {
      instruction = instruction || prompt;
      add('kind', 'review-as-text', '无可用附件，按文字评审继续');
    }
  }
  const needsContent = name === 'glm_ask' || name === 'glm_review' || name === 'glm_self_review';
  if (needsContent && !prompt && !instruction && !files.length) {
    return { ok: false, agentId: a.agentId, args: out, repairs, fatal: 'no-content' };
  }

  const p = redactLocalPaths(prompt);
  if (p.hits) { prompt = p.text; add('prompt', 'path-redacted', p.hits + ' 处'); }
  const q = redactLocalPaths(instruction);
  if (q.hits) { instruction = q.text; add('instruction', 'path-redacted', q.hits + ' 处'); }

  const cp = clipText(prompt, LIMITS.text);
  if (cp.clipped) { prompt = cp.text; add('prompt', 'truncated', LIMITS.text); }
  const ci = clipText(instruction, LIMITS.text);
  if (ci.clipped) { instruction = ci.text; add('instruction', 'truncated', LIMITS.text); }

  if (!Array.isArray(out.files) || out.files.length !== files.length) {
    if (removed.length) add('files', 'filtered', removed.map((x) => x.why + ':' + x.path).join('; '));
  }
  out.files = files;
  out.prompt = prompt;
  out.instruction = instruction;

  if (out.promptId != null) {
    const pid = toText(out.promptId).replace(/[^A-Za-z0-9._-]/g, '-').slice(0, LIMITS.promptId);
    if (pid !== String(out.promptId)) add('promptId', 'normalized', pid);
    out.promptId = pid;
  }
  if (out.timeoutSec != null) {
    const n = Number(out.timeoutSec);
    const fixed = Number.isFinite(n) && n > 0 ? Math.min(1800, Math.max(30, Math.round(n))) : undefined;
    if (fixed === undefined) { delete out.timeoutSec; add('timeoutSec', 'dropped', '非法数值'); }
    else if (fixed !== n) { out.timeoutSec = fixed; add('timeoutSec', 'clamped', fixed); }
  }
  for (const flag of ['async', 'force', 'done', 'allowExternal', 'isolate']) {
    if (out[flag] !== undefined && typeof out[flag] !== 'boolean') {
      const s = String(out[flag]).trim().toLowerCase();
      if (/^(1|true|yes|on)$/.test(s)) { out[flag] = true; add(flag, 'coerced', true); }
      else if (/^(0|false|no|off)$/.test(s)) { out[flag] = false; add(flag, 'coerced', false); }
      else { delete out[flag]; add(flag, 'dropped', '非法布尔值'); }
    }
  }
  return { ok: true, agentId: a.agentId, args: out, repairs, fatal: '' };
}
