// 0.10.1 autoRecovery 账本：退避序列/Chrome totalCount=20 阈值耗尽/重武装 (b)/外部状态重置/防抖动（纯函数 + task-store 集成）。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { configureTaskStorage, createTask, getTask, markTaskBlocked, transitionTask, rearmTaskRecovery, updateTask } from './lib/task-store.mjs';
import { configureDiagnosticsStorage } from './lib/task-diagnostics.mjs';
import {
  initialAutoRecovery, onBlocked, onRecovered, canAutoRetry, retryAfterSecOf, rearmForUser, rearmForExternalChange,
  normalizeLegacyErrorCode, recoveryClass, detectFlapping, autoRecoverySummary, CHROME_TOTAL_MAX, UPLOAD_MAX_COUNT,
} from './lib/auto-recovery.mjs';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-0101-recovery-'));
let pass = 0, fail = 0;
const ok = (name, cond, extra = '') => { if (cond) { pass++; console.log('PASS ' + name); } else { fail++; console.log('FAIL ' + name + (extra ? ' :: ' + String(extra).slice(0, 900) : '')); } };
configureTaskStorage({ file: path.join(TMP, 'tasks.json'), logFile: path.join(TMP, 'scheduler.log') });
configureDiagnosticsStorage({ dir: path.join(TMP, 'diagnostics'), lockFile: path.join(TMP, 'diagnostics.lock'), logFile: path.join(TMP, 'scheduler.log') });

try {
  // 1) 旧码映射/分类
  const maps = [['page-budget-full', 'page-budget', 'page'], ['port-foreign', 'chrome-port-foreign', 'chrome'], ['cdp-down', 'cdp-timeout', 'chrome'], ['chrome-down', 'chrome-unavailable', 'chrome'], ['upload-card-missing', 'upload-failed', 'upload'], ['conversation-drift-during-wait', 'conversation-drift', '']];
  ok('legacy-code-map-and-class', maps.every(([a, b, cls]) => normalizeLegacyErrorCode(a) === b && recoveryClass(a) === cls), JSON.stringify(maps.map(([a, b, cls]) => [normalizeLegacyErrorCode(a), recoveryClass(a), b, cls])));

  // 2) Chrome 类退避与 totalCount 阈值 = 20 耗尽
  let ar = initialAutoRecovery();
  const backs = [];
  for (let i = 0; i < CHROME_TOTAL_MAX; i++) {
    const r = onBlocked(ar, 'cdp-timeout', 1000000 + i * 1000);
    ar = r.autoRecovery;
    if (i < 6) backs.push(ar.backoffSec);
    if (i === CHROME_TOTAL_MAX - 2) ok('chrome-19-not-exhausted', ar.exhausted === false && ar.totalCount === 19 && ar.count === 19, JSON.stringify(ar));
  }
  ok('chrome-backoff-sequence', backs.slice(0, 5).join(',') === '5,10,30,60,60', JSON.stringify(backs));
  ok('chrome-totalCount-20-exhausted', ar.exhausted === true && ar.totalCount === 20 && ar.nextAt === '' && ar.backoffSec === 0, JSON.stringify(ar));
  const fakeTask20 = { status: 'blocked', errorCode: 'cdp-timeout', autoRecovery: ar };
  ok('canAutoRetry-false-exhausted', canAutoRetry(fakeTask20, 99999999) === false && retryAfterSecOf(fakeTask20) === 0);
  const notDue = { status: 'blocked', errorCode: 'cdp-timeout', autoRecovery: onBlocked(initialAutoRecovery(), 'cdp-timeout', 1000).autoRecovery };
  ok('canAutoRetry-backoff-wait', canAutoRetry(notDue, 1000) === false && canAutoRetry(notDue, 1000 + 5000) === true && retryAfterSecOf(notDue, 1000) === 5, JSON.stringify({ r: retryAfterSecOf(notDue, 1000) }));

  // 3) 重武装 (b)：用户重下单只重置 count/exhausted、不重置 totalCount → 达 20 后每次最多 1 次尝试
  const reUser = rearmForUser(ar, 5000000);
  ok('rearm-user-keeps-totalCount', reUser.count === 0 && reUser.exhausted === false && reUser.totalCount === 20, JSON.stringify(reUser));
  const nextTry = onBlocked(reUser, 'cdp-timeout', 5001000).autoRecovery;
  ok('rearm-user-one-attempt-then-exhausted', nextTry.count === 1 && nextTry.totalCount === 21 && nextTry.exhausted === true, JSON.stringify(nextTry));
  const reExt = rearmForExternalChange(ar, 5000000);
  ok('rearm-external-resets-totalCount', reExt.count === 0 && reExt.totalCount === 0 && reExt.exhausted === false, JSON.stringify(reExt));
  const afterExt = onBlocked(reExt, 'cdp-timeout', 5001000).autoRecovery;
  ok('rearm-external-next-not-exhausted', afterExt.count === 1 && afterExt.totalCount === 1 && afterExt.exhausted === false, JSON.stringify(afterExt));

  // 4) 上传/页面类：退避 15→30→60→120→300，count=5 耗尽
  let up = initialAutoRecovery();
  const upBacks = [];
  for (let i = 0; i < UPLOAD_MAX_COUNT; i++) { up = onBlocked(up, 'upload-failed', 2000000 + i * 1000).autoRecovery; upBacks.push(up.backoffSec); }
  ok('upload-backoff-and-count-5-exhausted', upBacks.join(',') === '15,30,60,120,0' && up.count === 5 && up.exhausted === true, JSON.stringify({ upBacks, up }));
  const pageAr = onBlocked(initialAutoRecovery(), 'page-budget', 3000).autoRecovery;
  ok('page-budget-class-schedule', pageAr.backoffSec === 15 && pageAr.nextAt.includes('1970-01-01T00:00:18.000Z'), JSON.stringify(pageAr));

  // detectFlapping：与 transitionTask 写入的 recoveryHistory.reason 匹配（blocked-probe-requeue），非死代码
  const flapTask = { recoveryHistory: [{ at: new Date(1000).toISOString(), action: 'transition', reason: 'blocked-probe-requeue' }, { at: new Date(2000).toISOString(), action: 'transition', reason: 'blocked-probe-requeue' }], autoRecovery: initialAutoRecovery() };
  const flap = detectFlapping(flapTask, 'blocked-probe-requeue', 3000);
  ok('detect-flapping-3-in-10min', flap.flapping === true && flap.autoRecovery.exhausted === true && flap.autoRecovery.nextAt === '', JSON.stringify(flap));
  // 上传/页面类 onRecovered 保留 count（不能每轮 requeue 清零导致永不耗尽）
  const arUp = onBlocked(initialAutoRecovery(), 'upload-failed', 4000).autoRecovery;
  const arRec = onRecovered(arUp, 5000);
  const arUp2 = onBlocked(arRec, 'upload-failed', 6000).autoRecovery;
  ok('upload-onRecovered-keeps-count', arRec.count === 1 && arUp2.count === 2 && arUp2.backoffSec === 30, JSON.stringify({ arUp, arRec, arUp2 }));

  // 6) task-store 集成：blocked→running→blocked 5 轮上传账本耗尽；nextAction 面向用户；rearmTaskRecovery 保留 totalCount
  await createTask({ taskId: 'ar-t1', agentId: 'ag-ar', kind: 'ask', prompt: 'x', status: 'queued', phase: 'received' });
  for (let i = 1; i <= UPLOAD_MAX_COUNT; i++) {
    await updateTask('ar-t1', { status: 'running', phase: 'uploading', errorCode: '' }, { recovery: true }).catch(() => {});
    await markTaskBlocked('ar-t1', 'blocked_runtime', { reason: 'upload-failed', errorCode: 'upload-failed' });
    const cur = getTask('ar-t1');
    if (i < UPLOAD_MAX_COUNT) {
      const tr = await transitionTask('ar-t1', { from: { status: 'blocked', phase: 'blocked_runtime', errorCode: 'upload-failed' }, to: { status: 'running', phase: 'retrying', reason: 'probe-requeue', errorCode: '' }, reason: 'probe-requeue' });
      if (!tr.ok) { ok('ar-transition-' + i, false, JSON.stringify(tr)); break; }
    }
  }
  const t1 = getTask('ar-t1');
  ok('task-blocked-5-rounds-exhausted', t1.status === 'blocked' && t1.autoRecovery && t1.autoRecovery.count === 5 && t1.autoRecovery.exhausted === true && /自动恢复已暂停|自动恢复已达上限/.test(String(t1.nextAction)), JSON.stringify({ ar: t1.autoRecovery, nextAction: t1.nextAction }));
  const rearmed = await rearmTaskRecovery('ar-t1', { external: false });
  ok('task-rearm-user-keeps-totalCount', rearmed && rearmed.autoRecovery.count === 0 && rearmed.autoRecovery.exhausted === false && rearmed.autoRecovery.totalCount >= 5, JSON.stringify(rearmed && rearmed.autoRecovery));
} finally {
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ }
}
console.log(JSON.stringify({ pass, fail }));
process.exitCode = fail ? 1 : 0;
