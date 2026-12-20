// 0.8.8 任务调度大厅 CLI：只读查看 + cancel/retry（retry 通过本机 MCP 重新提交异步任务）。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readTasks, getTask, updateTask, mutateTasks, pruneTasks, displayTaskState, taskAgeSec, heartbeatAgeSec, recentTaskResults } from './lib/task-store.mjs';
import { listResults as listCachedResults } from './lib/task-result-cache.mjs';
import { listAgentRecords, reclaimTabs } from './lib/agent-sessions.mjs';
import { tabsHealth } from './lib/tab-registry.mjs';
import { listChromeInstances, reconcileChrome } from './lib/chrome-registry.mjs';
import { listTargets, getWindowForTarget } from './lib/cdp.mjs';

// 0.10.2 R5：调度器内部 CLI 维护者门禁——委托方/其他 agent 不得直接运行调试插件；
// 未带 --maintainer 一律拒绝（只读 status/tasks/task/log 也需维护者显式参数），避免绕过 MCP 生命周期与审计。
const RAW_ARGS = process.argv.slice(2).filter((a) => a !== '--maintainer');
const MAINTAINER_MODE = process.argv.includes('--maintainer');
const HELP_TEXT = 'usage (maintainer-only, requires --maintainer): node scripts/scheduler.mjs --maintainer <status|tasks|task <id>|log [scheduler]|cancel|kill <id>|abandon <id>|retry <id>|reclaim|cache [ttlSec] [agentId]>';
if (RAW_ARGS.includes('--help')) {
  // --help 不触发任何任务/页面/日志读取（R5 P2-2），也不需要维护者门禁。
  console.log(HELP_TEXT);
  process.exit(0);
}
if (!MAINTAINER_MODE) {
  console.log(JSON.stringify({ ok: false, errorCode: 'maintainer-only', message: '调度器内部 CLI 仅维护者可用（需 --maintainer）；委托方请只使用 MCP 工具 glm_status/glm_wait/glm_cancel/glm_decide_duplicate，不得直接调试插件' }));
  process.exit(9);
}
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const cmd = String(RAW_ARGS[0] || 'status');
const arg = RAW_ARGS[1] || '';
const tasks = readTasks().tasks || {};
const agents = listAgentRecords();
const tabs = tabsHealth().tabs || {};
const windows = new Set(Object.values(tabs).map((t) => Number(t.windowId) || 0).filter(Boolean));

function line(t) {
  const now = Date.now();
  return [
    t.taskId, t.agentId, t.kind, displayTaskState(t, now), t.phase, t.title,
    t.version, t.batch, taskAgeSec(t, now) + 's', heartbeatAgeSec(t, now) + 's', t.conversationId, t.error,
  ].map((x) => String(x === undefined || x === null ? '' : x)).join('\t');
}

function taskSummary(t, now = Date.now()) {
  return {
    taskId: t.taskId,
    agentId: t.agentId,
    kind: t.kind,
    state: displayTaskState(t, now),
    phase: t.phase,
    version: t.version || '',
    batch: t.batch || '',
    ageSec: taskAgeSec(t, now),
    heartbeatAgeSec: heartbeatAgeSec(t, now),
    startedAt: t.startedAt || '',
    finishedAt: t.finishedAt || '',
    conversationId: t.conversationId || '',
    windowId: Number(t.windowId || 0),
    error: t.error || '',
  };
}

async function retry(task) {
  if (!task) throw new Error('task-not-found');
  const state = displayTaskState(task);
  if (state === 'done') throw new Error('done-task-refused');
  if (state === 'queued' || state === 'running' || state === 'hung') {
    throw new Error('retry-not-terminal：任务仍在排队/执行，禁止重发；请等待或先 cancel');
  }
  const phase = String(task.phase || '');
  const hadResult = String(task.result || task.lateResult || '');
  if (hadResult || phase === 'replied' || phase === 'late-reply') {
    const done = await updateTask(task.taskId, { status: 'done', phase: 'replied', result: hadResult }, { allowTerminalDone: true });
    return { taskId: task.taskId, status: 'done', phase: 'replied', reused: true, result: hadResult, state: done && done.status };
  }
  if (task.conversationId && /sending|sent|generating|wait|monitor|running/i.test(phase)) {
    throw new Error('retry-in-progress：原 attempt 可能仍在生成，禁止重发；先 glm_status(taskId) 或取消');
  }
  if (!task.prompt && !task.instruction) throw new Error('task-has-no-prompt');
  const attempt = Number(task.attempt || 1) + 1;
  const name = task.kind === 'self-review' ? 'glm_self_review' : (task.kind === 'review' ? 'glm_review' : 'glm_ask');
  const args = {
    agentId: task.agentId,
    title: task.title,
    async: name === 'glm_self_review' ? undefined : true,
    promptId: task.promptId + '-retry-' + attempt,
    retryTaskId: task.taskId,
    dedup: false,
    reason: 'retry',
    attempt,
    version: task.version || undefined,
    batch: task.batch || undefined,
  };
  if (name === 'glm_review') { args.files = task.files; args.instruction = task.instruction; }
  else if (name === 'glm_self_review') { args.files = task.files; args.instruction = task.instruction; }
  else args.prompt = task.prompt;
  try {
    const res = await fetch('http://127.0.0.1:9030/mcp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
      signal: AbortSignal.timeout(30000),
    });
    const json = await res.json();
    if (!res.ok || json.error) throw new Error('MCP 提交失败：' + JSON.stringify(json.error || res.status));
    const text = json?.result?.content?.[0]?.text || JSON.stringify(json);
    const parsed = (() => { try { return JSON.parse(text); } catch { return { text }; } })();
    if (parsed.taskId && parsed.taskId !== task.taskId) return parsed;
    return { ...parsed, taskId: task.taskId, attempt, reusedTaskId: true };
  } catch (e) {
    const after = getTask(task.taskId) || {};
    if (String(after.promptId || '').endsWith('-retry-' + attempt) || (after.status === 'running' && after.attempt === attempt)) {
      return { taskId: task.taskId, status: after.status, phase: after.phase, attempt, acceptedUnknown: true, error: String(e && e.message || e) };
    }
    throw e;
  }
}

if (cmd === 'status') {
  const now = Date.now();
  const counts = {};
  for (const t of Object.values(tasks)) {
    const s = displayTaskState(t, now);
    counts[s] = (counts[s] || 0) + 1;
  }
  const versions = [...new Set(Object.values(tasks).map((t) => String(t.version || '')).filter(Boolean))];
  const batches = [...new Set(Object.values(tasks).map((t) => String(t.batch || '')).filter(Boolean))];
  const missingContext = Object.values(tasks).filter((t) => !t.version).length;
  const queued = Object.values(tasks).filter((t) => displayTaskState(t, now) === 'queued');
  const running = Object.values(tasks).filter((t) => displayTaskState(t, now) === 'running');
  const hung = Object.values(tasks).filter((t) => displayTaskState(t, now) === 'hung');
  if (versions.length > 1 || missingContext > 0) {
    console.error('[WARN] 任务上下文不一致：versions=' + (versions.join(',') || 'none') +
      ' missingVersion=' + missingContext + '；不同版本禁止复用同一会话，请按项目+版本+batch 分组');
  }
  if (hung.length) console.error('[WARN] hung：' + hung.map((t) => t.taskId + '(' + heartbeatAgeSec(t, now) + 's)').join(', '));
  let chromeReg = { instances: {} };
  try { reconcileChrome(); chromeReg = listChromeInstances(); } catch { /* ignore */ }
  const chromeInstances = Object.values(chromeReg.instances || {});
  const chromeRunning = chromeInstances.filter((x) => x.status === 'running');
  let live = { reachable: false, pages: 0, windows: 0, chatPages: 0, error: '' };
  try {
    const pages = (await listTargets()).filter((x) => x.type === 'page');
    const winSet = new Set();
    for (const p of pages) { try { const w = await getWindowForTarget(p.id); if (w) winSet.add(w); } catch { /* ignore */ } }
    live = { reachable: true, pages: pages.length, windows: winSet.size, chatPages: pages.filter((p) => /chatglm\.cn/i.test(p.url || '')).length, error: '' };
  } catch (e) { live.error = String(e && e.message || e); }
  const recent = Object.values(tasks)
    .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
    .slice(0, 8)
    .map((t) => ({ taskId: t.taskId, state: displayTaskState(t, now), reason: t.reason || '', agentId: t.agentId, kind: t.kind, title: t.title, ageSec: taskAgeSec(t, now), version: t.version, batch: t.batch }));
  let health = null;
  try {
    const res = await fetch('http://127.0.0.1:9030/health');
    health = await res.json();
  } catch { health = null; }
  if (!health) console.error('[WARN] scheduler 不可达：http://127.0.0.1:9030/health 无响应');
  const byReason = {};
  for (const t of Object.values(tasks)) {
    const s = displayTaskState(t, now);
    if (s !== 'queued') continue;
    const r = t.reason || 'unknown';
    byReason[r] = (byReason[r] || 0) + 1;
  }
  const cfg = (() => { try { return JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8').trimStart()); } catch { return {}; } })();
  const maxPerWindow = Math.max(1, Number(cfg.maxChatTabsPerWindow) || 6);
  const perWindow = {};
  for (const t of Object.values(tabs)) {
    const w = Number(t && t.windowId) || 0;
    if (!w) continue;
    perWindow[w] = (perWindow[w] || 0) + 1;
  }
  const pluginWindows = new Set(Object.values(tabs).map((t) => Number(t && t.windowId) || 0).filter(Boolean));
  const managedChatTabs = Object.keys(tabs).length;
  const unmanagedChatPages = Math.max(0, live.chatPages - managedChatTabs);
  if (unmanagedChatPages > 0) console.error('[WARN] unmanagedChatPages=' + unmanagedChatPages + '：有插件聊天页未登记，窗口统计会偏大');
  const peaksFile = path.join(ROOT, 'output', 'window-peaks.json');
  let peaks = { maxPluginWindowsSeen: 0, maxPagesSeen: 0 };
  try { peaks = { ...peaks, ...JSON.parse(fs.readFileSync(peaksFile, 'utf8').trimStart()) }; } catch { /* ignore */ }
  peaks.maxPluginWindowsSeen = Math.max(Number(peaks.maxPluginWindowsSeen) || 0, pluginWindows.size);
  peaks.maxPagesSeen = Math.max(Number(peaks.maxPagesSeen) || 0, managedChatTabs);
  try { fs.writeFileSync(peaksFile, JSON.stringify(peaks, null, 2) + '\n', 'utf8'); } catch { /* ignore */ }
  console.log(JSON.stringify({
    tasks: Object.keys(tasks).length,
    counts,
    queued: queued.length,
    running: running.length,
    hung: hung.length,
    oldestQueuedSec: queued.length ? Math.max(...queued.map((t) => taskAgeSec(t, now))) : 0,
    oldestRunningSec: running.length ? Math.max(...running.map((t) => taskAgeSec(t, now))) : 0,
    versions,
    batches,
    missingVersion: missingContext,
    windows: windows.size,
    agents: Object.keys(agents).length,
    tabs: Object.keys(tabs).length,
    scheduler: {
      reachable: !!health,
      pid: health ? health.pid : 0,
      uptimeSec: health ? health.uptimeSec : 0,
      lastTickAt: (health && health.lastTickAt) || '',
      tickAgeSec: health && health.tickAgeSec !== undefined ? health.tickAgeSec : (health ? 0 : null),
      slots: health && health.gate ? health.gate : { active: 0, waiting: queued.length, max: 4 },
    },
    queueReasons: byReason,
    pluginWindows: [...pluginWindows],
    userWindows: Math.max(0, live.windows - pluginWindows.size),
    unmanagedChatPages,
    maxPluginWindowsSeen: peaks.maxPluginWindowsSeen,
    maxPagesSeen: peaks.maxPagesSeen,
    perWindow: Object.fromEntries(Object.entries(perWindow).map(([w, n]) => [w, n + '/' + maxPerWindow])),
    chrome: {
      running: chromeRunning.length,
      pid: chromeRunning[0] ? chromeRunning[0].pid : 0,
      generation: chromeRunning[0] ? chromeRunning[0].generation : 0,
      profileDir: chromeRunning[0] ? chromeRunning[0].profileDir : '',
      port: chromeRunning[0] ? chromeRunning[0].port : 0,
      history: chromeInstances.length,
      reachable: live.reachable,
      pages: live.pages,
      cdpWindows: live.windows,
      error: live.error,
    },
    recent,
  }, null, 2));
} else if (cmd === 'tasks') {
  const list = Object.values(tasks).sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt))).slice(0, Number(arg) || 20);
  console.log(['taskId', 'agentId', 'kind', 'state', 'phase', 'title', 'version', 'batch', 'age', 'heartbeat', 'conversationId', 'error'].join('\t'));
  for (const t of list) console.log(line(t));
} else if (cmd === 'task') {
  const t = getTask(arg);
  console.log(JSON.stringify(t ? taskSummary(t) : null, null, 2));
} else if (cmd === 'log') {
  const file = path.join(ROOT, 'output', arg === 'scheduler' ? 'scheduler.log' : 'agent-audit.log');
  try {
    const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean);
    console.log(lines.slice(-40).join('\n'));
  } catch { console.log('no-log'); }
} else if (cmd === 'cancel' || cmd === 'kill') {
  const t = getTask(arg);
  if (!t) throw new Error('task-not-found');
  const state = displayTaskState(t);
  if (state === 'done') throw new Error('done-task-cannot-cancel');
  if (['failed', 'timeout', 'canceled', 'abandoned'].includes(state)) {
    console.log(JSON.stringify({ taskId: arg, state, alreadyTerminal: true }));
  } else {
    const reason = cmd === 'kill' ? 'killed-by-cli' : 'canceled-by-cli';
    await updateTask(arg, { status: 'canceled', phase: 'canceled', error: reason });
    try { await reclaimTabs({ all: false, reason: 'task-' + cmd }); } catch { /* ignore */ }
    console.log('canceled ' + arg + ' (' + reason + ')');
  }
} else if (cmd === 'abandon') {
  const t = getTask(arg);
  if (!t) throw new Error('task-not-found');
  const state = displayTaskState(t);
  if (state === 'done') throw new Error('done-task-cannot-abandon');
  if (state === 'abandoned') {
    console.log(JSON.stringify({ taskId: arg, state, alreadyAbandoned: true }));
  } else {
    await updateTask(arg, { status: 'abandoned', phase: 'abandoned', error: 'abandoned-by-cli' });
    try { await reclaimTabs({ all: false, reason: 'task-abandon' }); } catch { /* ignore */ }
    console.log('abandoned ' + arg);
  }
} else if (cmd === 'retry') {
  const t = getTask(arg);
  console.log(JSON.stringify(await retry(t), null, 2));
} else if (cmd === 'cache') {
  const ttl = Number(RAW_ARGS[1]) || 900;
  const agentId = String(RAW_ARGS[2] || '');
  const list = listCachedResults({ agentId, ttlSec: ttl, limit: 100 });
  console.log(JSON.stringify({ ttlSec: ttl, agentId, count: list.length, results: list }, null, 2));
} else if (cmd === 'reclaim') {
  const before = Object.keys(readTasks().tasks || {}).length;
  await pruneTasks(7);
  const after = Object.keys(readTasks().tasks || {}).length;
  const r = await reclaimTabs({ all: true, reason: 'scheduler-cli' });
  console.log(JSON.stringify({ pruned: Math.max(0, before - after), reclaim: r }, null, 2));
} else {
  console.log(HELP_TEXT);
  process.exitCode = 1;
}
