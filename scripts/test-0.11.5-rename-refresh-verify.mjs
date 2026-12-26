// 0.11.5 T-05/T-06：R1–R4 改名刷新验证沙盘回归（纯注入，不接触真实 Chrome/CDP）
// 覆盖：pending-verification 记录（id/原子写/唯一事实来源/TTL 分流）、verifyRenameAfterRefresh 各出口、
//       renameWithRefreshVerify 的 pending→verify 与灰色按钮有界重试、reload 预算、unverified 退避。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  configurePendingVerificationStorage, pendingVerificationId, writePendingVerification, readPendingVerifications,
  deletePendingVerification, processPendingVerifications, renameWithRefreshVerify, isUnverifiedBackoff, unverifiedCount,
} from './lib/server-tools.mjs';
import { verifyRenameAfterRefresh } from './lib/glm-page.mjs';

let pass = 0;
let fail = 0;
const ok = (name, cond, extra = '') => { if (cond) { pass++; console.log('PASS ' + name); } else { fail++; console.log('FAIL ' + name + (extra ? ' :: ' + String(extra).slice(0, 1200) : '')); } };
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-0115-rv-'));
const pvDir = path.join(TMP, 'pending-verification');
configurePendingVerificationStorage({ dir: pvDir });
const fastSleep = (ms) => new Promise((r) => setTimeout(r, ms));

try {
  // ---- R2：空闲前置闸门 ----
  {
    let reloads = 0;
    const r = await verifyRenameAfterRefresh('ws://sandbox', 'cid-busy', 'M-0001 新标题', {
      pageBusy: true, readTitle: async () => ({ ok: true, found: true, title: 'M-0001 新标题' }),
      reloadFn: async () => { reloads++; }, readbackTimeoutMs: 1000,
    });
    ok('r2-busy-deferred-no-reload', r.ok === false && r.deferred === true && r.reason === 'page-busy' && reloads === 0 && r.pending && r.pending.kind === 'verify' && r.pending.cid === 'cid-busy' && r.pending.newTitle === 'M-0001 新标题', JSON.stringify(r));
  }
  // ---- R2：cid 校验（漂移 → unverified，不 reload） ----
  {
    let reloads = 0;
    const r = await verifyRenameAfterRefresh('ws://sandbox', 'cid-X', 'M-0001 新标题', {
      readTitle: async () => ({ ok: false, error: 'cid-mismatch-before-refresh', cid: 'cid-other' }),
      reloadFn: async () => { reloads++; }, readbackTimeoutMs: 1000,
    });
    ok('r2-cid-mismatch-unverified-no-reload', r.ok === false && r.unverified === true && r.error === 'cid-mismatch-before-refresh' && reloads === 0, JSON.stringify(r));
  }
  // ---- R2：reload 预算耗尽 → deferred（不 reload） ----
  {
    let reloads = 0;
    const r = await verifyRenameAfterRefresh('ws://sandbox', 'cid-budget', 'M-0001 标题', {
      readTitle: async () => ({ ok: true, found: true, title: '旧标题' }),
      consumeReload: async () => false,
      reloadFn: async () => { reloads++; }, readbackTimeoutMs: 1000,
    });
    ok('r2-reload-budget-exhausted-deferred', r.ok === false && r.deferred === true && r.reason === 'reload-budget-exhausted' && reloads === 0, JSON.stringify(r));
  }
  // ---- R2：deferred → 空闲 → verified（reload 后按 cid 回读成功） ----
  {
    let phase = 0;
    let reloads = 0;
    let readCalls = 0;
    const readTitle = async () => { readCalls++; return phase === 0 ? { ok: true, found: true, title: '旧标题' } : { ok: true, found: true, title: 'M-0001 新标题', url: 'u' }; };
    const reloadFn = async () => { reloads++; phase = 1; };
    const r = await verifyRenameAfterRefresh('ws://sandbox', 'cid-ok', 'M-0001 新标题', {
      readTitle, reloadFn, consumeReload: () => true, sleep: fastSleep, readbackTimeoutMs: 3000,
    });
    ok('r2-reload-then-readback-verified', r.ok === true && r.verifiedAfterRefresh === true && reloads === 1 && readCalls >= 2, JSON.stringify({ r, reloads, readCalls }));
  }
  // ---- R2：刷新后标题确实未应用 → rename-not-applied-after-refresh（重读≤2，同一 reload） ----
  {
    let reloads = 0;
    let reads = 0;
    const r = await verifyRenameAfterRefresh('ws://sandbox', 'cid-na', 'M-0001 新标题', {
      readTitle: async () => { reads++; return { ok: true, found: true, title: '旧标题' }; },
      reloadFn: async () => { reloads++; }, consumeReload: () => true, sleep: fastSleep, readbackTimeoutMs: 2500,
    });
    ok('r2-not-applied-after-refresh', r.ok === false && r.error === 'rename-not-applied-after-refresh' && r.currentTitle === '旧标题' && reloads === 1 && reads >= 4, JSON.stringify({ r, reloads, reads }));
  }
  // ---- R2：行缺失 → cid-row-missing-after-refresh（unverified 非失败） ----
  {
    const r = await verifyRenameAfterRefresh('ws://sandbox', 'cid-miss', 'M-0001 新标题', {
      readTitle: async () => ({ ok: true, found: false }),
      reloadFn: async () => {}, consumeReload: () => true, sleep: fastSleep, readbackTimeoutMs: 1300,
    });
    ok('r2-row-missing-unverified', r.ok === false && r.unverified === true && r.error === 'cid-row-missing-after-refresh', JSON.stringify(r));
  }
  // ---- R2：回读超时 → readback-timeout（unverified 非失败） ----
  {
    const r = await verifyRenameAfterRefresh('ws://sandbox', 'cid-to', 'M-0001 新标题', {
      readTitle: async () => ({ ok: false, error: 'readback-eval-failed' }),
      reloadFn: async () => {}, consumeReload: () => true, sleep: fastSleep, readbackTimeoutMs: 1200,
    });
    ok('r2-readback-timeout-unverified', r.ok === false && r.unverified === true && r.error === 'readback-timeout', JSON.stringify(r));
  }

  // ---- R4：灰色确认按钮 → 空闲前置 → reload → 重试 ≤1 成功 ----
  {
    let calls = 0;
    let reloads = 0;
    const rr = await renameWithRefreshVerify('ws://sandbox', 'M-0002 新标题', 'cid-r4', {
      renameFn: async () => {
        calls++;
        return calls === 1 ? { ok: false, error: 'confirm-unavailable', diagnostics: { dialogText: '重命名', disabledButtons: [{ disabled: true }] } } : { ok: true, title: 'M-0002 新标题' };
      },
      reloadFn: async () => { reloads++; }, sleep: async () => {},
    });
    ok('r4-confirm-retry-once-ok', rr.ok === true && rr.retriedAfterConfirmUnavailable === true && calls === 2 && reloads === 1, JSON.stringify({ rr, calls, reloads }));
  }
  // ---- R4：重试后仍灰 → confirm-unavailable-after-refresh（确定失败+诊断） ----
  {
    let calls = 0;
    let reloads = 0;
    const rr = await renameWithRefreshVerify('ws://sandbox', 'M-0002 新标题', 'cid-r4b', {
      renameFn: async () => { calls++; return { ok: false, error: 'confirm-unavailable', diagnostics: { dialogText: '重命名弹窗', disabledButtons: [{ disabled: true, ariaDisabled: 'true', cls: 'el-button is-disabled' }] } }; },
      reloadFn: async () => { reloads++; }, sleep: async () => {},
    });
    ok('r4-confirm-twice-definite-fail-with-diagnostics', rr.ok === false && rr.error === 'confirm-unavailable-after-refresh' && rr.confirmUnavailable === true && !!rr.diagnostics && (rr.diagnostics.disabledButtons || []).length === 1 && calls === 2 && reloads === 1, JSON.stringify({ rr, calls, reloads }));
  }
  // ---- R4：空闲前置不满足 → deferred（kind=retry-rename，不 reload，不写 verify 类） ----
  {
    let reloads = 0;
    fs.rmSync(pvDir, { recursive: true, force: true });
    const rr = await renameWithRefreshVerify('ws://sandbox', 'M-0003 新标题', 'cid-r4c', {
      renameFn: async () => ({ ok: false, error: 'confirm-unavailable', diagnostics: null }),
      isBusy: async () => true,
      reloadFn: async () => { reloads++; }, sleep: async () => {},
    });
    const recs = readPendingVerifications();
    ok('r4-busy-defers-retry-rename-record', rr.ok === false && rr.deferred === true && rr.reason === 'page-busy' && reloads === 0 && recs.length === 1 && recs[0].kind === 'retry-rename' && recs[0].cid === 'cid-r4c' && recs[0].newTitle === 'M-0003 新标题', JSON.stringify({ rr, recs, reloads }));
  }
  // ---- R4：重试后 pending → stage2 验证；总 reload 预算 ≤2（R4 1 + R2 1） ----
  {
    let calls = 0;
    let reloads = 0;
    let relCons = 0;
    const rr = await renameWithRefreshVerify('ws://sandbox', 'M-0004 新标题', 'cid-r4d', {
      renameFn: async () => {
        calls++;
        return calls === 1 ? { ok: false, error: 'confirm-unavailable' } : { ok: false, pending: 'refresh-verify', cid: 'cid-r4d', newTitle: 'M-0004 新标题', beforeTitle: '旧' };
      },
      readTitle: async () => ({ ok: true, found: true, title: reloads >= 2 ? 'M-0004 新标题' : '旧标题' }),
      reloadFn: async () => { reloads++; },
      consumeReload: () => { relCons++; return relCons <= 2; },
      sleep: fastSleep, readbackTimeoutMs: 3000,
    });
    ok('r4-retry-then-pending-verify-budget-2', rr.ok === true && rr.verifiedAfterRefresh === true && reloads === 2 && relCons === 2 && calls === 2, JSON.stringify({ rr, calls, reloads, relCons }));
  }

  // ---- R3：pending-verification 记录：id 规则 / 原子写 / 唯一事实来源 / 幂等 / 删除 ----
  {
    fs.rmSync(pvDir, { recursive: true, force: true });
    const rec = { kind: 'verify', cid: 'cid-abc/../x', newTitle: 'M-0005 名字*含?非法:字符', beforeTitle: '旧标题', agentId: 'a1' };
    const id = pendingVerificationId(rec);
    const w1 = writePendingVerification(rec);
    const w2 = writePendingVerification(rec);
    const files = fs.existsSync(pvDir) ? fs.readdirSync(pvDir).filter((n) => n.endsWith('.json')) : [];
    const recs = readPendingVerifications();
    const okId = /^[A-Za-z0-9_-]+$/.test(id) && id.length <= 96 && /^[A-Za-z0-9_-]+$/.test(w1.id);
    ok('pending-record-id-sanitized-hash-idempotent', okId && id === w1.id && w1.id === w2.id && files.length === 1 && recs.length === 1 && recs[0].id === id && recs[0].ttlMs === 15 * 60 * 1000, JSON.stringify({ id, w1, files, recs }));
    const del = deletePendingVerification(id);
    ok('pending-record-consume-by-id', del === true && readPendingVerifications().length === 0 && fs.readdirSync(pvDir).filter((n) => n.endsWith('.json')).length === 0, JSON.stringify({ del }));

    // 过期判定
    const old = new Date(Date.now() - 16 * 60 * 1000).toISOString();
    const w3 = writePendingVerification({ kind: 'verify', cid: 'cid-exp', newTitle: 'N', createdAt: old });
    const recs3 = readPendingVerifications();
    ok('pending-record-ttl-expired-flag', w3.ok && recs3.length === 1 && recs3[0].expired === true, JSON.stringify(recs3));
  }

  // ---- TTL 到期按 kind 分流：verify → unverified 计数；retry-rename → confirm-unavailable 不计数 ----
  {
    fs.rmSync(pvDir, { recursive: true, force: true });
    const old = new Date(Date.now() - 20 * 60 * 1000).toISOString();
    const cidV = 'cid-ttl-verify';
    const cidR = 'cid-ttl-retry';
    writePendingVerification({ kind: 'verify', cid: cidV, newTitle: 'T1', createdAt: old });
    writePendingVerification({ kind: 'retry-rename', cid: cidR, newTitle: 'T2', createdAt: old });
    const c0 = unverifiedCount(cidV);
    const cR0 = unverifiedCount(cidR);
    const stats = await processPendingVerifications({ now: Date.now() });
    ok('pending-ttl-split-verify-unverified', stats.expired === 2 && stats.unverified === 1 && stats.confirmUnavailable === 1 && unverifiedCount(cidV) === c0 + 1 && unverifiedCount(cidR) === cR0 && fs.readdirSync(pvDir).filter((n) => n.endsWith('.json')).length === 0, JSON.stringify({ stats, cV: unverifiedCount(cidV), cR: unverifiedCount(cidR) }));
  }

  // ---- R3：unverified 计数退避（N=2 停手；成功改名复位） ----
  {
    const cidU = 'cid-unverified';
    const mkOpts = (extra = {}) => ({
      renameFn: async () => ({ ok: false, pending: 'refresh-verify', cid: cidU, newTitle: 'M-0006 新标题', beforeTitle: '旧' }),
      readTitle: async () => ({ ok: false, error: 'readback-eval-failed' }),
      reloadFn: async () => { }, consumeReload: () => true, sleep: fastSleep, readbackTimeoutMs: 1000, ...extra,
    });
    const r1 = await renameWithRefreshVerify('ws://sandbox', 'M-0006 新标题', cidU, mkOpts());
    const after1 = unverifiedCount(cidU);
    const r2 = await renameWithRefreshVerify('ws://sandbox', 'M-0006 新标题', cidU, mkOpts());
    const after2 = unverifiedCount(cidU);
    let renameCalls = 0;
    const backoffAfter2 = isUnverifiedBackoff(cidU);
    const r3 = await renameWithRefreshVerify('ws://sandbox', 'M-0006 新标题', cidU, mkOpts({ checkUnverifiedBackoff: true, renameFn: async () => { renameCalls++; return { ok: true }; } }));
    const r4 = await renameWithRefreshVerify('ws://sandbox', 'M-0006 新标题', cidU, mkOpts({ renameFn: async () => ({ ok: true, title: 'M-0006 新标题' }) }));
    ok('unverified-backoff-n2-stops-then-reset-on-success', r1.unverified === true && after1 === 1 && r2.unverified === true && after2 === 2 && backoffAfter2 === true && r3.skipped === 'unverified-backoff' && renameCalls === 0 && r4.ok === true && unverifiedCount(cidU) === 0 && isUnverifiedBackoff(cidU) === false, JSON.stringify({ after1, after2, backoffAfter2, r3, r4ok: r4.ok, after: unverifiedCount(cidU) }));
  }
} finally {
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ }
}
console.log(JSON.stringify({ pass, fail }));
process.exit(fail ? 1 : 0);
