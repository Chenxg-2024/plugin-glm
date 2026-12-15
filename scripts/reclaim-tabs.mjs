// 0.8.6 标签页回收 CLI：只处理 tabs.json 登记的插件页，绝不关用户页。
import { reclaimTabs } from './lib/agent-sessions.mjs';

const hardStop = setTimeout(() => { console.error('reclaim-tabs timeout 60s'); process.exit(1); }, 60000);
hardStop.unref();

const args = process.argv.slice(2);
const dryRun = args.includes('--dry-run');
const all = args.includes('--all');
const yes = args.includes('--yes');
const listUnmanaged = args.includes('--list-unmanaged');

// 只列不关：Chrome 中 chatglm 页但不在 tabs.json 的遗留页。
if (listUnmanaged) {
  const { listTargets } = await import('./lib/cdp.mjs');
  const { tabsHealth } = await import('./lib/tab-registry.mjs');
  const tabs = tabsHealth().tabs || {};
  const targets = await listTargets();
  const unmanaged = targets
    .filter((t) => t.type === 'page' && /chatglm\.cn/i.test(t.url || '') && !tabs[t.id])
    .map((t) => ({ id: t.id, url: t.url }));
  console.log(JSON.stringify({ unmanaged }, null, 2));
  clearTimeout(hardStop);
  process.exit(0);
}

if (all && !yes && !dryRun) {
  console.error('--all 会关闭全部已登记插件页；请加 --yes 确认，或先用 --dry-run 查看。');
  process.exit(1);
}

const result = await reclaimTabs({ dryRun, all, reason: 'cli' });
console.log(JSON.stringify(result, null, 2));
if (!result.ok) process.exitCode = 1;
clearTimeout(hardStop);