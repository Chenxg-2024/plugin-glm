// Author: Ansel · Chen
// 0.12.0 Provider 能力声明（Manifest）：GLM / Qwen。仅声明能力与参数，不含页面选择器。
export const PROVIDER_MANIFESTS = Object.freeze({
  glm: Object.freeze({
    id: 'glm',
    label: '智谱 GLM',
    pageUrl: 'https://chatglm.cn/',
    // 0.12.0 复审 P1-5：chatglm.cn 的思考档位与模型档位绑定（tier0=GLM-5.4 深度、tier1=GLM-5.3 极致、tier2=GLM-5.3-flash 极致），
    // 声明模型级可用 thinking；不匹配的 thinking 入参按模型能力钳制并标记 thinkingClamped。
    models: [
      { id: 'GLM-5.4', label: 'GLM-5.4 深度', thinking: ['深度'] },
      { id: 'GLM-5.3', label: 'GLM-5.3 极致', thinking: ['极致'] },
      { id: 'GLM-5.3-flash', label: 'GLM-5.3-Flash 极致', thinking: ['极致'] },
    ],
    thinking: {
      key: 'thinking',
      label: '思考模式',
      options: [
        { value: '快速', label: '快速', levelHint: 0 },
        { value: '深度', label: '深度', levelHint: 1 },
        { value: '极致', label: '极致', levelHint: 2 },
      ],
    },
    workModes: [
      { value: 'chat', label: '对话模式', kind: 'chat' },
      { value: 'task', label: '任务模式', kind: 'task' },
    ],
    defaults: { model: 'GLM-5.4', thinking: '深度', workMode: 'chat' },
    image: { upload: true, formats: ['png', 'jpg', 'jpeg', 'webp', 'svg'], maxBytes: 20 * 1024 * 1024, maxDimension: 4096, svgUpload: true, svgAsImage: true },
    webMemory: { crossSession: false, toggleSupported: false, detectable: false },
    capabilities: { send: true, stop: true, newChat: true, reuseSession: true, pageProbe: true },
    limits: { maxConcurrentPages: 1, switchModelMs: 15000, probeMs: 15000 },
  }),
  qwen: Object.freeze({
    id: 'qwen',
    label: '千问 Qwen',
    pageUrl: 'https://www.qianwen.com/',
    models: [
      // 2026-12-30 真实页面实测：Qwen3.8-Flash 不支持思考研究（toast：Qwen3.8-Flash 不支持思考研究）
      { id: 'qwen-3.8-flash', label: 'qwen-3.8-flash', uiLabel: 'Qwen3.8-Flash', thinking: ['off'] },
      { id: 'qwen-快速', label: 'qwen-快速', uiLabel: 'Qwen-快速', thinking: ['on', 'off'] },
    ],
    thinking: {
      key: 'thinking',
      label: '思考研究',
      options: [
        { value: 'on', label: '思考研究开启', levelHint: 1 },
        { value: 'off', label: '思考研究关闭', levelHint: 0 },
      ],
    },
    workModes: [
      { value: 'chat', label: '对话', kind: 'chat' },
      { value: 'task', label: '千问go', kind: 'task' },
    ],
    // 2026-12-30 真实页面实测修正：qwen-3.8-flash 不支持思考研究，默认 thinking 由 on 调整为 off（思考研究开启仍可用于 qwen-快速）
    defaults: { model: 'qwen-3.8-flash', thinking: 'off', workMode: 'chat' },
    // 0.12.0 复审 P1-4：Qwen 图片上传尚未实测实现，声明不可上传；图片任务计划过滤跳过 Qwen（不误发纯文字）
    image: { upload: false, formats: ['png', 'jpg', 'jpeg', 'webp', 'svg'], maxBytes: 20 * 1024 * 1024, maxDimension: 4096, svgUpload: false, svgAsImage: false },
    // 0.12.0 复审 P1-3：真实页面未验证到 Qwen 跨会话记忆开关（不可检测/不可控）→ fresh 下默认不可选，需 allowProviderWebMemory=true 并标记 on-uncontrolled
    webMemory: { crossSession: true, toggleSupported: false, detectable: false },
    capabilities: { send: true, stop: true, newChat: true, reuseSession: true, pageProbe: true },
    limits: { maxConcurrentPages: 1, switchModelMs: 15000, probeMs: 15000 },
  }),
});

export function listProviderManifests() {
  return Object.values(PROVIDER_MANIFESTS);
}

export function getProviderManifest(providerId) {
  return PROVIDER_MANIFESTS[String(providerId || '').trim()] || null;
}

export function validateManifestSelection(providerId, { model, thinking, workMode } = {}) {
  const errors = [];
  const mf = getProviderManifest(providerId);
  if (!mf) return { ok: false, errors: ['unknown provider: ' + providerId] };
  if (model !== undefined && !mf.models.some((m) => m.id === model)) errors.push('model not in manifest: ' + model);
  if (thinking !== undefined && !mf.thinking.options.some((o) => o.value === thinking)) errors.push('thinking not in manifest: ' + thinking);
  if (workMode !== undefined && !mf.workModes.some((w) => w.value === workMode)) errors.push('workMode not in manifest: ' + workMode);
  return { ok: errors.length === 0, errors, manifest: mf };
}

// 0.12.0 真实能力校验：模型级 thinking 支持（未声明的模型按 Provider 全量支持处理）
export function isModelThinkingSupported(providerId, model, thinking) {
  const mf = getProviderManifest(providerId);
  if (!mf) return false;
  const m = mf.models.find((x) => x.id === model);
  if (!m) return false;
  if (thinking === undefined || thinking === null || thinking === '') return true;
  if (!Array.isArray(m.thinking) || !m.thinking.length) return true;
  return m.thinking.includes(thinking);
}

// 模型不支持当前 thinking 时，返回该模型可用的回退 thinking（用于计划降级）；无限制返回 null
export function clampThinkingForModel(providerId, model, thinking) {
  if (isModelThinkingSupported(providerId, model, thinking)) return thinking;
  const mf = getProviderManifest(providerId);
  const m = mf && mf.models.find((x) => x.id === model);
  if (m && Array.isArray(m.thinking) && m.thinking.length) return m.thinking.includes('off') ? 'off' : m.thinking[0];
  return thinking;
}
