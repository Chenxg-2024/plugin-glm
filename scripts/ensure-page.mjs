// 0.8.10-fixed：确保 chatglm 首页存在，并把新开的页登记进 tabs，避免 watchdog 无法回收孤儿页。
import { ensureChatPage, getWindowForTarget } from './lib/cdp.mjs';
import { registerTab, tabsHealth } from './lib/tab-registry.mjs';

try {
  const page = await ensureChatPage();
  const tabs = tabsHealth().tabs || {};
  let registered = false;
  if (page && page.id && !tabs[page.id]) {
    let windowId = 0;
    try { windowId = await getWindowForTarget(page.id); } catch { /* ignore */ }
    try {
      registerTab(page.id, {
        agentId: '',
        purpose: 'spare',
        source: 'spare',
        reclaimPolicy: 'always',
        createdBy: 'plugin',
        url: page.url || '',
        cid: '',
        windowId,
      });
      registered = true;
    } catch { /* 登记失败不影响页面可用 */ }
  }
  process.stdout.write(JSON.stringify({ ok: true, url: page.url, ws: page.webSocketDebuggerUrl, registered }) + '\n');
} catch (e) {
  process.stdout.write(JSON.stringify({ ok: false, error: e.message }) + '\n');
  process.exitCode = 1;
}
