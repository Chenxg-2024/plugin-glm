// 0.10.1 上传流水线：小批/失败减半/逐文件重试/长文件名截断/页面级全量重来/耗尽上界（mock 适配器 + fake clock）。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  runUploadPipeline, buildUploadBatches, evaluateUploadBatch, matchCardIndex, sizeLabel, normalizeUploadFiles, parseCardSizeBytes,
} from './lib/upload-pipeline.mjs';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-0101-upload-'));
let pass = 0, fail = 0;
const ok = (name, cond, extra = '') => { if (cond) { pass++; console.log('PASS ' + name); } else { fail++; console.log('FAIL ' + name + (extra ? ' :: ' + String(extra).slice(0, 900) : '')); } };

function makeFiles(n, prefix = 'f') {
  const out = [];
  for (let i = 0; i < n; i++) {
    const p = path.join(TMP, prefix + i + '.txt');
    const content = ('x'.repeat(50 + i));
    fs.writeFileSync(p, content, 'utf8');
    out.push({ path: p, name: path.basename(p), size: fs.statSync(p).size });
  }
  return out;
}

function makeAdapter(files, plan) {
  const cards = new Map();
  const clicks = {}; const deletes = {}; const setFilesCalls = [];
  const deletedPending = new Set();
  let clearCalls = 0; let round = 0;
  const clock = { t: 1000000 };
  const meta = (p) => files.find((f) => f.path === p) || { path: p, name: path.basename(p), size: 0 };
  const shouldFail = (m, redeliver) => {
    if (round > 0 && plan.pageRetryClears) return false;
    if (plan.permanentFail && plan.permanentFail.has(m.path)) return true;
    if (redeliver && plan.redeliverSuccess && plan.redeliverSuccess.has(m.path)) return false;
    if (plan.failPaths && plan.failPaths.has(m.path)) return true;
    return false;
  };
  const adapter = {
    now: () => clock.t,
    sleep: (ms) => { clock.t += Math.max(0, Number(ms) || 0); return Promise.resolve(); },
    async setFiles(paths) {
      setFilesCalls.push(paths.map((p) => path.basename(p)));
      for (const p of paths) {
        const m = meta(p);
        const redeliver = deletedPending.has(p);
        if (redeliver) deletedPending.delete(p);
        const failed = shouldFail(m, redeliver);
        cards.set(p, { path: p, name: m.name, size: m.size, status: failed ? 'failed' : 'success' });
      }
    },
    async readCards() {
      return [...cards.values()].map((c) => `${c.name} ${sizeLabel(c.size)}${c.status === 'failed' ? ' 上传失败' : ''}`.trim());
    },
    async clickRetry(file) {
      clicks[file.path] = (clicks[file.path] || 0) + 1;
      const c = cards.get(file.path);
      if (!c) return false;
      const need = plan.clickSuccessAfter && plan.clickSuccessAfter[file.path];
      if (need && clicks[file.path] >= need) c.status = 'success';
      return true;
    },
    async deleteCard(file) {
      deletes[file.path] = (deletes[file.path] || 0) + 1;
      if (cards.get(file.path)) { cards.delete(file.path); deletedPending.add(file.path); }
      return true;
    },
    async clearAll() { clearCalls++; round++; cards.clear(); deletedPending.clear(); },
    async detectUploadWaf() { return plan.waf405 ? { waf405: true, hits: [{ url: 'https://chatglm.cn/chatglm/productivity-api/file/chat_upload', status: 405 }] } : { waf405: false, hits: [] }; },
    stats: () => ({ setFilesCalls, clicks, deletes, clearCalls, round }),
  };
  return { adapter, stats: adapter.stats, clock };
}

try {
  // 1) 分批：≤4 文件且 ≤8MiB
  const files16 = makeFiles(16, 'batch');
  const batches = buildUploadBatches(files16, { maxFiles: 4, maxBytes: 8 * 1024 * 1024 });
  ok('batch-16-into-4x4', batches.length === 4 && batches.every((b) => b.length === 4), JSON.stringify(batches.map((b) => b.length)));

  // 2) 长文件名截断匹配（basename 前 48 字符 + 卡片含 size）与同名不同大小区分
  const longName = 'very_long_review_attachment_' + 'x'.repeat(40) + '_final_v3.patch';
  const lf = { path: '/tmp/' + longName, name: longName, size: 24690 };
  const lf2 = { path: '/tmp/other_' + longName, name: longName, size: 30000 };
  const truncCard = `${longName.slice(0, 48)}… ${sizeLabel(lf.size)}`;
  ok('long-name-truncated-match', matchCardIndex(lf, [truncCard]) === 0 && Math.abs(parseCardSizeBytes(truncCard) - 24690) <= 32, truncCard);
  ok('same-name-different-size-distinct', matchCardIndex(lf2, [truncCard]) === -1 && matchCardIndex(lf2, [`${longName.slice(0, 48)} ${sizeLabel(lf2.size)}`]) === 0);
  const evl = evaluateUploadBatch([lf, lf2], [truncCard, `${longName.slice(0, 48)} ${sizeLabel(lf2.size)} 上传失败`]);
  ok('evaluate-batch-longname-status', evl.ok.length === 1 && evl.failed.length === 1 && evl.missing.length === 0, JSON.stringify({ ok: evl.ok.length, failed: evl.failed.length, missing: evl.missing.length }));

  // 3) 部分失败：仅失败文件点重试 2 次后成功，不重传已成功文件（不增投递）
  {
    const files = makeFiles(8, 'partial');
    const bad = files[5];
    const { adapter, stats } = makeAdapter(files, { failPaths: new Set([bad.path]), clickSuccessAfter: { [bad.path]: 2 } });
    const cards = await runUploadPipeline(files, adapter, { timeoutSec: 120 });
    const st = stats();
    ok('partial-failure-only-file-retry', cards.length === 8 && st.clicks[bad.path] === 2 && st.setFilesCalls.length === 2 && st.clearCalls === 0, JSON.stringify({ cards: cards.length, clicks: st.clicks, calls: st.setFilesCalls.length, clear: st.clearCalls }));
  }

  // 4) 持续失败：页面级全量重来 1 次（clearAll 全清），每文件最多 8 次动作，最终抛 upload-failed
  {
    const files = makeFiles(6, 'perm');
    const bad = files[1];
    const { adapter, stats } = makeAdapter(files, { permanentFail: new Set([bad.path]) });
    let err = null;
    try { await runUploadPipeline(files, adapter, { timeoutSec: 120 }); } catch (e) { err = e; }
    const st = stats();
    const attempts = st.clicks[bad.path] || 0 + (st.deletes[bad.path] || 0);
    const totalAttempts = (st.clicks[bad.path] || 0) + (st.deletes[bad.path] || 0);
    ok('permanent-failure-page-retry-once', !!err && err.code === 'upload-failed' && st.clearCalls === 1 && st.round === 1 && totalAttempts <= 8, JSON.stringify({ err: err && err.message, clear: st.clearCalls, round: st.round, clicks: st.clicks[bad.path], deletes: st.deletes[bad.path], totalAttempts, attempts }));
    ok('permanent-failure-attempts-exact-bound', totalAttempts === 8, JSON.stringify({ clicks: st.clicks[bad.path], deletes: st.deletes[bad.path] }));
  }

  // 5) 页面级重来全清 + 批失败后后续批大小减半：第二轮全量重传成功
  {
    const files = makeFiles(8, 'pageretry');
    const bad = files[5];
    const { adapter, stats } = makeAdapter(files, { failPaths: new Set([bad.path]), pageRetryClears: true });
    const cards = await runUploadPipeline(files, adapter, { timeoutSec: 120 });
    const st = stats();
    const round2 = st.setFilesCalls.slice(-4);
    ok('page-retry-clears-all-and-shrinks-batches', cards.length === 8 && st.clearCalls === 1 && st.round === 1 && round2.length === 4 && round2.every((c) => c.length === 2), JSON.stringify({ cards: cards.length, clear: st.clearCalls, round: st.round, round2 }));
    ok('page-retry-round1-only-failed-batch-retried', st.clicks[bad.path] === 2 && st.deletes[bad.path] === 2 && st.setFilesCalls.length === 8, JSON.stringify({ clicks: st.clicks[bad.path], deletes: st.deletes[bad.path], calls: st.setFilesCalls.length }));
  }
  {
    // P0 0.10.2：GLM 上传卡把文件名额外点号规范成连字符（README.zh.md → readme-zh.md）；必须仍能匹配，否则流水线卡在上传。
    const dotFile = { name: 'README.zh.md', path: path.join(TMP, 'README.zh.md'), size: 9277 };
    const ev = evaluateUploadBatch([dotFile], ['readme-zh.md MD 9.06KB']);
    const idx2 = matchCardIndex({ name: 'USAGE.en.md', path: path.join(TMP, 'USAGE.en.md'), size: 6000 }, ['usage-en.md MD 5.86KB']);
    ok('card-name-dot-sanitized-matches', ev.allSuccess === true && idx2 === 0, JSON.stringify({ ev, idx2 }));
    const pageSrc = fs.readFileSync(path.join(process.cwd(), 'scripts', 'lib', 'glm-page.mjs'), 'utf8');
    const seqStart = pageSrc.indexOf('export async function uploadFilesViaSequence');
    const seqSeg = seqStart >= 0 ? pageSrc.slice(seqStart, seqStart + 1400) : '';
    ok('upload-sequence-enables-clear-before-start', /clearBeforeStart:\s*true/.test(seqSeg) && !/await adapter\.clearAll\(\)/.test(seqSeg), seqSeg.slice(0, 260));
  }
  {
    // P1-3：复用页残留上一轮失败卡 → clearBeforeStart 先清空，再投递成功（不首轮立刻命中失败卡）。
    const files = makeFiles(2, 'residual');
    const { adapter, stats } = makeAdapter(files, {});
    // 用真实卡状态：残留卡仅在 clearAll 之前可见；clearAll 清掉后投递新卡正常成功。
    let cleared = false;
    const origClear = adapter.clearAll;
    adapter.clearAll = async () => { await origClear(); cleared = true; };
    const origRead = adapter.readCards;
    adapter.readCards = async () => { if (!cleared) return ['old-failed.txt 1.00KB 上传失败', ...(await origRead())]; return origRead(); };
    const cards = await runUploadPipeline(files, adapter, { timeoutSec: 120, clearBeforeStart: true });
    const st = stats();
    ok('residual-failed-cards-cleared-before-first-delivery', cards.length === 2 && cleared === true && st.clearCalls === 1 && st.setFilesCalls.length === 1 && !cards.some((c) => /old-failed/.test(c)), JSON.stringify({ cards, st: { clear: st.clearCalls, calls: st.setFilesCalls } }));
  }
  {
    // P2-2：适配器捕获 chat_upload HTTP 405 → 最终错误码 platform-waf-blocked（确定性 WAF 信号）。
    const files = makeFiles(2, 'waf');
    const bad = files[0];
    const { adapter } = makeAdapter(files, { permanentFail: new Set([bad.path]), waf405: true });
    let err = null;
    try { await runUploadPipeline(files, adapter, { timeoutSec: 120 }); } catch (e) { err = e; }
    ok('upload-waf-405-deterministic-code', !!err && err.code === 'platform-waf-blocked' && err.errorCode === 'platform-waf-blocked' && err.waf405 === true && Array.isArray(err.wafHits) && err.wafHits[0].status === 405, JSON.stringify({ code: err && err.code, waf: err && err.waf405, hits: err && err.wafHits }));
  }
  {
    // 实机发现：文件名前缀含“数字+b”（如 r3b-fixes.md）曾被旧 size 正则把 3b 误读成 3 字节，导致卡片匹配失败永远 uploading；修复并回归。
    const label = 'r3b-fixes.md MD 3.77KB';
    const dot = { name: 'r3b-fixes.md', path: path.join(TMP, 'r3b-fixes.md'), size: 3865 };
    ok('card-size-parser-ignores-word-attached-prefix', parseCardSizeBytes(label) === 3860 && matchCardIndex(dot, [label]) === 0, JSON.stringify({ parsed: parseCardSizeBytes(label), idx: matchCardIndex(dot, [label]) }));
  }
  {
    // 0.10.2 E2E 实机发现：GLM chat_upload 返回的 file_name 可能改写数字（_rev_fcheck7.txt → _rev_fcheck3.txt 卡片 749B）；
    // 名称不命中时按同系前缀+扩展名+大小唯一回退；多候选同大小不猜。
    const ren = { name: '_rev_fcheck7.txt', path: path.join(TMP, '_rev_fcheck7.txt'), size: 749 };
    const idx = matchCardIndex(ren, ['_rev_fcheck3.txt TXT 749B']);
    const multi = matchCardIndex(ren, ['_rev_fcheck3.txt TXT 749B', '_rev_fchecks8.txt TXT 749B']);
    const ev2 = evaluateUploadBatch([ren], ['_rev_fcheck3.txt TXT 749B']);
    ok('card-renamed-digit-fallback-unique-prefix-size', idx === 0 && ev2.allSuccess === true && multi === -1, JSON.stringify({ idx, allSuccess: ev2.allSuccess, multi }));
  }
  {
    // 0.11.4 止血热修：SVG 上传卡渲染为图片缩略卡（innerText 为空，仅 img[alt]=文件名）→ readCards 合成 "<alt> IMG" 后仍须匹配成功。
    const imgFile = { name: 'f1-install-onboarding.svg', path: path.join(TMP, 'f1-install-onboarding.svg'), size: 4200 };
    const evImg = evaluateUploadBatch([imgFile], ['f1-install-onboarding.svg IMG']);
    ok('image-card-alt-name-matches', evImg.allSuccess === true && evImg.ok.length === 1, JSON.stringify(evImg).slice(0, 200));
  }
  {
    // 0.11.4 止血热修：clearAll 后仍残留不可删除的旧失败卡时，基线标记 + readFreshCards 只认本轮新卡，不能再被旧卡拖入 upload-failed。
    const files = makeFiles(2, 'baseline');
    const { adapter, stats } = makeAdapter(files, {});
    const origRead = adapter.readCards.bind(adapter);
    let marked = false;
    const origClear = adapter.clearAll.bind(adapter);
    adapter.clearAll = async () => { await origClear(); };
    adapter.markBaseline = async () => { marked = true; };
    adapter.readCards = async () => (marked ? origRead() : ['old-undeletable.txt 1.00KB 上传失败', ...(await origRead())]);
    adapter.readFreshCards = async () => (marked ? await origRead() : ['old-undeletable.txt 1.00KB 上传失败', ...(await origRead())]);
    const cards = await runUploadPipeline(files, adapter, { timeoutSec: 120, clearBeforeStart: true });
    const st = stats();
    ok('baseline-residual-failed-card-excluded', cards.length === 2 && !cards.some((c) => /old-undeletable/.test(c)) && st.clearCalls === 1 && st.setFilesCalls.length === 1, JSON.stringify({ cards, st: { clear: st.clearCalls, calls: st.setFilesCalls.length } }));
  }
} finally {
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ }
}
console.log(JSON.stringify({ pass, fail }));
process.exitCode = fail ? 1 : 0;
