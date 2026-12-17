// v8：无页面状态的唯一语义；读最近 idle 回收标记，避免把“无页”误报成“登录未知”。
import { readIdleReclaim } from './idle-reclaim.mjs';

export const IDLE_RECLAIM_WINDOW_MS = 10 * 60 * 1000;

export function noPageStatusFields(chromeReady, chromeError = '', reclaimedAt = 0, now = Date.now()) {
  const at = Number(reclaimedAt) || 0;
  const recent = at > 0 && now - at <= IDLE_RECLAIM_WINDOW_MS;
  const pageState = !chromeReady ? 'chrome-unavailable' : (recent ? 'idle-reclaimed' : 'no-page');
  return {
    pageReady: false,
    pageState,
    loginState: 'no-page',
    loggedIn: null,
    loginEvidence: '',
    loginHint: false,
    nextAction: 'submit-task',
    chromeReady: !!chromeReady,
    chromeError: String(chromeError || ''),
    hint: chromeReady
      ? '当前无页面（空闲回收或尚未建页）：请直接调用 glm_ask 或 glm_review，插件会自动拉起、建页、激活并交付；不要运行 ensure-page.mjs 或 start.bat。'
      : 'Chrome/CDP 当前不可用；仍请直接调用 glm_ask 或 glm_review，插件会尝试自动拉起；若失败会返回明确错误。agent 不要执行 start.bat 或 ensure-page.mjs。',
  };
}

export function readAgentReclaimAt(agentId) {
  try { return readIdleReclaim(agentId); } catch { return 0; }
}
