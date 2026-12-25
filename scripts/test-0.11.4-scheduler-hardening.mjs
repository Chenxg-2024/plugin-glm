// 0.11.4 调度器硬化：漂移/可见性/Chrome flapping 纯函数 + 上传总时限 fake clock + 关键落点静态断言
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runUploadPipeline, sizeLabel } from './lib/upload-pipeline.mjs';
import { clampUploadTimeoutSec, buildPageDrift, classifyDriftFailure, computeFlapping, summarizeTaskPage, decideDriftRecovery, decidePageActivation, recordRestartHistory } from './lib/scheduler-resilience.mjs';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-0114-hardening-'));
let pass = 0, fail = 0;
const ok = (name, cond, extra = '') => { if (cond) { pass++; console.log('PASS ' + name); } else { fail++; console.log('FAIL ' + name + (extra ? ' :: ' + String(extra).slice(0, 700) : '')); } };

try {
  ok('clamp-upload-timeout-default-and-bounds', clampUploadTimeoutSec(undefined) === 600 && clampUploadTimeoutSec(5) === 30 && clampUploadTimeoutSec(99999) === 1800 && clampUploadTimeoutSec('x') === 600, JSON.stringify([clampUploadTimeoutSec(undefined), clampUploadTimeoutSec(5), clampUploadTimeoutSec(99999), clampUploadTimeoutSec('x')]));
  const drift = buildPageDrift({ expectedCid: 'exp-1', currentCid: 'cur-2', targetId: 't-1', stage: 'wait', action: 'readonly-recover', recoverable: false, cause: 'page-switch' });
  ok('drift-shape', drift.expectedCid === 'exp-1' && drift.currentCid === 'cur-2' && drift.stage === 'wait' && drift.recoverable === false && typeof drift.at === 'string', JSON.stringify(drift));
  ok('drift-classify-transient-vs-permanent', classifyDriftFailure('Chrome unavailable: CDP timeout') === 'transient' && classifyDriftFailure('target closed') === 'transient' && classifyDriftFailure('原会话不存在 conversation not found') === 'permanent' && classifyDriftFailure('页面会话已漂移') === 'transient' && classifyDriftFailure('Target crashed / Session closed') === 'transient' && classifyDriftFailure('No target with given id found') === 'transient' && classifyDriftFailure('Session with given id not found') === 'transient');
  const d1 = decideDriftRecovery({ attempt: 1, causeKind: 'permanent', nowMs: 1, endMs: 999999 });
  const d2 = decideDriftRecovery({ attempt: 1, causeKind: 'transient', nowMs: 1, endMs: 999999 });
  const d4 = decideDriftRecovery({ attempt: 4, causeKind: 'transient', nowMs: 1, endMs: 999999 });
  const d3 = decideDriftRecovery({ attempt: 5, causeKind: 'transient', nowMs: 1, endMs: 999999 });
  const d6 = decideDriftRecovery({ attempt: 6, causeKind: 'transient', nowMs: 1, endMs: 999999 });
  ok('drift-recovery-bounded-no-resend', d1.action === 'blocked' && d1.recoveryAction === 'manual' && d1.noResend === true && d2.action === 'retry' && d2.noResend === true && d4.action === 'retry' && d3.action === 'blocked' && d3.noResend === true && d6.action === 'blocked', JSON.stringify({ d1, d2, d4, d3, d6 }));
  const h1 = recordRestartHistory([], 1000, 600000);
  const h2 = recordRestartHistory(h1, 2000, 600000);
  const h2Recovered = recordRestartHistory(h2, 2500, 600000); // simulates another restart after recovery; history not cleared
  const h3 = recordRestartHistory(h2, 3000, 600000);
  ok('restart-history-sliding-not-reset', h1.length === 1 && h2.length === 2 && computeFlapping(h2, 2500, 600000, 3).flapping === false && h2Recovered.length === 3 && computeFlapping(h3, 3100, 600000, 3).flapping === true, JSON.stringify({ h1, h2, h2Recovered, h3 }));
  const a0 = decidePageActivation({ configFlag: false, pages: [], targetId: 't1' });
  const a1 = decidePageActivation({ configFlag: true, pages: [{ id: 'u1', type: 'page', url: 'https://example.com' }], targetId: 't1' });
  const a2 = decidePageActivation({ configFlag: true, pages: [{ id: 't1', type: 'page', url: 'https://chatglm.cn/chat/general/1' }], targetId: 't1' });
  const a3 = decidePageActivation({ configFlag: true, activated: true, pages: [], targetId: 't1' });
  ok('page-activation-default-off-external-once', a0.allow === false && a0.reason === 'default-off' && a1.allow === false && a1.reason === 'external-page' && a2.allow === true && a3.allow === false && a3.reason === 'once-per-task', JSON.stringify({ a0, a1, a2, a3 }));
  let cf = null; let importErr = '';
  try { const m = await import('./lib/server-tools.mjs'); cf = m.classifyTaskFailure; } catch (e) { importErr = String(e && e.message || e); }
  ok('server-tools-import', typeof cf === 'function' && !importErr, importErr);
  ok('classify-is-function', typeof cf === 'function');
  const cDrift = typeof cf === 'function' ? cf(Object.assign(new Error('页面会话已漂移'), { code: 'conversation-drift' }), { status: 'running', phase: 'sent' }) : null;
  ok('classify-conversation-drift-blocked-manual', !!cf && cDrift && cDrift.action === 'blocked' && cDrift.phase === 'blocked_runtime' && cDrift.errorCode === 'conversation-drift' && cDrift.recoveryAction === 'manual' && /不重发/.test(String(cDrift.nextAction || '')), JSON.stringify(cDrift));
  const f1 = computeFlapping([0, 100000, 200000], 250000, 600000, 3);
  const f2 = computeFlapping([0, 100000, 200000], 700000, 600000, 3);
  const f3 = computeFlapping([1000, 2000], 3000, 600000, 3);
  ok('flapping-sliding-window', f1.flapping === true && f1.count === 3 && f2.count === 1 && f2.flapping === false && f3.flapping === false, JSON.stringify({ f1, f2, f3 }));
  const sp = summarizeTaskPage({ phase: 'sent', cid: 'cid-x', errorCode: 'conversation-drift', heartbeatAt: new Date(1000000).toISOString(), pageDrift: drift }, 1000000 + 45000);
  ok('active-task-page-summary', sp.state === 'sent' && sp.lastErrorCode === 'conversation-drift' && sp.heartbeatAgeSec === 45 && sp.conversationUrl.includes('cid-x') && sp.pageDrift && sp.pageDrift.expectedCid === 'exp-1', JSON.stringify(sp));

  // 上传总时限：fake clock 慢上传到 totalTimeoutSec 后终止 upload-timeout、不再整页第二轮、80% warning、账本不冒充成功
  const f1p = path.join(TMP, 'a.txt'); const f2p = path.join(TMP, 'b.txt');
  fs.writeFileSync(f1p, 'hello-a', 'utf8'); fs.writeFileSync(f2p, 'hello-b', 'utf8');
  const files = [{ path: f1p, name: 'a.txt', size: fs.statSync(f1p).size }, { path: f2p, name: 'b.txt', size: fs.statSync(f2p).size }];
  const clock = { t: 1000000 }; const events = []; let setCalls = 0, clearCalls = 0; const cards = new Map();
  const adapter = {
    now: () => clock.t,
    sleep: (ms) => { clock.t += Math.max(0, Number(ms) || 0); return Promise.resolve(); },
    onEvent: (ev) => events.push(ev),
    async setFiles(paths) { setCalls++; for (const p of paths) cards.set(p, path.basename(p)); },
    async readCards() { return []; },
    async clickRetry() { return true; },
    async deleteCard() { return true; },
    async clearAll() { clearCalls++; cards.clear(); },
    async detectUploadWaf() { return { waf405: false, hits: [] }; },
  };
  let err = null;
  try { await runUploadPipeline(files, adapter, { timeoutSec: 120, totalTimeoutSec: 30, clearBeforeStart: true }); } catch (e) { err = e; }
  const hadWarn = events.some((e) => e && e.type === 'upload-deadline-warning');
  const hadFail = events.some((e) => e && e.type === 'upload-failed' && e.totalTimeout === true);
  ok('upload-total-timeout-throws', !!err && err.code === 'upload-timeout' && err.timeoutTotal === true && Number(err.deadlineSec) === 30, JSON.stringify({ msg: err && err.message, code: err && err.code, timeoutTotal: err && err.timeoutTotal, deadline: err && err.deadlineSec }));
  ok('upload-total-timeout-no-second-page-round', clearCalls === 1 && setCalls === 1, JSON.stringify({ clearCalls, setCalls, events: events.map((e) => e && e.type) }));
  ok('upload-total-timeout-progress-warning', hadWarn && hadFail && events.some((e) => e && e.type === 'upload-progress'), JSON.stringify({ hadWarn, hadFail }));

  // 关键代码落点（静态证明 0.11.4 硬化补丁存在；行为另由集成测试覆盖）
  const srv = fs.readFileSync(path.join(ROOT, 'lib', 'server-tools.mjs'), 'utf8');
  const health = fs.readFileSync(path.join(ROOT, 'glm-mcp-server.mjs'), 'utf8');
  const chrome = fs.readFileSync(path.join(ROOT, 'lib', 'chrome-lifecycle.mjs'), 'utf8');
  const page = fs.readFileSync(path.join(ROOT, 'lib', 'glm-page.mjs'), 'utf8');
  ok('server-tools-drift-route', srv.includes('page-drift-detected') && srv.includes('classifyDriftFailure') && srv.includes('conversation-drift') && srv.includes("recoveryAction: 'manual'") && /recoverRounds <= limit/.test(srv) && /decideDriftRecovery\(/.test(srv) && /from ['"]\.\/scheduler-resilience\.mjs['"]/.test(srv));
  ok('server-tools-activation-opt-in-and-upload-timeout', srv.includes('bringTaskPageToFront === true') && srv.includes('page-activate-skipped-external') && srv.includes('uploadTimeoutSec: clampUploadTimeoutSec(readConfig().uploadTimeoutSec, 600)') && /decidePageActivation\(/.test(srv));
  ok('health-active-task-pages-fields', health.includes('summarizeTaskPage(t, Date.now())'));
  ok('chrome-flapping-health-fields', chrome.includes('restartHistory') && chrome.includes('recentRestarts') && chrome.includes('flapping:') && chrome.includes('lastRestartAt'));
  ok('upload-timeout-wired-in-page', page.includes('totalTimeoutSec,') && page.includes('clampUploadTimeoutSec'));
} finally {
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ }
}
console.log(JSON.stringify({ pass, fail }));
process.exit(fail ? 1 : 0);
