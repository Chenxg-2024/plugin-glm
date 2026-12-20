// 0.10.1 页面预算口径 / 容量预约 / page-wait 白名单 / 预算等待超时（离线）。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { configureTaskStorage, createTask, validateStatePhase } from './lib/task-store.mjs';
import { configureDiagnosticsStorage } from './lib/task-diagnostics.mjs';
import {
  computePageBudget, reservePageSlot, releasePageSlot, acquirePageSlot, pageSlotsHealth, configurePageSlotsTest, pageBudgetSnapshot,
} from './lib/agent-sessions.mjs';
import { configureTaskStorage as noop } from './lib/task-store.mjs';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-0101-budget-'));
let pass = 0, fail = 0;
const ok = (name, cond, extra = '') => { if (cond) { pass++; console.log('PASS ' + name); } else { fail++; console.log('FAIL ' + name + (extra ? ' :: ' + String(extra).slice(0, 700) : '')); } };
configureTaskStorage({ file: path.join(TMP, 'tasks.json'), logFile: path.join(TMP, 'scheduler.log') });
configureDiagnosticsStorage({ dir: path.join(TMP, 'diagnostics'), lockFile: path.join(TMP, 'diagnostics.lock'), logFile: path.join(TMP, 'scheduler.log') });

try {
  // demand 口径：budget = min(maxChatTabsPerWindow, max(2, demand × per))
  ok('budget-demand-1', computePageBudget(1, { pageBudgetPerDemand: 2, maxChatTabsPerWindow: 6 }) === 2);
  ok('budget-demand-2', computePageBudget(2, { pageBudgetPerDemand: 2, maxChatTabsPerWindow: 6 }) === 4);
  ok('budget-demand-3', computePageBudget(3, { pageBudgetPerDemand: 2, maxChatTabsPerWindow: 6 }) === 6);
  ok('budget-cap-window', computePageBudget(4, { pageBudgetPerDemand: 2, maxChatTabsPerWindow: 6 }) === 6);
  ok('budget-min-2', computePageBudget(1, { pageBudgetPerDemand: 1, maxChatTabsPerWindow: 6 }) === 2);
  ok('budget-zero-demand', computePageBudget(0) === 0);
  ok('phase-page-wait-allowed', validateStatePhase('running', 'page-wait') === true && validateStatePhase('queued', 'page-wait') === true);

  // 预约：并发申请不超过 budget（demand=1 → budget=2）
  configurePageSlotsTest(true);
  await createTask({ taskId: 'pb-q1', agentId: 'p1', kind: 'ask', prompt: 'x', status: 'queued', phase: 'received' });
  const s0 = pageBudgetSnapshot('p1');
  ok('snapshot-budget-2', s0.budget === 2 && s0.demand === 1 && s0.managed === 0 && s0.reserved === 0, JSON.stringify(s0));
  const r1 = reservePageSlot('p1', { purpose: 'task' });
  const r2 = reservePageSlot('p1', { purpose: 'task' });
  const r3 = reservePageSlot('p1', { purpose: 'task' });
  ok('reserve-up-to-budget', r1.ok === true && r2.ok === true && r3.ok === false && r3.reason === 'page-budget-full' && pageSlotsHealth().count === 2, JSON.stringify({ r1: r1.ok, r2: r2.ok, r3 }));
  releasePageSlot(r1.reservationId);
  const r4 = reservePageSlot('p1', { purpose: 'task' });
  ok('release-then-reserve', r4.ok === true && pageSlotsHealth().count === 2);
  // 租约过期释放
  configurePageSlotsTest(true);
  const e1 = reservePageSlot('p1', { ttlMs: 1000, now: 1000 });
  const e2 = reservePageSlot('p1', { ttlMs: 1000, now: 1000 });
  const e3 = reservePageSlot('p1', { ttlMs: 1000, now: 5000 });
  ok('reservation-lease-expiry', e1.ok && e2.ok && e3.ok && pageSlotsHealth(5000).count === 1, JSON.stringify({ e1: e1.ok, e2: e2.ok, e3: e3.ok, health: pageSlotsHealth(5000) }));

  // 等待超时 → page-budget-timeout（调用方转 blocked_runtime/page-budget）
  configurePageSlotsTest(true);
  reservePageSlot('p1'); reservePageSlot('p1');
  const t0 = Date.now();
  const acq = await acquirePageSlot('p1', { timeoutMs: 100, sleep: (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 60))) });
  const dt = Date.now() - t0;
  ok('acquire-timeout-page-budget', acq.ok === false && acq.reason === 'page-budget-timeout' && dt >= 90 && dt < 2000, JSON.stringify({ acq, dt }));
  configurePageSlotsTest(true);
  const acqOk = await acquirePageSlot('p1', { timeoutMs: 500 });
  ok('acquire-slot-ok', acqOk.ok === true && !!acqOk.reservationId && pageSlotsHealth().count === 1);
} finally {
  configurePageSlotsTest(true);
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ }
}
console.log(JSON.stringify({ pass, fail }));
process.exitCode = fail ? 1 : 0;
