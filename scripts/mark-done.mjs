// 0.8.6 手动标记 Done：改名 + 记录 done；默认随后尝试回收该页。
import { ensureAgentPage, listAgentRecords, syncAgentSession, reclaimTabs } from './lib/agent-sessions.mjs';
import { renameSession, verifyRenameAfterRefresh, buildDoneTitle, parseSessionTitle } from './lib/glm-page.mjs';

const hardStop = setTimeout(() => { console.error('mark-done timeout 90s'); process.exit(1); }, 90000);
hardStop.unref();

const args = process.argv.slice(2);
const agentId = String(args.find((a) => !a.startsWith('--')) || '').trim();
if (!agentId) {
  console.error('usage: node scripts/mark-done.mjs <agentId> [--no-close]');
  process.exit(1);
}

const rec = listAgentRecords()[agentId];
if (!rec || !rec.conversationId) {
  console.error('agent 不存在或未绑定会话：' + agentId);
  process.exit(1);
}

const page = await ensureAgentPage(agentId, { create: false, readOnly: true });
let renamed = false;
if (!page) {
  console.error('agent 当前没有可用标签页；只标记记录，不改名。');
} else {
  const parsedTitle = parseSessionTitle(rec.title || '');
  const shared = Object.entries(listAgentRecords()).find(([id, r]) =>
    id !== agentId && r && r.conversationId === rec.conversationId && !r.done);
  const doneTitle = buildDoneTitle(rec.code, parsedTitle.body || rec.title || agentId);
  if (!shared) {
    try {
      const r = await renameSession(page.webSocketDebuggerUrl, doneTitle, rec.conversationId);
      console.log('rename=' + JSON.stringify(r));
      if (r && !r.ok && r.pending === 'refresh-verify') {
        const v = await verifyRenameAfterRefresh(page.webSocketDebuggerUrl, r.cid || rec.conversationId, doneTitle, { beforeTitle: r.beforeTitle || '' });
        console.log('rename-verify=' + JSON.stringify(v));
        renamed = !!(v && v.ok);
      } else {
        renamed = !!(r && r.ok);
      }
    } catch (e) {
      console.log('rename-error=' + String((e && e.message) || e));
    }
  } else {
    console.log('shared cid; skip rename');
  }
}

syncAgentSession(agentId, {
  done: true,
  doneAt: new Date().toISOString(),
  doneTargetId: page ? page.id : '',
  titleChanged: renamed,
}, { expectedCid: rec.conversationId });
console.log('marked done: ' + agentId + ' cid=' + rec.conversationId);

if (!args.includes('--no-close')) {
  const result = await reclaimTabs({ reason: 'manual' });
  console.log('reclaim=' + JSON.stringify(result));
}
clearTimeout(hardStop);