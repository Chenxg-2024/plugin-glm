// Author: Ansel · Chen
// 0.12.0 Provider 适配器（机制层）：GLM 参数化包装 + Qwen 真实页面适配委托（qwen-page.mjs）。
// 规则：Provider 只执行“切模型/模式、发送、采集、回传 AttemptResult”，不自行决定降级/切 Provider。
import { getProviderManifest, validateManifestSelection, clampThinkingForModel } from './provider-manifest.mjs';
import { qwenLoginStatus, qwenApplySelection, qwenApplyDefaults, qwenNewChat } from './qwen-page.mjs';

const GLM_TIER_BY_MODEL = { 'GLM-5.4': 0, 'GLM-5.3': 1, 'GLM-5.3-flash': 2 };

function normalizeSendResult(res, attempt, providerId) {
  const r = res && typeof res === 'object' ? res : {};
  return {
    outcome: r.outcome || 'success',
    providerId: r.providerId || providerId,
    model: r.model || attempt.model || '',
    attemptId: r.attemptId || attempt.attemptId || '',
    epoch: r.epoch === undefined ? attempt.epoch : r.epoch,
    result: r.result,
    errorCode: r.errorCode || '',
    evidence: r.evidence,
    pageRef: r.pageRef,
  };
}

export function createGlmAdapter(deps = {}) {
  const manifest = getProviderManifest('glm');
  const wsUrl = deps.wsUrl || '';
  return {
    manifest,
    async detectLogin() {
      const st = await (deps.pageStatus ? deps.pageStatus() : Promise.resolve({ loginState: 'unknown', pageReady: false }));
      const loginState = st && ['in', 'out', 'unknown'].includes(st.loginState) ? st.loginState : 'unknown';
      return { ok: loginState === 'in', loginState, pageReady: !!(st && st.pageReady), pageUrl: (st && st.url) || manifest.pageUrl, providerId: 'glm' };
    },
    async applySelection(sel = {}) {
      const val = validateManifestSelection('glm', sel);
      if (!val.ok) return { ok: false, outcome: 'blocked', error: val.errors.join('; '), errors: val.errors };
      try {
        const tier = GLM_TIER_BY_MODEL[sel.model];
        if (tier === undefined) return { ok: false, outcome: 'blocked', error: 'model tier unsupported: ' + sel.model };
        const out = {};
        if (deps.ensureModelTier) out.model = await deps.ensureModelTier(wsUrl, tier);
        // 0.12.0 复审 P1-5：GLM 思考档位与模型档位绑定；不匹配入参按模型能力钳制并标记 thinkingClamped
        const requestedThinking = sel.thinking !== undefined ? sel.thinking : manifest.defaults.thinking;
        const thinking = clampThinkingForModel('glm', sel.model, requestedThinking);
        const thinkingClamped = thinking !== requestedThinking;
        if (thinkingClamped) out.thinkingClampedFrom = requestedThinking;
        if (sel.thinking !== undefined && deps.ensureThinking) out.thinking = await deps.ensureThinking(wsUrl, thinking);
        const workMode = sel.workMode || manifest.defaults.workMode;
        if (workMode === 'chat') {
          if (deps.ensureChatMode) out.workMode = await deps.ensureChatMode(wsUrl);
        } else if (workMode === 'task') {
          if (!deps.setWorkMode) return { ok: false, outcome: 'blocked', error: 'workMode=task not supported by adapter deps' };
          out.workMode = await deps.setWorkMode(wsUrl, 'task');
        }
        return { ok: true, tier, thinking, thinkingClamped, workMode, results: out };
      } catch (e) {
        return { ok: false, outcome: 'blocked', error: String((e && e.message) || e) };
      }
    },
    async resolveModelChain() { return manifest.models.map((m) => m.id); },
    async newChat() { if (deps.newChat) return deps.newChat(wsUrl); return { ok: false, error: 'no-newChat-dep' }; },
    async send(attempt = {}) {
      if (!deps.sendAttempt) throw new Error('provider adapter glm missing sendAttempt dependency');
      const res = await deps.sendAttempt({ ...attempt, providerId: 'glm' });
      return normalizeSendResult(res, attempt, 'glm');
    },
    async stop() { if (deps.stop) return deps.stop(); return { ok: true }; },
  };
}

export function createQwenAdapter(deps = {}) {
  const manifest = getProviderManifest('qwen');
  const wsUrl = deps.wsUrl || '';
  const page = deps.page || { webSocketDebuggerUrl: wsUrl, wsUrl };
  const qdeps = {
    evaluate: deps.evaluate,
    sendCommand: deps.sendCommand,
    sleep: deps.sleep,
    listTargets: deps.listTargets,
    createChatPage: deps.createChatPage,
  };
  return {
    manifest,
    async detectLogin() { return qwenLoginStatus(page, qdeps); },
    async applySelection(sel = {}) { return qwenApplySelection(page, sel, qdeps); },
    async applyDefaults() { return qwenApplyDefaults(page, qdeps); },
    async newChat() { return qwenNewChat(page, qdeps); },
    async send(attempt = {}) {
      if (!deps.sendAttempt) throw new Error('provider adapter qwen missing sendAttempt dependency');
      const res = await deps.sendAttempt({ ...attempt, providerId: 'qwen' });
      return normalizeSendResult(res, attempt, 'qwen');
    },
    async stop() { if (deps.stop) return deps.stop(); return { ok: true }; },
  };
}

export function getProviderAdapterIds() { return ['glm', 'qwen']; }

export function createProviderAdapter(providerId, deps = {}) {
  const id = String(providerId || '').trim();
  if (id === 'glm') return createGlmAdapter(deps);
  if (id === 'qwen') return createQwenAdapter(deps);
  throw new Error('unknown provider adapter: ' + providerId);
}
