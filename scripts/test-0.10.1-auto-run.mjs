// 0.10.1 自动运行/阻塞立即反馈/CAS 并发/隔离自评审恢复（离线，不依赖真实 Chrome）。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { configureTaskStorage, createTask, getTask, readTasks, markTaskBlocked, updateTask, transitionTask, claimTask, recoverInterruptedTasks, scanOrphansPeriodic, takeoverExpiredLeases, taskCacheRevision } from './lib/task-store.mjs';
import { configureDiagnosticsStorage } from './lib/task-diagnostics.mjs';
import { runTool, callTool, configureKickTest, configureLaunchTest, configureRecoverTest, configurePageStateTest, probeBlockedTasksForScheduler, ensureModelReadyForSend, configureModelCheckTest, hasSentEvidence, clearSendSubmitIfUnsent, resumeOrphanedTasks, reconcileTaskDelivery, classifyTaskFailure } from './lib/server-tools.mjs';
import { scanFilesForRectification, scanFilesForRectificationAsync, loadRectificationRules, rectificationKBStatus, rectificationScanRules, rectificationFromScannedFiles } from './lib/rectification-kb.mjs';
import { selectNextTasks, computeQueueMetrics, readSchedulerConfig } from './lib/task-scheduler.mjs';
import { digestFiles } from './lib/fast-digest.mjs';
import { schedulerCoreStatus, planScheduleRust, preflightDigestScan } from './lib/scheduler-core.mjs';
import { putResult, getResult } from './lib/task-result-cache.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-0101-auto-'));
let pass = 0, fail = 0;
const ok = (name, cond, extra = '') => { if (cond) { pass++; console.log('PASS ' + name); } else { fail++; console.log('FAIL ' + name + (extra ? ' :: ' + String(extra).slice(0, 900) : '')); } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

configureTaskStorage({ file: path.join(TMP, 'tasks.json'), logFile: path.join(TMP, 'scheduler.log') });
configureDiagnosticsStorage({ dir: path.join(TMP, 'diagnostics'), lockFile: path.join(TMP, 'diagnostics.lock'), logFile: path.join(TMP, 'scheduler.log') });

try {
  const launched = [];
  const kicks = [];
  configureLaunchTest((t) => { launched.push(t.taskId); });
  configureKickTest({ disabled: true, onKick: (id) => kicks.push(id) });

  // 1) 同步调用命中 blocked 候选：≤2s 返回结构化摘要（不等待 timeoutSec），异步触发 kick。
  const r1 = await runTool('agent-block', 'glm_ask', { prompt: 'blocked-candidate-hello', async: true, timeoutSec: 30 });
  ok('blocked-candidate-created', !!r1 && r1.ok === true && !!r1.taskId, JSON.stringify(r1));
  await markTaskBlocked(r1.taskId, 'blocked_login', { reason: 'login-required', errorCode: 'login-required', nextAction: '请用户本人登录' });
  const t0 = Date.now();
  const r2 = await runTool('agent-block', 'glm_ask', { prompt: 'blocked-candidate-hello', async: false, timeoutSec: 30 });
  const dt = Date.now() - t0;
  ok('blocked-candidate-fast-feedback', r2.ok === true && r2.pending === true && r2.blocked === true && r2.recoveryRequested === true && (r2.reusedTaskId === r1.taskId || r2.taskId === r1.taskId) && dt < 2000 && kicks.includes(r1.taskId), JSON.stringify({ dt, r2, kicks }));

  // 2) 同步等待中任务转 blocked：≤1s 返回（不等到 timeoutSec=30s）。
  const waitPromise = runTool('agent-waiter', 'glm_ask', { prompt: 'sync-wait-becomes-blocked', async: false, timeoutSec: 30 });
  const blocker = (async () => {
    for (let i = 0; i < 100; i++) {
      const list = Object.values(readTasks().tasks || {});
      const hit = list.find((t) => t.agentId === 'agent-waiter');
      if (hit) { await markTaskBlocked(hit.taskId, 'blocked_login', { reason: 'login-required', errorCode: 'login-required' }); return hit.taskId; }
      await sleep(20);
    }
    return '';
  })();
  const t1 = Date.now();
  const rw = await waitPromise;
  const dt1 = Date.now() - t1;
  await blocker;
  ok('sync-wait-blocked-returns-fast', rw.ok === true && rw.pending === true && rw.blocked === true && rw.blockedReason === 'login-required' && dt1 < 2000, JSON.stringify({ dt1, rw }));

  // 3) CAS 并发恢复同一 blocked：仅 1 次成功，其余 stale-state。
  const cas = await createTask({ taskId: 'cas-task-1', agentId: 'ag-cas', kind: 'ask', prompt: 'p', status: 'blocked', phase: 'blocked_login', errorCode: 'login-required' });
  const snap = getTask('cas-task-1');
  const casResults = await Promise.all(Array.from({ length: 5 }, () => transitionTask('cas-task-1', {
    from: { status: 'blocked', phase: 'blocked_login', errorCode: 'login-required' },
    to: { status: 'running', phase: 'retrying', reason: 'cas-test', errorCode: '', eligibleAt: new Date().toISOString() },
    reason: 'cas-test',
  })));
  const okCount = casResults.filter((x) => x.ok).length;
  const staleCount = casResults.filter((x) => !x.ok && x.reason === 'stale-state').length;
  ok('cas-concurrent-one-winner', cas && okCount === 1 && staleCount === 4 && getTask('cas-task-1').status === 'running', JSON.stringify({ okCount, staleCount, casResults }));

  // 4) 运行态 ABA：from.updatedAt 不匹配被拒（非 blocked 豁免不适用）。
  await createTask({ taskId: 'cas-aba', agentId: 'ag-aba', kind: 'ask', prompt: 'p', status: 'queued', phase: 'received' });
  const claimed = await claimTask('cas-aba', { ownerPid: process.pid, ttlMs: 30000 });
  const beforeAba = getTask('cas-aba');
  const abaOk = await transitionTask('cas-aba', { from: { status: 'running', phase: 'claimed', errorCode: '', updatedAt: beforeAba.updatedAt }, to: { phase: 'preparing' }, reason: 'prep' });
  await sleep(5);
  await updateTask('cas-aba', { reason: 'touched' });
  const abaStale = await transitionTask('cas-aba', { from: { status: 'running', phase: 'preparing', errorCode: '', updatedAt: beforeAba.updatedAt }, to: { phase: 'uploading' }, reason: 'stale' });
  ok('cas-updatedAt-aba-rejected', !!claimed && abaOk.ok === true && abaStale.ok === false && abaStale.reason === 'stale-state', JSON.stringify({ abaOk, abaStale }));

  // 5) 无 agents.json 记录的隔离自评审 blocked_login + 已登录 → 自动 requeue worker（不依赖 agent 记录）。
  const collected = [];
  configureLaunchTest((t) => { launched.push(t.taskId); });
  const beforeLaunch = launched.length;
  configureRecoverTest({
    probeBlockedPage: async () => ({ id: 'tab-probe', webSocketDebuggerUrl: 'ws://fake-probe' }),
    probeBlockedStatus: async () => ({ loginState: 'in', modelButton: 'GLM-5.4 深度' }),
  });
  await createTask({ taskId: 'iso-blocked-1', agentId: 'plugin-self-review-abc-9999', kind: 'self-review', prompt: 'p', status: 'blocked', phase: 'blocked_login', errorCode: 'login-required', resumePhase: 'received', isolate: true });
  const pr1 = await probeBlockedTasksForScheduler(getTask('iso-blocked-1'), { force: true });
  const it1 = getTask('iso-blocked-1');
  ok('blocked-login-isolated-auto-recover', pr1.action === 'requeued' && it1.status === 'running' && it1.phase === 'retrying' && Number(it1.retryAttempts || 0) === 0 && launched.length > beforeLaunch && launched.includes('iso-blocked-1'), JSON.stringify({ pr1, it1: { status: it1.status, phase: it1.phase, retry: it1.retryAttempts }, launched }));

  // 6) RC-9：sending 阶段无 cid/baseline 视为肯定未发送 → 安全 requeue（不再误判 resume-uncertain）。
  await createTask({ taskId: 'sending-nocid-1', agentId: 'agent-send0', kind: 'ask', prompt: 'p', status: 'blocked', phase: 'blocked_runtime', errorCode: 'cdp-down', resumePhase: 'sending' });
  const pr2 = await probeBlockedTasksForScheduler(getTask('sending-nocid-1'), { force: true });
  const it2 = getTask('sending-nocid-1');
  ok('sending-nocid-requeues-not-uncertain', pr2.action === 'requeued' && it2.status === 'running' && it2.phase === 'retrying' && it2.errorCode !== 'resume-uncertain' && Number(it2.retryAttempts || 0) === 0, JSON.stringify({ pr2, it2: { status: it2.status, phase: it2.phase, code: it2.errorCode } }));

  // 6b) P1-1：sending 且已落盘 sendSubmitAt（正向提交标记）→ 可能已发送，不得判肯定未发送/不得重排 worker。
  await createTask({ taskId: 'sending-submitted-1', agentId: 'agent-send1', kind: 'ask', prompt: 'p', status: 'blocked', phase: 'blocked_runtime', errorCode: 'cdp-timeout', resumePhase: 'sending', sendSubmitAt: '2026-12-19T17:00:00.000Z' });
  const pr2b = await probeBlockedTasksForScheduler(getTask('sending-submitted-1'), { force: true });
  const it2b = getTask('sending-submitted-1');
  ok('sending-with-submit-mark-conservative-uncertain', pr2b.action === 'blocked-uncertain' && it2b.status === 'blocked' && it2b.errorCode === 'resume-uncertain' && it2b.resumeUncertain === true, JSON.stringify({ pr2b, it2b: { s: it2b.status, c: it2b.errorCode } }));

  // 6c) P0（WorkBuddy 会话 92f83f0e…）：复用会话页 baseline>0（页面既有消息）+ upload-failed（无 sendSubmitAt/sendBinding）
  //     必须判未发送可重排，不得被判“已发送”→ resume-uncertain 死锁。
  const evReuse = hasSentEvidence({ phase: 'blocked_runtime', errorCode: 'upload-failed', resumePhase: 'sending', userMsgBaseline: 1, assistantMsgBaseline: 1, latestBaseline: { userMsgBaseline: 1, assistantMsgBaseline: 1 } });
  ok('p0-upload-failed-reused-page-baseline-unsent', evReuse.state === 'unsent', JSON.stringify(evReuse));
  const evReuseMark = hasSentEvidence({ resumePhase: 'sending', userMsgBaseline: 1, assistantMsgBaseline: 1, sendSubmitAt: '2026-12-19T20:00:00.000Z' });
  ok('p0-sending-with-submit-mark-uncertain', evReuseMark.state === 'uncertain', JSON.stringify(evReuseMark));
  const evAdvance = hasSentEvidence({ resumePhase: 'sending', userMsgBaseline: 1, assistantMsgBaseline: 1, conversationUserCount: 2 });
  ok('p0-conversation-advanced-count-sent', evAdvance.state === 'sent', JSON.stringify(evAdvance));
  await createTask({ taskId: 'upload-failed-reuse-1', agentId: 'agent-reuse', kind: 'ask', prompt: 'p', status: 'blocked', phase: 'blocked_runtime', errorCode: 'upload-failed', resumePhase: 'sending', userMsgBaseline: 1, assistantMsgBaseline: 1, latestBaseline: { userMsgBaseline: 1, assistantMsgBaseline: 1 }, upload: { total: 1, done: 0, failed: 1, lastEvent: 'upload-failed' } });
  const pr2c = await probeBlockedTasksForScheduler(getTask('upload-failed-reuse-1'), { force: true });
  const it2c = getTask('upload-failed-reuse-1');
  ok('p0-upload-failed-reuse-requeues-not-uncertain', pr2c.action === 'requeued' && it2c.status === 'running' && it2c.phase === 'retrying' && it2c.errorCode !== 'resume-uncertain' && it2c.resumeUncertain !== true, JSON.stringify({ pr2c, it2c: { s: it2c.status, p: it2c.phase, c: it2c.errorCode, ru: it2c.resumeUncertain } }));

  // 7) 已发送但无 cid（resumePhase=sent）→ resume-uncertain + 两条出路 nextAction。
  configureRecoverTest({
    probeBlockedPage: async () => ({ id: 'tab-probe', webSocketDebuggerUrl: 'ws://fake-probe' }),
    probeBlockedStatus: async () => ({ loginState: 'in', modelButton: 'GLM-5.4 深度' }),
  });
  await createTask({ taskId: 'sent-nocid-1', agentId: 'agent-sent0', kind: 'ask', prompt: 'p', status: 'blocked', phase: 'blocked_login', errorCode: 'login-required', resumePhase: 'sent' });
  const pr3 = await probeBlockedTasksForScheduler(getTask('sent-nocid-1'), { force: true });
  const it3 = getTask('sent-nocid-1');
  ok('sent-nocid-uncertain-two-exits', pr3.action === 'blocked-uncertain' && it3.status === 'blocked' && it3.errorCode === 'resume-uncertain' && it3.resumeUncertain === true && it3.nextAction.includes('glm_cancel') && it3.nextAction.includes('duplicatePolicy:"new"'), JSON.stringify({ pr3, it3: { status: it3.status, code: it3.errorCode, nextAction: it3.nextAction } }));

  // 7b) 0.10.2 失败整改知识库预检：含两个 chr 直接相加（运行期拼接夹具，源码不含触发字面量）的附件命中 WAF 条目 → invalid-files + rectification，不建任务不上传。
  {
    const badF = path.join(TMP, 'kb-bad.txt');
    const TRIG = 'chr' + '(34) + ' + 'chr(39)';
    fs.writeFileSync(badF, 'x = ' + TRIG + '\n', 'utf8');
    const goodF = path.join(TMP, 'kb-good.txt');
    fs.writeFileSync(goodF, 'single chr(34) is fine\n', 'utf8');
    const hit = scanFilesForRectification([badF, goodF]);
    const clean = scanFilesForRectification([goodF]);
    const r = await runTool('agent-kb', 'glm_ask', { prompt: 'kb-preflight-test', async: true, files: [badF] });
    ok('kb-preflight-waf-chr-pair-rectification', !!hit && hit.kbId === 'upload-waf-chr-concat' && hit.failedFiles.length === 1 && hit.failedFiles[0] === 'kb-bad.txt' && clean === null && !!r && r.ok === false && r.accepted === false && r.errorCode === 'invalid-files' && r.reasonCode === 'platform-waf-blocked' && !!r.rectification && r.rectification.kbId === 'upload-waf-chr-concat' && r.rectification.docsReadableBy === 'maintainer/user' && !/\x27\x27/.test(String(r.rectification.direction || '')) && /platform-waf-blocked/.test(String(r.detail || '')) && !r.taskId
      && r.rectification.errorCode === 'invalid-files' && r.rectification.errorCodeAtRuntime === 'platform-waf-blocked' && Array.isArray(r.rectification.nextSteps) && r.rectification.nextSteps.length >= 5 && /重新委托/.test(r.rectification.nextSteps.join(' ')) && /done/.test(r.rectification.nextSteps.join(' ')) && Array.isArray(r.rectification.compliantRewrites) && r.rectification.compliantRewrites.length >= 2 && r.rectification.compliantRewrites.join(' ').includes('strip') && !/chr\(\s*[0-9]+\s*\)\s*\+\s*chr\(/.test(JSON.stringify(r.rectification.compliantRewrites)), JSON.stringify({ hit, clean, r }).slice(0, 1600));

    // 0.10.2 R1：整文件跨行扫描 / 二进制 NUL 跳过 / 规则加载失败可观测 / 运行期 task.files + 通用兜底
    const multiF = path.join(TMP, 'kb-multi.txt');
    fs.writeFileSync(multiF, 'x = chr(34) +\n  chr(39)\n', 'utf8');
    const binF = path.join(TMP, 'kb-bin.bin');
    fs.writeFileSync(binF, Buffer.from([0, 104, 99, 104, 114, 40, 51, 52, 41, 32, 43, 32, 99, 104, 114, 40, 51, 57, 41, 0]));
    const hitM = scanFilesForRectification([multiF]);
    const asyncM = await scanFilesForRectificationAsync([{ path: multiF, sha256: 'kb-multi-sha-1' }]);
    const binHit = scanFilesForRectification([binF]);
    const kbSt = rectificationKBStatus();
    const missRules = loadRectificationRules(path.join(TMP, 'no-such-rules.json'));
    ok('r1-kb-whole-file-multiline-and-binary-skip', !!hitM && hitM.files[0].matches[0].line === 1 && !!asyncM && asyncM.kbId === 'upload-waf-chr-concat' && binHit === null && kbSt.ok === true && kbSt.rules >= 1 && missRules.ok === false && missRules.rules.length === 0, JSON.stringify({ hitM: hitM && hitM.files, asyncOk: !!asyncM, binHit, kbSt, missRules: { ok: missRules.ok, n: missRules.rules.length } }));
    ok('r3-rectification-strips-abs-path-and-excerpt', !!hitM && hitM.files[0].name === 'kb-multi.txt' && Object.keys(hitM.files[0]).sort().join(',') === 'matches,name' && Object.keys(hitM.files[0].matches[0]).join(',') === 'line' && !JSON.stringify(hitM).includes('pg-0101-auto-'), JSON.stringify(hitM && hitM.files[0]));
    const cWaf = classifyTaskFailure(Object.assign(new Error('upload-failed：附件上传失败 (chrome-lifecycle.mjs) code=platform-waf-blocked'), { code: 'platform-waf-blocked' }), { phase: 'uploading' });
    const cWaf2 = classifyTaskFailure(Object.assign(new Error('upload-failed：附件上传失败 (cdp.mjs) code=platform-waf-blocked'), { code: 'platform-waf-blocked' }), { phase: 'uploading' });
    const cUp = classifyTaskFailure(Object.assign(new Error('upload-failed：附件上传失败 (cdp.mjs) code=upload-failed'), { code: 'upload-failed' }), { phase: 'uploading' });
    const cTo = classifyTaskFailure(Object.assign(new Error('upload-failed：附件上传失败 (chrome-devtools.mjs) code=upload-timeout'), { code: 'upload-timeout' }), { phase: 'uploading' });
    const cChrome = classifyTaskFailure(new Error('cdp timeout connect 9024'), { phase: 'uploading' });
    const cEconn = classifyTaskFailure(Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:9024'), { code: 'ECONNREFUSED' }), { phase: 'uploading' });
    ok('r3-classify-upload-filename-chrome-cdp-not-misclassified', cWaf.errorCode === 'platform-waf-blocked' && cWaf.recoveryAction === 'kb-rectify' && cWaf.phase === 'blocked_runtime' && cWaf2.errorCode === 'platform-waf-blocked' && cUp.errorCode === 'upload-failed' && cUp.phase === 'blocked_runtime' && cTo.errorCode === 'upload-timeout' && cChrome.errorCode === 'cdp-timeout' && cEconn.errorCode === 'cdp-timeout' && cEconn.phase === 'blocked_runtime', JSON.stringify({ cWaf, cWaf2: cWaf2.errorCode, cUp, cTo: cTo.errorCode, cChrome: cChrome.errorCode, cEconn: cEconn.errorCode }).slice(0, 1200));
    // R1c P2-6①：KB 文档/源码/规则/测试文件自身扫描 clean（public 无内部 KB 文档时仅校验随包源码与规则）。
    {
      const pluginRoot = path.resolve(HERE, '..');
      const kbDoc = path.join(pluginRoot, 'docs', '知识库-失败整改.md');
      const kbSrc = path.join(HERE, 'lib', 'rectification-kb.mjs');
      const kbRules = path.join(HERE, 'lib', 'rectification-kb-rules.json');
      const selfTest = path.join(HERE, 'test-0.10.1-auto-run.mjs');
      const docExists = fs.existsSync(kbDoc);
      const selfClean = (!docExists || scanFilesForRectification([kbDoc]) === null) && scanFilesForRectification([kbSrc]) === null && scanFilesForRectification([kbRules]) === null && scanFilesForRectification([selfTest]) === null;
      ok('r5-kb-assets-self-scan-clean', selfClean, JSON.stringify({ docExists, docHit: docExists ? scanFilesForRectification([kbDoc]) : null, srcHit: scanFilesForRectification([kbSrc]), rulesHit: scanFilesForRectification([kbRules]), selfHit: scanFilesForRectification([selfTest]) }).slice(0, 800));
    }
    // R5：Rust scheduler core 预检（多线程单遍 读+SHA-256+KB 扫描）与 JS 回退逐字段对拍；public 无 native 时验证优雅回退。
    if (schedulerCoreStatus().enabled) {
      const rawList = [badF, goodF, multiF, binF];
      const jsMeta = await digestFiles(rawList);
      const jsRect = await scanFilesForRectificationAsync(jsMeta, { root: TMP });
      const rp = await preflightDigestScan(rawList, rectificationScanRules(), { minTotalBytes: 0 });
      const rRect = rp ? rectificationFromScannedFiles(rp.files) : null;
      ok('r5-rust-preflight-parity-with-js', !!rp && rp.files.length === jsMeta.length && rp.files.every((f, i) => f.path === jsMeta[i].path && f.name === jsMeta[i].name && f.size === jsMeta[i].size && f.sha256 === jsMeta[i].sha256) && !!rRect && !!jsRect && rRect.kbId === jsRect.kbId && JSON.stringify(rRect.failedFiles) === JSON.stringify(jsRect.failedFiles) && JSON.stringify(rRect.files) === JSON.stringify(jsRect.files), JSON.stringify({ threads: rp && rp.threads, js: jsMeta.map((m) => m.name), rust: rp && rp.files.map((m) => m.name), jsRect: jsRect && jsRect.failedFiles, rRect: rRect && rRect.failedFiles }).slice(0, 900));
      // runTool 走 Rust 多线程预检路径（≥512KiB）：大文件内命中→invalid-files+rectification 且不建任务。
      const bigBad = path.join(TMP, 'kb-big-bad.txt');
      fs.writeFileSync(bigBad, 'normal text line\n'.repeat(40000) + 'x = ' + TRIG + '\n', 'utf8');
      const rbig = await runTool('agent-kb-big', 'glm_ask', { prompt: 'kb-rust-big-preflight', async: true, files: [bigBad] });
      ok('r5-preflight-rust-path-in-runtool', !!rbig && rbig.ok === false && rbig.accepted === false && rbig.errorCode === 'invalid-files' && !!rbig.rectification && rbig.rectification.kbId === 'upload-waf-chr-concat' && Array.isArray(rbig.rectification.files) && rbig.rectification.files.some((f) => f.name === 'kb-big-bad.txt' && Array.isArray(f.matches) && f.matches.some((m) => m.line === 40001)) && !rbig.taskId, JSON.stringify(rbig && { ok: rbig.ok, errorCode: rbig.errorCode, kb: rbig.rectification && rbig.rectification.kbId, files: rbig.rectification && rbig.rectification.files }).slice(0, 800));
    } else {
      const rp = await preflightDigestScan([goodF], rectificationScanRules(), { minTotalBytes: 0 });
      ok('r5-rust-preflight-fallback-js-on-public', rp === null && planScheduleRust({}, {}) === null, JSON.stringify({ status: schedulerCoreStatus(), rp }));
    }

    const goodF2 = path.join(TMP, 'kb-good2.txt');
    fs.writeFileSync(goodF2, 'plain clean text\n', 'utf8');
    await createTask({ taskId: 'kb-runtime-1', agentId: 'agent-kb2', kind: 'ask', prompt: 'p', status: 'blocked', phase: 'blocked_runtime', errorCode: 'upload-failed', files: [{ name: 'kb-multi.txt', path: multiF, size: fs.statSync(multiF).size, sha256: 'kb-multi-sha-1' }] });
    const stHit = await callTool('glm_status', { agentId: 'agent-kb2', taskId: 'kb-runtime-1' });
    await createTask({ taskId: 'kb-runtime-2', agentId: 'agent-kb2', kind: 'ask', prompt: 'p', status: 'blocked', phase: 'blocked_runtime', errorCode: 'upload-failed', files: [{ name: 'kb-good2.txt', path: goodF2, size: fs.statSync(goodF2).size, sha256: 'kb-good-sha-2' }] });
    const stGen = await callTool('glm_status', { agentId: 'agent-kb2', taskId: 'kb-runtime-2' });
    ok('r1-runtime-rectification-from-task-files-and-generic-fallback', !!stHit && stHit.rectification && stHit.rectification.kbId === 'upload-waf-chr-concat' && stHit.rectification.failedFiles.includes('kb-multi.txt') && !!stGen && stGen.rectification && stGen.rectification.kbId === 'upload-failed-generic' && stGen.rectification.generic === true, JSON.stringify({ hit: stHit && { status: stHit.status, err: stHit.errorCode, r: stHit.rectification && stHit.rectification.kbId, tr: stHit.task && stHit.task.rectification && stHit.task.rectification.kbId }, gen: stGen && { status: stGen.status, r: stGen.rectification } }).slice(0, 900));
    await createTask({ taskId: 'waf-runtime-1', agentId: 'agent-kb2', kind: 'ask', prompt: 'p', status: 'blocked', phase: 'blocked_runtime', errorCode: 'platform-waf-blocked', files: [{ name: 'kb-good2.txt', path: goodF2, size: fs.statSync(goodF2).size, sha256: 'kb-good-sha-3' }] });
    const stWaf = await callTool('glm_status', { agentId: 'agent-kb2', taskId: 'waf-runtime-1' });
    ok('r2-global-waf-generic-rectification-no-auto-retry-hint', !!stWaf && stWaf.rectification && stWaf.rectification.kbId === 'platform-waf-generic' && stWaf.rectification.generic === true && stWaf.rectification.waf405 === true && /不会自动/.test(String(stWaf.rectification.cause || '')), JSON.stringify({ r: stWaf && stWaf.rectification && { kbId: stWaf.rectification.kbId, g: stWaf.rectification.generic, w: stWaf.rectification.waf405 } }));
  }

  // 8) P1-4 发送前模型校验：非 GLM-5.4 深度 → ensureDeepModel 一次 → 仍失败 → blocked_model；pageStatus 异常 → cdp-timeout（不误判 model-unavailable）。
  {
    let deepCalls = 0;
    let statusCalls = 0;
    configureModelCheckTest({
      pageStatus: async () => ({ modelButton: statusCalls++ === 0 ? 'GLM-4' : 'GLM-5.4 深度思考' }),
      ensureDeepModel: async () => { deepCalls++; },
    });
    const healed = await ensureModelReadyForSend('ws-model', 'model-task-none');
    ok('model-check-heals-after-ensureDeepModel', healed === true && deepCalls === 1 && statusCalls === 2, JSON.stringify({ healed, deepCalls, statusCalls }));

    let deepCalls2 = 0;
    let statusCalls2 = 0;
    configureModelCheckTest({ pageStatus: async () => ({ modelButton: statusCalls2++ === 0 ? 'GLM-4' : 'GLM-4' }), ensureDeepModel: async () => { deepCalls2++; } });
    await createTask({ taskId: 'model-blocked-1', agentId: 'ag-model', kind: 'ask', prompt: 'p', status: 'running', phase: 'preparing' });
    let modelErr = null;
    try { await ensureModelReadyForSend('ws-model', 'model-blocked-1'); } catch (e) { modelErr = e; }
    const mt = getTask('model-blocked-1');
    ok('model-check-blocked-model-after-retry', !!modelErr && modelErr.code === 'model-unavailable' && modelErr.taskClassified === true && deepCalls2 === 1 && mt.status === 'blocked' && mt.phase === 'blocked_model' && mt.errorCode === 'model-unavailable', JSON.stringify({ code: modelErr && modelErr.code, deepCalls2, mt: { status: mt.status, phase: mt.phase, errorCode: mt.errorCode } }));

    let deepCalls3 = 0;
    let statusCalls3 = 0;
    configureModelCheckTest({
      pageStatus: async () => { statusCalls3++; if (statusCalls3 === 1) return { modelButton: 'GLM-4' }; throw new Error('cdp closed'); },
      ensureDeepModel: async () => { deepCalls3++; },
    });
    await createTask({ taskId: 'model-cdp-1', agentId: 'ag-model', kind: 'ask', prompt: 'p', status: 'running', phase: 'preparing' });
    let cdpErr = null;
    try { await ensureModelReadyForSend('ws-model', 'model-cdp-1'); } catch (e) { cdpErr = e; }
    const ct = getTask('model-cdp-1');
    ok('model-check-page-status-error-cdp-timeout', !!cdpErr && cdpErr.code === 'cdp-timeout' && deepCalls3 === 1 && ct.status === 'running', JSON.stringify({ code: cdpErr && cdpErr.code, deepCalls3, status: ct.status }));
    configureModelCheckTest(null);
  }

  // 7d) 0.10.2 R1：page-wait/uploading 判未发送；send-lost 清 sendSubmitAt 恢复未发送语义。
  {
    const evPW = hasSentEvidence({ resumePhase: 'page-wait', userMsgBaseline: 1, assistantMsgBaseline: 1 });
    const evUP = hasSentEvidence({ resumePhase: 'uploading', userMsgBaseline: 1, assistantMsgBaseline: 1 });
    ok('r1-page-wait-uploading-unsent', evPW.state === 'unsent' && evUP.state === 'unsent', JSON.stringify({ evPW, evUP }));
    // R1c P2-3：旧阶段名 monitor / wait-reply（resumePhase 或 phase 回退）按已发送保守处理，不因 baseline>0 误重排。
    const evLeg1 = hasSentEvidence({ resumePhase: 'monitor', userMsgBaseline: 1, assistantMsgBaseline: 1 });
    const evLeg2 = hasSentEvidence({ phase: 'wait-reply', userMsgBaseline: 1, assistantMsgBaseline: 1 });
    ok('r1c-legacy-sent-phases-monitor-wait-reply', evLeg1.state === 'sent' && evLeg2.state === 'sent', JSON.stringify({ evLeg1, evLeg2 }));
    await createTask({ taskId: 'send-lost-1', agentId: 'agent-sl', kind: 'ask', prompt: 'p', status: 'running', phase: 'sending', sendSubmitAt: '2026-12-19T20:00:00.000Z' });
    await clearSendSubmitIfUnsent('send-lost-1', { ok: false, error: 'send-lost' });
    const sl = getTask('send-lost-1');
    ok('r1-send-lost-clears-submit-mark-unsent', sl.sendSubmitAt === '' && hasSentEvidence(sl).state === 'unsent', JSON.stringify({ sendSubmitAt: sl.sendSubmitAt, ev: hasSentEvidence(sl) }));
    await createTask({ taskId: 'send-crash-1', agentId: 'agent-sl2', kind: 'ask', prompt: 'p', status: 'running', phase: 'sending', sendSubmitAt: '2026-12-19T20:00:00.000Z' });
    await clearSendSubmitIfUnsent('send-crash-1', { ok: true });
    ok('r1-send-mark-kept-unless-confirmed-unsent', getTask('send-crash-1').sendSubmitAt !== '' && hasSentEvidence(getTask('send-crash-1')).state === 'uncertain', JSON.stringify(getTask('send-crash-1').sendSubmitAt));
  }

  // 7e) 0.10.2 R1 P1-1：重启（resumeOrphanedTasks）与页面丢失（reconcile 3 ticks）在 sending/uploading/page-wait 阶段走 hasSentEvidence 三路分流。
  {
    const RTMP = path.join(TMP, 'restart');
    fs.mkdirSync(RTMP, { recursive: true });
    configureTaskStorage({ file: path.join(RTMP, 'tasks.json'), logFile: path.join(RTMP, 'scheduler.log') });
    configureDiagnosticsStorage({ dir: path.join(RTMP, 'diagnostics'), lockFile: path.join(RTMP, 'diagnostics.lock'), logFile: path.join(RTMP, 'scheduler.log') });
    const launched2 = [];
    configureLaunchTest((t) => { launched2.push(t.taskId); });
    // 0.11.2：过期收尾启用后，重启 fixture 需在 taskMaxTtlSec 内（5 分钟前），仍大于 60s 心跳阈值。
    const oldTs = new Date(Date.now() - 5 * 60 * 1000).toISOString();
    await createTask({ taskId: 'restart-q-sending', agentId: 'ag-r', kind: 'ask', prompt: 'p', status: 'queued', phase: 'queued', resumePhase: 'sending', createdAt: oldTs, heartbeatAt: oldTs });
    await createTask({ taskId: 'restart-run-sending', agentId: 'ag-r2', kind: 'ask', prompt: 'p', status: 'running', phase: 'sending', createdAt: oldTs, heartbeatAt: oldTs });
    await createTask({ taskId: 'restart-run-uploading', agentId: 'ag-r3', kind: 'ask', prompt: 'p', status: 'running', phase: 'uploading', createdAt: oldTs, heartbeatAt: oldTs });
    await createTask({ taskId: 'restart-run-pagewait', agentId: 'ag-r4', kind: 'ask', prompt: 'p', status: 'running', phase: 'page-wait', createdAt: oldTs, heartbeatAt: oldTs });
    await createTask({ taskId: 'restart-sent-nocid', agentId: 'ag-r5', kind: 'ask', prompt: 'p', status: 'running', phase: 'sent', createdAt: oldTs, heartbeatAt: oldTs });
    const ro = await resumeOrphanedTasks({ boot: true });
    const q1 = getTask('restart-q-sending'); const r1 = getTask('restart-run-sending'); const r2 = getTask('restart-run-uploading'); const r3 = getTask('restart-run-pagewait'); const r4 = getTask('restart-sent-nocid');
    ok('r1-restart-sending-uploading-pagewait-requeue-not-uncertain', q1.status !== 'blocked' && q1.resumePhase === '' && r1.status === 'queued' && r1.phase === 'queued' && r2.status === 'queued' && r2.phase === 'queued' && r3.status === 'queued' && r3.phase === 'queued' && r4.status === 'blocked' && r4.errorCode === 'resume-uncertain' && r4.resumeUncertain === true && ro.abandoned.includes('restart-sent-nocid'), JSON.stringify({ q1: { s: q1.status, rp: q1.resumePhase }, r1: { s: r1.status, p: r1.phase }, r2: { s: r2.status, p: r2.phase }, r3: { s: r3.status, p: r3.phase }, r4: { s: r4.status, e: r4.errorCode }, ro }));

    configureRecoverTest({ reopen: async () => null, findExisting: async () => null, throttleMs: 0 });
    await createTask({ taskId: 'pl-sending', agentId: 'ag-p1', kind: 'ask', prompt: 'p', status: 'running', phase: 'sending', createdAt: oldTs, heartbeatAt: oldTs });
    await createTask({ taskId: 'pl-uploading', agentId: 'ag-p2', kind: 'ask', prompt: 'p', status: 'running', phase: 'uploading', createdAt: oldTs, heartbeatAt: oldTs });
    await createTask({ taskId: 'pl-pagewait', agentId: 'ag-p3', kind: 'ask', prompt: 'p', status: 'running', phase: 'page-wait', createdAt: oldTs, heartbeatAt: oldTs });
    await createTask({ taskId: 'pl-sent', agentId: 'ag-p4', kind: 'ask', prompt: 'p', status: 'running', phase: 'sent', createdAt: oldTs, heartbeatAt: oldTs });
    await reconcileTaskDelivery(); await reconcileTaskDelivery(); await reconcileTaskDelivery();
    const p1 = getTask('pl-sending'); const p2 = getTask('pl-uploading'); const p3 = getTask('pl-pagewait'); const p4 = getTask('pl-sent');
    ok('r1-pagelost-sending-uploading-pagewait-requeue-not-uncertain', p1.status === 'running' && p1.phase === 'retrying' && p2.phase === 'retrying' && p3.phase === 'retrying' && p1.errorCode !== 'resume-uncertain' && p2.errorCode !== 'resume-uncertain' && p3.errorCode !== 'resume-uncertain' && p4.status === 'blocked' && p4.errorCode === 'resume-uncertain', JSON.stringify({ p1: { s: p1.status, p: p1.phase, e: p1.errorCode }, p2: { s: p2.status, p: p2.phase, e: p2.errorCode }, p3: { s: p3.status, p: p3.phase, e: p3.errorCode }, p4: { s: p4.status, e: p4.errorCode } }));
    configureRecoverTest(null);
    configurePageStateTest(null);
  }

  // 7f) 0.10.2 R2 P1-A：sending 上传窗口（无 sendSubmitAt/sendBinding）在三处 task-store 恢复路径均视同 pre-send 重排（cid 有/无），有标记才保守 uncertain。
  {
    const PTMP = path.join(TMP, 'p1a');
    fs.mkdirSync(PTMP, { recursive: true });
    configureTaskStorage({ file: path.join(PTMP, 'tasks.json'), logFile: path.join(PTMP, 'scheduler.log') });
    configureDiagnosticsStorage({ dir: path.join(PTMP, 'diagnostics'), lockFile: path.join(PTMP, 'diagnostics.lock'), logFile: path.join(PTMP, 'scheduler.log') });
    const oldTs = '2026-12-19T00:00:00.000Z';
    const base = { agentId: 'ag-p1a', kind: 'ask', prompt: 'p', createdAt: oldTs, heartbeatAt: oldTs, updatedAt: oldTs, userMsgBaseline: 1, assistantMsgBaseline: 1, latestBaseline: { userMsgBaseline: 1, assistantMsgBaseline: 1 } };

    // A. 启动恢复 recoverInterruptedTasks：cid 有/无 × sending 无标记 → queued(pre-send)；有标记 → 保守 resume-uncertain
    await createTask({ ...base, taskId: 'ri-cid', status: 'running', phase: 'sending', conversationId: 'cid-ri-1', cid: 'cid-ri-1' });
    await createTask({ ...base, taskId: 'ri-nocid', agentId: 'ag-p1a2', status: 'running', phase: 'sending' });
    await createTask({ ...base, taskId: 'ri-mark', agentId: 'ag-p1a3', status: 'running', phase: 'sending', conversationId: 'cid-ri-3', cid: 'cid-ri-3', sendSubmitAt: '2026-12-19T00:01:00.000Z' });
    await recoverInterruptedTasks({ force: true });
    const ric = getTask('ri-cid'); const rin = getTask('ri-nocid'); const rim = getTask('ri-mark');
    ok('r2-p1a-recover-interrupted-sending-uploading-window-requeue', ric.status === 'queued' && ric.phase === 'queued' && ric.resumePhase === 'sending' && ric.resumeUncertain === false && rin.status === 'queued' && rin.phase === 'queued' && rin.resumeUncertain === false && rim.status === 'blocked' && rim.errorCode === 'resume-uncertain' && rim.resumeUncertain === true, JSON.stringify({ ric: { s: ric.status, p: ric.phase, rp: ric.resumePhase, ru: ric.resumeUncertain }, rin: { s: rin.status, p: rin.phase, ru: rin.resumeUncertain }, rim: { s: rim.status, e: rim.errorCode, ru: rim.resumeUncertain } }));

    // B. 周期孤儿扫描 scanOrphansPeriodic：cid 有/无 × sending 无标记 → retrying；有标记 → blocked resume-uncertain
    const oldHb = new Date(Date.now() - 180000).toISOString();
    await createTask({ ...base, taskId: 'sp-cid', status: 'running', phase: 'sending', conversationId: 'cid-sp-1', cid: 'cid-sp-1', heartbeatAt: oldHb });
    await createTask({ ...base, taskId: 'sp-nocid', agentId: 'ag-p1a4', status: 'running', phase: 'sending', heartbeatAt: oldHb });
    await createTask({ ...base, taskId: 'sp-mark', agentId: 'ag-p1a5', status: 'running', phase: 'sending', conversationId: 'cid-sp-3', cid: 'cid-sp-3', sendSubmitAt: '2026-12-19T00:01:00.000Z', heartbeatAt: oldHb });
    await scanOrphansPeriodic({ localTasks: [], heartbeatPeriodMs: 30000, now: Date.now() });
    const spc = getTask('sp-cid'); const spn = getTask('sp-nocid'); const spm = getTask('sp-mark');
    ok('r2-p1a-orphan-periodic-sending-window-retrying', spc.status === 'running' && spc.phase === 'retrying' && spc.resumePhase === 'sending' && spc.resumeUncertain === false && spn.phase === 'retrying' && spn.resumeUncertain === false && spm.status === 'blocked' && spm.errorCode === 'resume-uncertain' && spm.resumeUncertain === true, JSON.stringify({ spc: { s: spc.status, p: spc.phase, rp: spc.resumePhase, ru: spc.resumeUncertain }, spn: { s: spn.status, p: spn.phase, ru: spn.resumeUncertain }, spm: { s: spm.status, e: spm.errorCode, ru: spm.resumeUncertain } }));

    // C. 过期租约接管 takeoverExpiredLeases：cid 有/无 × sending 无标记 → retrying；有标记 → 保守 resume-uncertain
    const nowMs = Date.now();
    const deadLease = { ownerPid: 999999, expiresAt: new Date(nowMs - 120000).toISOString(), heartbeatAt: new Date(nowMs - 180000).toISOString() };
    await createTask({ ...base, taskId: 'tl-cid', agentId: 'ag-p1a6', status: 'running', phase: 'sending', conversationId: 'cid-tl-1', cid: 'cid-tl-1', lease: deadLease, heartbeatAt: new Date(nowMs - 180000).toISOString(), updatedAt: new Date(nowMs - 180000).toISOString() });
    await createTask({ ...base, taskId: 'tl-nocid', agentId: 'ag-p1a7', status: 'running', phase: 'sending', lease: { ...deadLease }, heartbeatAt: new Date(nowMs - 180000).toISOString(), updatedAt: new Date(nowMs - 180000).toISOString() });
    await createTask({ ...base, taskId: 'tl-mark', agentId: 'ag-p1a8', status: 'running', phase: 'sending', conversationId: 'cid-tl-3', cid: 'cid-tl-3', sendSubmitAt: '2026-12-19T00:01:00.000Z', lease: { ...deadLease }, heartbeatAt: new Date(nowMs - 180000).toISOString(), updatedAt: new Date(nowMs - 180000).toISOString() });
    await takeoverExpiredLeases({ now: nowMs });
    const tlc = getTask('tl-cid'); const tln = getTask('tl-nocid'); const tlm = getTask('tl-mark');
    ok('r2-p1a-lease-takeover-sending-window-retrying', tlc.status === 'running' && tlc.phase === 'retrying' && tlc.resumePhase === 'sending' && tlc.resumeUncertain === false && tln.status === 'running' && tln.phase === 'retrying' && tln.resumeUncertain === false && tlm.status === 'blocked' && tlm.errorCode === 'resume-uncertain' && tlm.resumeUncertain === true, JSON.stringify({ tlc: { s: tlc.status, p: tlc.phase, rp: tlc.resumePhase, ru: tlc.resumeUncertain }, tln: { s: tln.status, p: tln.phase, ru: tln.resumeUncertain }, tlm: { s: tlm.status, e: tlm.errorCode, ru: tlm.resumeUncertain } }));
    // R5 P2-1：taskCacheRevision 仅在真实写盘/失效时递增，纯读命中不递增（保证稳定任务下 Rust plan cacheKey 持续命中）。
    const revBefore = taskCacheRevision();
    readTasks(); readTasks(); const revAfterReads = taskCacheRevision();
    await updateTask('tl-mark', { title: 'rev-bump-test' });
    const revAfterWrite = taskCacheRevision();
    ok('r5-task-cache-revision-stable-on-read-bump-on-write', revAfterReads === revBefore && revAfterWrite > revAfterReads, JSON.stringify({ revBefore, revAfterReads, revAfterWrite }));
  }

  // 7g) 0.10.2 R5：Rust 调度计划与 JS 选择/指标对拍（含 aging/饥饿/busy/skip/缓存键复用）；调度器 CLI 维护者门禁。
  {
    const nowP = Date.parse('2026-12-20T00:00:00.000Z');
    const mkT = (id, agentId, status, phase, priority, createdAt, extra = {}) => ({ taskId: id, agentId, status, phase, priority, createdAt, ...extra });
    const old = '2026-12-19T22:00:00.000Z';
    const tasksP = {
      't-a1': mkT('t-a1', 'agentA', 'queued', 'queued', 1, old),
      't-a2': mkT('t-a2', 'agentA', 'queued', 'queued', 5, old),
      't-b': mkT('t-b', 'agentB', 'queued', 'queued', 3, '2026-12-19T23:59:30.000Z'),
      't-c': mkT('t-c', 'agentC', 'running', 'generating', 2, old),
      't-d': mkT('t-d', 'agentD', 'running', 'retrying', 0, old, { eligibleAt: '2026-12-20T00:01:00.000Z' }),
      't-e': mkT('t-e', 'agentE', 'queued', 'awaiting-duplicate-decision', 9, old),
      't-f': mkT('t-f', 'agentF', 'queued', 'queued', 0, '2026-12-19T23:00:00.000Z'),
      't-g': mkT('t-g', 'agentG', 'blocked', 'blocked_runtime', 9, old),
      't-skip': mkT('t-skip', 'agentS', 'queued', 'queued', 9, old, { queuedAt: '2026-12-19T20:00:00.000Z' }),
      't-merged': mkT('t-merged', 'agentM', 'queued', 'queued', 9, old, { mergedInto: 't-a1' }),
    };
    const cfgP = { ...readSchedulerConfig({}), priorityMax: 9, priorityAgingSec: 300, starvationGuardSec: 900, maxConcurrent: 4 };
    const popts = { now: nowP, cfg: cfgP, busyAgents: ['agentZ'], skipTaskIds: ['t-skip'] };
    const jsel = selectNextTasks(tasksP, popts);
    const jmet = computeQueueMetrics(tasksP, nowP, cfgP);
    const rp1 = planScheduleRust(tasksP, popts);
    const ck = 'r5-test-plan-' + nowP;
    const rp2 = planScheduleRust(tasksP, { ...popts, cacheKey: ck });
    const rp3 = planScheduleRust(tasksP, { ...popts, cacheKey: ck });
    const jIds = jsel.picked.map((r) => r.taskId).join(',');
    const metricsEq = (m) => !!m && ['queueDepth', 'oldestQueuedSec', 'activeTasks', 'retryingTasks', 'blockedTasks', 'retryQueued', 'agedPromoted'].every((k) => Number(m[k]) === Number(jmet[k]));
    if (schedulerCoreStatus().enabled) {
      ok('r5-rust-plan-parity-and-cache', !!rp1 && !!rp2 && !!rp3 && rp1.picked.map((r) => r.taskId).join(',') === jIds && rp2.picked.map((r) => r.taskId).join(',') === jIds && rp3.picked.map((r) => r.taskId).join(',') === jIds && rp1.picked.map((r) => r.agentId).join(',') === jsel.picked.map((r) => r.agentId).join(',') && Number(rp1.agedPromoted) === Number(jsel.agedPromoted) && Number(rp1.starvationForced) === Number(jsel.starvationForced) && metricsEq(rp1.metrics) && metricsEq(rp2.metrics) && metricsEq(rp3.metrics), JSON.stringify({ jIds, js: { aged: jsel.agedPromoted, starve: jsel.starvationForced, met: jmet }, rust: rp1 && { picked: rp1.picked.map((r) => r.taskId), aged: rp1.agedPromoted, starve: rp1.starvationForced, met: rp1.metrics }, rp3: rp3 && rp3.picked.map((r) => r.taskId) }).slice(0, 1200));
    } else {
      ok('r5-rust-plan-fallback-js-on-public', rp1 === null && rp2 === null && rp3 === null && typeof jIds === 'string', JSON.stringify({ jIds, status: schedulerCoreStatus() }));
    }
    // 调度器 CLI 维护者门禁：无 --maintainer 拒绝（exit 9 + maintainer-only）不读/改任务；带 --maintainer 只读 tasks 正常。
    const ROOT_DIR = path.resolve(HERE, '..');
    const g1 = spawnSync(process.execPath, [path.join(ROOT_DIR, 'scripts', 'scheduler.mjs'), 'cancel', 'task-not-exist'], { cwd: ROOT_DIR, encoding: 'utf8', timeout: 15000 });
    let gj1 = null;
    try { gj1 = JSON.parse(String(g1.stdout || '').trim().split(/\r?\n/).filter(Boolean).pop()); } catch { gj1 = null; }
    const g2 = spawnSync(process.execPath, [path.join(ROOT_DIR, 'scripts', 'scheduler.mjs'), '--maintainer', 'tasks', '1'], { cwd: ROOT_DIR, encoding: 'utf8', timeout: 15000 });
    ok('r5-scheduler-cli-maintainer-gate', g1.status === 9 && !!gj1 && gj1.ok === false && gj1.errorCode === 'maintainer-only' && /glm_status/.test(String(gj1.message || '')) && g2.status === 0 && /taskId/.test(String(g2.stdout || '')), JSON.stringify({ g1Status: g1.status, gj1, g2Status: g2.status, g2out: String(g2.stdout || '').slice(0, 80), g2err: String(g2.stderr || '').slice(0, 120) }).slice(0, 900));
    // R5 性能修复：task-result-cache 进程内缓存（write 后更新内存，读命中不再每次 readFileSync/parse 整文件）。
    putResult({ taskId: 'r5-cache-1', agentId: 'ag-cache', kind: 'ask', status: 'done', phase: 'completed', result: 'R5-CACHE-OK-1', updatedAt: '2026-12-20T00:00:00.000Z' }, { ttlSec: 300 });
    const c1 = getResult('r5-cache-1'); const c2 = getResult('r5-cache-1');
    putResult({ taskId: 'r5-cache-1', agentId: 'ag-cache', kind: 'ask', status: 'done', phase: 'completed', result: 'R5-CACHE-OK-2', updatedAt: '2026-12-20T00:00:01.000Z' }, { ttlSec: 300 });
    const c3 = getResult('r5-cache-1');
    ok('r5-task-result-cache-memory-hit-and-write-refresh', c1 && c2 && c1.result === 'R5-CACHE-OK-1' && c2.result === 'R5-CACHE-OK-1' && c3 && c3.result === 'R5-CACHE-OK-2', JSON.stringify({ c1: c1 && c1.result, c2: c2 && c2.result, c3: c3 && c3.result }));
  }
} finally {
  configureKickTest(null);
  configureLaunchTest(null);
  configureRecoverTest(null);
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ }
}
console.log(JSON.stringify({ pass, fail }));
process.exitCode = fail ? 1 : 0;
