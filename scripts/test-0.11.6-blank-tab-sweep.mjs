// 0.11.6 F7/T-10：A27 空白页清扫测试（fake deps，不碰真实 Chrome）
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as bs from './lib/blank-tab-sweep.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let pass = 0, fail = 0;
const ok = (n, c, x = '') => { if (c) { pass++; console.log('PASS ' + n); } else { fail++; console.log('FAIL ' + n + ' :: ' + String(x).slice(0, 600)); } };
const T0 = Date.parse('2026-12-26T00:00:00Z');
function mk(targets, tabs, probes = {}) {
  const closed = [], unreg = [], audits = [];
  const deps = {
    listTargets: async () => targets,
    readTabs: async () => tabs,
    unregisterTab: async (id) => { unreg.push(id); delete tabs[id]; },
    closeTarget: async (id) => { closed.push(id); },
    probeMessages: async (ws) => (probes[ws] || { ok: true, messages: 0, login: false }),
    audit: (ev) => { audits.push(ev); },
  };
  return { deps, closed, unreg, audits };
}
const C1 = 'https://chatglm.cn/chat/general/6b2e8fbc87559855f62da77b';
const C2 = 'https://chatglm.cn/chat/general/6b2e8fbc87559855f62da77c';
{
  const m = mk([{ id: 'n1', type: 'page', url: 'chrome://newtab/' }], { n1: { createdAt: new Date(T0 - 60000).toISOString() } });
  const r = await bs.sweepBlankTabs({ now: T0, graceSec: 15, keepAtLeastOneTab: true, deps: m.deps });
  ok('a27-keep-at-least-one', m.closed.length === 0 && r.details.some((d) => d.action === 'keep-at-least-one'), JSON.stringify(r));
}
{
  const m = mk([{ id: 'n1', type: 'page', url: 'chrome://newtab/' }, { id: 'p1', type: 'page', url: C1, webSocketDebuggerUrl: 'ws://p1' }], { n1: { createdAt: new Date(T0 - 60000).toISOString() }, p1: { cid: '6b2e8fbc87559855f62da77b', agentId: 'a1', occupied: true } });
  const r = await bs.sweepBlankTabs({ now: T0, graceSec: 15, deps: m.deps });
  ok('a27-newtab-closed-task-kept', m.closed.length === 1 && m.closed[0] === 'n1' && m.audits.some((a) => a.action === 'blank-tab-closed' && a.klass === 'builtin-blank' && a.targetId === 'n1' && a.trigger && a.tick), JSON.stringify({ c: m.closed, a: m.audits }));
}
const mkOne = (tabMeta, probe, reason = 'watchdog', keep = false) => {
  const T = [{ id: 'c1', type: 'page', url: 'https://chatglm.cn/', webSocketDebuggerUrl: 'ws://c1' }];
  const tabs = tabMeta ? { c1: tabMeta } : {};
  const m = mk(T, tabs, { 'ws://c1': probe });
  return bs.sweepBlankTabs({ now: T0, graceSec: 15, reason, keepAtLeastOneTab: keep, deps: m.deps }).then((r) => ({ r, closed: m.closed, audits: m.audits }));
};
{
  const old = { createdAt: new Date(T0 - 20000).toISOString(), agentId: 'a1' };
  let x = await mkOne(old, { ok: true, messages: 0, login: false });
  ok('a27-blank-over-grace-closed', x.closed[0] === 'c1' && x.audits.some((a) => a.klass === 'chatglm-blank' && a.reason === 'blank-grace-elapsed'), JSON.stringify(x.r));
  x = await mkOne({ createdAt: new Date(T0 - 5000).toISOString(), agentId: 'a1' }, { ok: true, messages: 0, login: false });
  ok('a27-within-grace-kept', x.closed.length === 0 && x.r.details.some((d) => d.action === 'keep-within-grace'));
  x = await mkOne(old, { ok: true, messages: 3, login: false });
  ok('a27-unowned-with-messages-kept', x.closed.length === 0, JSON.stringify(x.r.details));
  x = await mkOne(old, { ok: true, messages: 0, login: true });
  ok('a27-login-kept', x.closed.length === 0, JSON.stringify(x.r.details));
  x = await mkOne(old, { ok: false });
  ok('a27-probe-failed-protected', x.closed.length === 0, JSON.stringify(x.r.details));
  x = await mkOne(null, { ok: true, messages: 0, login: false });
  ok('a27-orphan-blank-closed', x.closed[0] === 'c1' && x.audits.some((a) => a.klass === 'orphan-blank'), JSON.stringify(x.r.details));
  x = await mkOne({ occupied: true, createdAt: new Date(T0 - 90000).toISOString() }, { ok: true, messages: 0, login: false });
  ok('a27-occupied-kept', x.closed.length === 0, JSON.stringify(x.r.details));
  x = await mkOne({ createdAt: new Date(T0 - 1000).toISOString(), agentId: 'a1' }, { ok: true, messages: 0, login: false }, 'event');
  ok('a27-event-immediate-closed', x.closed[0] === 'c1' && x.audits.some((a) => a.reason === 'event-immediate' && a.trigger === 'event'), JSON.stringify({ c: x.closed, a: x.audits }));
}
{
  const T = [{ id: 'p1', type: 'page', url: C1, webSocketDebuggerUrl: 'ws://p1' }];
  const tabs = { p1: { cid: '6b2e8fbc87559855f62da77b', occupied: true }, ghost1: { cid: 'x' } };
  const m = mk(T, tabs);
  const r = await bs.sweepBlankTabs({ now: T0, graceSec: 15, deps: m.deps });
  ok('a27-ghost-unregistered', r.unregistered === 1 && m.unreg.includes('ghost1') && m.audits.some((a) => a.action === 'tab-ghost-cleaned' && a.targetId === 'ghost1'), JSON.stringify({ u: m.unreg, a: m.audits }));
}
{
  const T = [{ id: 'n1', type: 'page', url: 'chrome://newtab/' }, { id: 'c1', type: 'page', url: 'https://chatglm.cn/', webSocketDebuggerUrl: 'ws://c1' }];
  const m = mk(T, { n1: { createdAt: new Date(T0 - 60000).toISOString() } }, { 'ws://c1': { ok: true, messages: 0, login: false } });
  const r = await bs.sweepBlankTabs({ now: T0, graceSec: 15, keepAtLeastOneTab: true, deps: m.deps });
  ok('a27-two-closable-keeps-one-builtin', r.closed === 1 && m.closed.length === 1 && m.closed[0] === 'c1' && r.details.some((d) => d.action === 'keep-at-least-one' && d.klass === 'builtin-blank'), JSON.stringify({ r, c: m.closed }));
}
{
  const m = mk([], { g1: { cid: 'x' } });
  const r = await bs.sweepBlankTabs({ now: T0, graceSec: 15, deps: m.deps });
  ok('a27-empty-targets-no-ghost-purge', r.unregistered === 0 && m.unreg.length === 0 && r.details.some((d) => d.action === 'sweep-skipped-empty-targets'), JSON.stringify(r));
}
{
  const T = [{ id: 'n1', type: 'page', url: 'chrome://newtab/' }, { id: 'p1', type: 'page', url: C1, webSocketDebuggerUrl: 'ws://p1' }];
  const m = mk(T, { p1: { cid: '6b2e8fbc87559855f62da77b', occupied: true } });
  const r = await bs.sweepBlankTabs({ now: T0, graceSec: 15, dryRun: true, deps: m.deps });
  ok('a27-dryrun-no-close', r.closed === 1 && m.closed.length === 0, JSON.stringify(r));
}
{
  // 同 cid 多页去重：保留占用页，关闭重复
  const T = [{ id: 'd1', type: 'page', url: C1, webSocketDebuggerUrl: 'ws://d1' }, { id: 'd2', type: 'page', url: C1, webSocketDebuggerUrl: 'ws://d2' }];
  const m = mk(T, { d1: { cid: '6b2e8fbc87559855f62da77b' }, d2: { cid: '6b2e8fbc87559855f62da77b', occupied: true } });
  const r = await bs.sweepBlankTabs({ now: T0, graceSec: 15, keepAtLeastOneTab: false, deps: m.deps });
  ok('a27-same-cid-dup-dedup', m.closed.length === 1 && m.closed[0] === 'd1' && m.audits.some((a) => a.klass === 'chatglm-dup-cid' && a.reason === 'same-cid-dup'), JSON.stringify({ c: m.closed, a: m.audits }));
}
{
  // 事件路径 0s：源码无 setTimeout/setInterval/queueMicrotask；单次调用内同步完成关闭（无定时器 API）
  const src = fs.readFileSync(path.join(ROOT, 'scripts', 'lib', 'blank-tab-sweep.mjs'), 'utf8');
  const noTimers = !/setTimeout|setInterval|queueMicrotask/.test(src);
  const cl = fs.readFileSync(path.join(ROOT, 'scripts', 'lib', 'chrome-lifecycle.mjs'), 'utf8');
  const wd = fs.readFileSync(path.join(ROOT, 'scripts', 'lib', 'idle-watchdog.mjs'), 'utf8');
  const stt = fs.readFileSync(path.join(ROOT, 'scripts', 'lib', 'server-tools.mjs'), 'utf8');
  ok('a27-event-zero-timer-and-hooks', noTimers && /sweepBlankTabs\(\{ graceSec: 0, reason: 'chrome-start', keepAtLeastOneTab: true \}\)/.test(cl) && /sweepBlankTabs\(\{ graceSec: Number\(c\.blankGraceSec\) \|\| 15, reason: 'watchdog'/.test(wd) && /reason: 'patrol'/.test(stt), JSON.stringify({ noTimers }));
}
{
  // 事件路径释放：releaseAgentId 使该 agent 的占用空白页在 event 清扫中被同步关闭
  const T = [{ id: 'c9', type: 'page', url: 'https://chatglm.cn/', webSocketDebuggerUrl: 'ws://c9' }, { id: 'c8', type: 'page', url: C1, webSocketDebuggerUrl: 'ws://c8' }];
  const TAB9 = { c9: { occupied: true, agentId: 'ag-ev', createdAt: new Date(T0 - 60000).toISOString() }, c8: { cid: '6b2e8fbc87559855f62da77b', occupied: true, agentId: 'ag-ev' } };
  const m = mk(T, { ...TAB9 }, { 'ws://c9': { ok: true, messages: 0, login: false } });
  const r = await bs.sweepBlankTabs({ now: T0, graceSec: 0, reason: 'event', releaseAgentId: 'ag-ev', deps: m.deps });
  const rOther = await bs.sweepBlankTabs({ now: T0, graceSec: 0, reason: 'event', releaseAgentId: 'ag-other', keepAtLeastOneTab: false, deps: mk(T, { ...TAB9 }, { 'ws://c9': { ok: true, messages: 0, login: false } }).deps });
  const stt2 = fs.readFileSync(path.join(ROOT, 'scripts', 'lib', 'server-tools.mjs'), 'utf8');
  ok('a27-event-release-agent-and-wired', m.closed[0] === 'c9' && r.closed === 1 && rOther.closed === 0 && /releasePagesAfterTaskEvent/.test(stt2) && /await releasePagesAfterTaskEvent\(/.test(stt2) && /suspendTaskEv\(/.test(stt2) && /releaseAgentId = ''/.test(fs.readFileSync(path.join(ROOT, 'scripts', 'lib', 'blank-tab-sweep.mjs'), 'utf8')) && /reason, releaseAgentId \}/.test(fs.readFileSync(path.join(ROOT, 'scripts', 'lib', 'blank-tab-sweep.mjs'), 'utf8')), JSON.stringify({ closed: m.closed, rOther: rOther.closed }));
}
{
  // 0.11.6 补正：defaultDeps 导出与接线（对象与 cdp 模块函数对应；不实际调用 CDP）
  const d = await bs.defaultDeps();
  const cdp = await import('./lib/cdp.mjs');
  const okDeps = d && typeof d.listTargets === 'function' && typeof d.readTabs === 'function' && typeof d.unregisterTab === 'function' && typeof d.closeTarget === 'function' && typeof d.probeMessages === 'function' && typeof d.audit === 'function' && typeof cdp.listTargets === 'function';
  ok('a27-default-deps-wired', okDeps, JSON.stringify({ keys: d && Object.keys(d) }));
}
{
  // 0.11.6 补正：closeTarget 失败不计 closed（仅成功后自增），且不注销/不审计
  const T = [{ id: 'c1', type: 'page', url: 'https://chatglm.cn/', webSocketDebuggerUrl: 'ws://c1' }];
  const tabs = { c1: { createdAt: new Date(T0 - 60000).toISOString(), agentId: 'a1' } };
  const unreg = []; const audits = [];
  const deps = {
    listTargets: async () => T, readTabs: async () => tabs,
    unregisterTab: async (id) => { unreg.push(id); }, closeTarget: async () => { throw new Error('close-fail'); },
    probeMessages: async () => ({ ok: true, messages: 0, login: false }), audit: (ev) => audits.push(ev),
  };
  const r = await bs.sweepBlankTabs({ now: T0, graceSec: 15, keepAtLeastOneTab: false, deps });
  ok('a27-close-fail-stats-not-incremented', r.closed === 0 && r.errors === 1 && unreg.length === 0 && audits.length === 0, JSON.stringify({ r, unreg, audits }));
}
console.log(JSON.stringify({ pass, fail }));
process.exit(fail ? 1 : 0);
