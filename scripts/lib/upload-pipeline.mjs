// 0.10.1 多附件上传流水线：小批限流、逐文件重试、长名截断匹配、页面级全量重来（纯逻辑 + 可注入适配器）。
import fs from 'node:fs';
import path from 'node:path';

export const UPLOAD_BATCH_FILES = 4;
export const UPLOAD_BATCH_BYTES = 8 * 1024 * 1024;
export const MAX_UPLOAD_FILES = 20;
export const MAX_UPLOAD_TOTAL_BYTES = 64 * 1024 * 1024;

export function normalizeCardText(s) { return String(s == null ? '' : s).replace(/\s+/g, ' ').trim(); }

export function sizeLabel(bytes) {
  const n = Math.max(0, Number(bytes) || 0);
  if (n >= 1024 * 1024) return (n / 1048576).toFixed(2) + 'MB';
  if (n >= 1024) return (n / 1024).toFixed(2) + 'KB';
  return n + 'B';
}

export function parseCardSizeBytes(text) {
  const s = String(text || '');
  // 0.10.2：数字前必须是字符串开头或非单词字符，避免文件名前缀如 r3b-fixes.md 的 3b 被误读为 3 字节；取最后一个匹配（卡片末尾附近为真实大小）。
  const re = /(^|[^\w])(\d+(?:\.\d+)?)\s*(TB|GB|MB|KB|B)\b/gi;
  let last = null;
  for (const hit of s.matchAll(re)) last = hit;
  if (!last) return 0;
  const v = Number(last[2]);
  const unit = String(last[3]).toUpperCase();
  const mul = unit === 'TB' ? 1024 ** 4 : unit === 'GB' ? 1024 ** 3 : unit === 'MB' ? 1024 ** 2 : unit === 'KB' ? 1024 : 1;
  return Math.round(v * mul);
}

export function classifyCardText(text) {
  const t = normalizeCardText(text);
  if (!t) return 'empty';
  if (/上传失败|上传异常|上传中断|失败/.test(t) && !/重试/.test(t.replace(/重试/g, ''))) { /* fallthrough below handles */ }
  if (/上传失败|上传异常|上传中断/.test(t)) return 'failed';
  if (/上传中|上传\s*\d+\s*%|等待上传/.test(t)) return 'uploading';
  return 'success';
}

function fileBase(file) {
  const obj = typeof file === 'string' ? { path: file } : (file || {});
  const abs = path.resolve(String(obj.path || ''));
  let name = String(obj.name || path.basename(abs));
  let size = Number(obj.size);
  if (!Number.isFinite(size)) {
    try { size = fs.statSync(abs).size; } catch { size = 0; }
  }
  return { path: abs, name, base: name.toLowerCase(), size: Math.max(0, size) };
}

export function normalizeUploadFiles(files = []) {
  return (Array.isArray(files) ? files : []).map(fileBase);
}

// 长文件名支持前缀匹配（basename 前 48 字符 + 卡片含 size）；同名不同大小按 size 区分。
export function matchCardIndex(file, cards = [], used = new Set()) {
  const f = fileBase(file);
  const prefix = f.base.slice(0, 48);
  // P0 0.10.2：GLM 上传卡会把文件名中的额外点号规范成连字符并转小写（README.zh.md → readme-zh.md）；匹配需容忍点/连字符变体。
  const dotAt = f.base.lastIndexOf('.');
  const baseAlt = dotAt > 0 ? f.base.slice(0, dotAt).replace(/\./g, '-') + f.base.slice(dotAt) : f.base;
  const prefixAlt = baseAlt.slice(0, 48);
  const size = f.size;
  let fallback = -1;
  for (let i = 0; i < cards.length; i++) {
    if (used.has(i)) continue;
    const t = normalizeCardText(cards[i]);
    const low = t.toLowerCase();
    const nameOk = low.includes(f.base) || low.includes(baseAlt)
      || (prefix.length >= 8 && low.includes(prefix))
      || (prefixAlt.length >= 8 && low.includes(prefixAlt));
    if (!nameOk) continue;
    const cardSize = parseCardSizeBytes(t);
    if (size > 0 && cardSize > 0) {
      const tol = Math.max(64, Math.ceil(size * 0.005));
      if (Math.abs(cardSize - size) <= tol) return i;
      continue;
    }
    if (fallback < 0) fallback = i;
  }
  // 0.10.2 E2E：GLM chat_upload 可能改写返回的 file_name（实机：_rev_fcheck7.txt → _rev_fcheck3.txt，卡片同名）；
  // 名称未命中时按“同名系前缀（主干去掉末 2 字符）+ 扩展名 + 大小容差”唯一匹配回退，多个候选则放弃避免错配。
  if (fallback < 0) {
    const extAt = f.base.lastIndexOf('.');
    const ext = extAt > 0 ? f.base.slice(extAt) : '';
    const stem = extAt > 0 ? f.base.slice(0, extAt) : f.base;
    const stemPrefix = stem.length >= 10 ? stem.slice(0, Math.max(8, stem.length - 2)) : '';
    if (stemPrefix.length >= 8) {
      let cand = -1;
      let count = 0;
      for (let i = 0; i < cards.length; i++) {
        if (used.has(i)) continue;
        const t = normalizeCardText(cards[i]);
        const low = t.toLowerCase();
        if (ext && !low.includes(ext)) continue;
        if (!low.includes(stemPrefix)) continue;
        const cardSize = parseCardSizeBytes(t);
        if (size > 0 && cardSize > 0) {
          const tol = Math.max(64, Math.ceil(size * 0.005));
          if (Math.abs(cardSize - size) > tol) continue;
        }
        cand = i;
        count++;
      }
      if (count === 1) return cand;
    }
  }
  return fallback;
}

export function evaluateUploadBatch(files, cards = []) {
  const used = new Set();
  const ok = []; const failed = []; const uploading = []; const missing = [];
  for (const raw of files) {
    const f = fileBase(raw);
    const idx = matchCardIndex(f, cards, used);
    if (idx < 0) { missing.push(f); continue; }
    used.add(idx);
    const cls = classifyCardText(cards[idx]);
    if (cls === 'failed') failed.push(f);
    else if (cls === 'uploading' || cls === 'empty') uploading.push(f);
    else ok.push(f);
  }
  return { ok, failed, uploading, missing, allSuccess: ok.length === files.length, cards: Array.from(used).map((i) => cards[i]) };
}

export function buildUploadBatches(files = [], { maxFiles = UPLOAD_BATCH_FILES, maxBytes = UPLOAD_BATCH_BYTES } = {}) {
  const list = normalizeUploadFiles(files);
  const limitN = Math.max(1, Math.floor(Number(maxFiles) || UPLOAD_BATCH_FILES));
  const limitB = Math.max(1, Number(maxBytes) || UPLOAD_BATCH_BYTES);
  const batches = [];
  let cur = []; let curBytes = 0;
  for (const f of list) {
    if (cur.length && (cur.length >= limitN || curBytes + f.size > limitB)) { batches.push(cur); cur = []; curBytes = 0; }
    cur.push(f); curBytes += f.size;
  }
  if (cur.length) batches.push(cur);
  return batches;
}

export function batchWaitMs(batchBytes, timeoutSec = 900) {
  const budget = Math.max(1, Number(timeoutSec) || 900) * 1000;
  const need = Math.max(30000, Math.ceil(Math.max(1, Number(batchBytes) || 1) / 102400) * 1000);
  return Math.min(budget, 600000, need);
}

function uploadError(code, failedFile, stats) {
  const err = new Error('upload-failed：附件上传失败 ' + (failedFile ? '(' + failedFile.name + ')' : '') + ' code=' + code);
  err.code = code || 'upload-failed';
  err.errorCode = err.code;
  err.uploadStats = stats || null;
  return err;
}

// 执行上传：每批 ≤ batchLimit 文件/≤8MiB；单文件最多 2 次点重试 + 2 次删除重投；页面级全量重来最多 1 次。
export async function runUploadPipeline(inputFiles, adapter = {}, opts = {}) {
  if (!adapter || typeof adapter.setFiles !== 'function' || typeof adapter.readCards !== 'function') {
    throw new Error('upload-pipeline 缺少适配器方法 setFiles/readCards');
  }
  const files = normalizeUploadFiles(inputFiles);
  if (!files.length) return [];
  const timeoutSec = Math.max(30, Number(opts.timeoutSec) || 900);
  const now = typeof adapter.now === 'function' ? adapter.now : () => Date.now();
  const sleep = typeof adapter.sleep === 'function' ? adapter.sleep : ((ms) => new Promise((r) => setTimeout(r, ms)));
  const emit = typeof adapter.onEvent === 'function' ? adapter.onEvent : () => {};
  const maxBatchFiles = Math.max(1, Math.floor(Number(opts.batchFiles) || UPLOAD_BATCH_FILES));
  const maxBatchBytes = Math.max(1, Number(opts.batchBytes) || UPLOAD_BATCH_BYTES);
  const stats = { pageRounds: 0, deliveries: 0, attempts: {}, batchLimit: maxBatchFiles };
  const bumpAttempt = (f) => { stats.attempts[f.base] = (stats.attempts[f.base] || 0) + 1; return stats.attempts[f.base]; };
  const totalBytes = files.reduce((a, f) => a + f.size, 0);
  // 0.10.2 P1-3：复用/重排页可能残留上一轮上传失败卡；开跑前可选清空全部 upload-card，避免首轮立即命中失败卡→upload-failed→flapping。
  if (opts.clearBeforeStart && typeof adapter.clearAll === 'function') {
    try { await adapter.clearAll(); } catch { /* ignore */ }
    await sleep(200);
  }
  // 0.11.4 止血热修：清场后仍残留的卡片（含无删除按钮/空卡/多轮遗留）打上基线标记并排除，
  // 后续读取与重试/删卡只作用于本轮新建卡片，避免旧“上传失败/上传中”卡被误命中反复拖垮上传。
  const markBaseline = async () => {
    if (typeof adapter.markBaseline === 'function') {
      try { await adapter.markBaseline(); } catch { /* best effort */ }
    }
  };
  const readCards = async () => {
    try {
      if (typeof adapter.readFreshCards === 'function') return await adapter.readFreshCards();
      return await adapter.readCards();
    } catch { return []; }
  };
  await markBaseline();
  emit({ type: 'upload-start', count: files.length, totalBytes });

  async function pollBatch(batch, waitMs) {
    const deadline = now() + waitMs;
    let last = null;
    for (let guard = 0; guard < 10000; guard++) {
      const cards = await readCards();
      last = evaluateUploadBatch(batch, cards);
      if (last.allSuccess) return { ok: true, cards };
      if (last.failed.length) return { ok: false, failed: last.failed, uploading: last.uploading, missing: last.missing, cards };
      if (now() >= deadline) return { ok: false, timeout: true, failed: [...last.missing, ...last.uploading], uploading: last.uploading, missing: last.missing, cards };
      await sleep(200);
    }
    return { ok: false, timeout: true, failed: [...((last && last.missing) || []), ...((last && last.uploading) || [])], cards: [] };
  }

  async function deliver(batch) {
    stats.deliveries += batch.length;
    const batchBytes = batch.reduce((a, f) => a + f.size, 0);
    emit({ type: 'upload-batch', count: batch.length, bytes: batchBytes, batchLimit: stats.batchLimit });
    try { await adapter.setFiles(batch.map((f) => f.path)); }
    catch (e) {
      // P2-5：投递异常也走统一失败路径（单文件重试→页面级全量重来→upload-failed），不直接整批跳过重来机会。
      return { ok: false, timeout: false, setError: true, failed: batch.map((f) => ({ ...f })), uploading: [], missing: [], cards: [] };
    }
    return pollBatch(batch, batchWaitMs(batchBytes, timeoutSec));
  }

  async function oneRound(batchLimit) {
    let limit = Math.max(1, Number(batchLimit) || 1);
    let pending = files.slice();
    while (pending.length) {
      const batch = buildUploadBatches(pending, { maxFiles: limit, maxBytes: maxBatchBytes })[0] || [];
      if (!batch.length) break;
      pending = pending.slice(batch.length);
      let r = await deliver(batch);
      if (!r.ok) {
        for (const f of batch) {
          let still = r.failed.some((x) => x.base === f.base);
          if (!still) continue;
          // 点重试 2 次（间隔 2s / 4s），仍失败则删除卡片并单独重投 2 次（间隔 8s）
          for (let k = 0; k < 2 && still; k++) {
            bumpAttempt(f);
            emit({ type: 'upload-file', name: f.base.slice(0, 64), bytes: f.size, attempt: stats.attempts[f.base], phase: 'click-retry' });
            try { await adapter.clickRetry(f); } catch { /* ignore */ }
            await sleep(k === 0 ? 2000 : 4000);
            const pr = await pollBatch([f], Math.min(60000, batchWaitMs(f.size + 1, timeoutSec)));
            if (pr.ok) still = false;
          }
          for (let k = 0; k < 2 && still; k++) {
            bumpAttempt(f);
            emit({ type: 'upload-file', name: f.base.slice(0, 64), bytes: f.size, attempt: stats.attempts[f.base], phase: 'delete-redeliver' });
            try { await adapter.deleteCard(f); } catch { /* ignore */ }
            await sleep(8000);
            try { await adapter.setFiles([f.path]); } catch { /* ignore */ }
            const pr = await pollBatch([f], Math.min(60000, batchWaitMs(f.size + 1, timeoutSec)));
            if (pr.ok) still = false;
          }
          if (still) {
            limit = Math.max(1, Math.floor(limit / 2));
            stats.batchLimit = limit;
            return { ok: false, failedFile: f, timeout: false };
          }
        }
        r = await pollBatch(batch, Math.min(60000, batchWaitMs(batch.reduce((a, f) => a + f.size, 0), timeoutSec)));
        if (!r.ok) {
          limit = Math.max(1, Math.floor(limit / 2));
          stats.batchLimit = limit;
          return { ok: false, failedFile: r.failed[0] || batch[0], timeout: !!r.timeout };
        }
      }
    }
    return { ok: true };
  }

  let result = await oneRound(stats.batchLimit);
  if (!result.ok) {
    stats.pageRounds = 1;
    emit({ type: 'upload-page-retry', reason: (result.failedFile && result.failedFile.name) || 'failed', batchLimit: stats.batchLimit });
    try { if (typeof adapter.clearAll === 'function') await adapter.clearAll(); } catch { /* ignore */ }
    await sleep(1000);
    await markBaseline();
    result = await oneRound(stats.batchLimit);
  }
  if (!result.ok) {
    emit({ type: 'upload-failed', failed: (result.failedFile && result.failedFile.name) || '', timeout: !!result.timeout });
    const err = uploadError(result.timeout ? 'upload-timeout' : 'upload-failed', result.failedFile, stats);
    // 0.10.2 P2-2：上传适配器从浏览器 performance 资源项捕获 chat_upload HTTP 405 → 确定性平台 WAF 信号（可回流知识库）。
    if (typeof adapter.detectUploadWaf === 'function') {
      try {
        const waf = await adapter.detectUploadWaf();
        if (waf && waf.waf405) {
          err.code = 'platform-waf-blocked';
          err.errorCode = 'platform-waf-blocked';
          err.waf405 = true;
          err.wafHits = Array.isArray(waf.hits) ? waf.hits.slice(0, 5) : [];
          emit({ type: 'upload-waf-blocked', httpStatus: 405 });
        }
      } catch { /* ignore */ }
    }
    throw err;
  }
  const cards = await readCards();
  emit({ type: 'upload-complete', count: files.length, attempts: stats.attempts });
  return cards;
}
