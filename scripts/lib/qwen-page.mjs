// Author: Ansel · Chen
// 0.12.0 Qwen 真实页面适配（2026-12-30 真实页面实测校准）：
// - 输入框为 Slate contenteditable：必须用 CDP Input.insertText，execCommand/textContent 不会启用发送按钮
// - 模型菜单项：Qwen3.8-Flash / Qwen-快速；思考研究按钮以 aria-pressed 表示开关
// - 实测 Qwen3.8-Flash 不支持思考研究（toast：Qwen3.8-Flash 不支持思考研究），仅 Qwen-快速 支持
// - 千问Go! 工作 进入 /chat/workbench，对话 通过 role=tab “对话” 返回
import { listTargets as cdpListTargets, createChatPage as cdpCreateChatPage, evaluate as cdpEvaluate, sendCommand as cdpSendCommand } from './cdp.mjs';
import { getProviderManifest, validateManifestSelection, isModelThinkingSupported } from './provider-manifest.mjs';

export const QWEN_URL = 'https://www.qianwen.com/';
const QWEN_MANIFEST = getProviderManifest('qwen');
export const QWEN_MODEL_UI = Object.freeze({ 'qwen-3.8-flash': 'Qwen3.8-Flash', 'qwen-快速': 'Qwen-快速' });
const VIS_HELPER = `const vis = (el) => { if (!el) return false; const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none'; };`;

function depsOf(deps = {}) {
  return {
    listTargets: deps.listTargets || cdpListTargets,
    createChatPage: deps.createChatPage || cdpCreateChatPage,
    evaluate: deps.evaluate || cdpEvaluate,
    sendCommand: deps.sendCommand || cdpSendCommand,
    sleep: deps.sleep || ((ms) => new Promise((r) => setTimeout(r, ms))),
  };
}
function parse(text, fallback = null) { try { return JSON.parse(String(text || '')); } catch { return fallback; } }
const wsOf = (page) => (page && (page.webSocketDebuggerUrl || page.wsUrl)) || '';

export function isQwenPage(target) {
  return !!(target && target.type === 'page' && /(^|\.)qianwen\.com/i.test(String(target.url || '')));
}

export function findQwenPage(targets = []) {
  return (Array.isArray(targets) ? targets : []).find(isQwenPage) || null;
}

export async function ensureQwenPage(deps = {}) {
  const d = depsOf(deps);
  const list = await d.listTargets();
  const found = findQwenPage(list);
  if (found) return found;
  return d.createChatPage(QWEN_URL);
}

export function qwenDefaults() {
  return { ...(QWEN_MANIFEST.defaults || { model: 'qwen-3.8-flash', thinking: 'off', workMode: 'chat' }) };
}

export async function qwenLoginStatus(page, deps = {}) {
  const d = depsOf(deps);
  const ws = wsOf(page);
  let st = null;
  try {
    st = parse(await d.evaluate(ws, `(() => { /* __QWEN_LOGIN__ */ const login = !!document.querySelector('[class*="login"], button[class*="login"]'); const composer = !!document.querySelector('[contenteditable="true"][role="textbox"], [contenteditable="true"], textarea'); const avatar = !!document.querySelector('[class*="avatar"], [class*="user"]'); const loginState = login ? 'out' : ((composer || avatar) ? 'in' : 'unknown'); return JSON.stringify({ loginState, url: location.href, pageReady: composer && loginState === 'in', hasComposer: composer, hasLogin: login }); })()`), {});
  } catch (e) {
    st = { loginState: 'unknown', url: '', pageReady: false, error: String((e && e.message) || e) };
  }
  const loginState = st && ['in', 'out', 'unknown'].includes(st.loginState) ? st.loginState : 'unknown';
  return { ok: loginState === 'in', loginState, pageReady: !!(st && st.pageReady), pageUrl: (st && st.url) || QWEN_URL, providerId: 'qwen', defaults: qwenDefaults(), error: (st && st.error) || '' };
}

const MODEL_TRIGGER_SEL = '[class*="hover:bg-tag"]';

async function readCurrentModelLabel(ws, d) {
  const labels = JSON.stringify(Object.values(QWEN_MODEL_UI));
  const r = parse(await d.evaluate(ws, `(() => { /* __QWEN_MODEL_CURRENT__ */ ${VIS_HELPER} const labels = ${labels}; const els = [...document.querySelectorAll('${MODEL_TRIGGER_SEL}')].filter(e => vis(e) && labels.includes(String(e.innerText || '').trim()) && getComputedStyle(e).cursor === 'pointer'); return JSON.stringify({ label: els[0] ? String(els[0].innerText || '').trim() : '' }); })()`), null);
  return (r && r.label) || '';
}

export async function qwenApplyModel(page, model, deps = {}) {
  const d = depsOf(deps);
  const ws = wsOf(page);
  const label = QWEN_MODEL_UI[model];
  if (!label) throw new Error('qwen unsupported model: ' + model);
  const cur = await readCurrentModelLabel(ws, d);
  if (cur === label) return { ok: true, changed: false, label, text: label };
  const opened = parse(await d.evaluate(ws, `(() => { /* __QWEN_MODEL_OPEN__ */ ${VIS_HELPER} const labels = ${JSON.stringify(Object.values(QWEN_MODEL_UI))}; const els = [...document.querySelectorAll('${MODEL_TRIGGER_SEL}')].filter(e => vis(e) && labels.includes(String(e.innerText || '').trim()) && getComputedStyle(e).cursor === 'pointer'); if (!els.length) return JSON.stringify({ ok: false, error: 'model-trigger-not-found' }); els[0].click(); return JSON.stringify({ ok: true }); })()`), { ok: false, error: 'eval-parse-failed' });
  if (!opened || opened.ok === false) throw new Error('qwen applyModel open failed: ' + ((opened && opened.error) || 'unknown'));
  let picked = false;
  for (let i = 0; i < 10 && !picked; i++) {
    await d.sleep(250);
    const r = parse(await d.evaluate(ws, `(() => { /* __QWEN_MODEL_PICK__ */ ${VIS_HELPER} const label = ${JSON.stringify(label)}; const opts = [...document.querySelectorAll('[class*="hover:bg-option"], [role="option"], [role="menuitem"]')].filter(e => vis(e) && String(e.innerText || '').trim().startsWith(label) && String(e.innerText || '').trim().length < 140 && getComputedStyle(e).cursor === 'pointer'); if (opts.length) { opts[0].click(); return JSON.stringify({ ok: true }); } return JSON.stringify({ ok: false }); })()`), { ok: false });
    if (r && r.ok) picked = true;
  }
  if (!picked) throw new Error('qwen applyModel option not found: ' + label);
  await d.sleep(500);
  const now = await readCurrentModelLabel(ws, d);
  if (now !== label) throw new Error('qwen applyModel verify failed: want ' + label + ', got ' + (now || 'empty'));
  return { ok: true, changed: true, label, text: label };
}

async function readThinking(ws, d) {
  return parse(await d.evaluate(ws, `(() => { /* __QWEN_THINKING_READ__ */ ${VIS_HELPER} const b = [...document.querySelectorAll('button')].find(x => (x.getAttribute('aria-label') || '') === '思考研究' || String(x.innerText || '').trim() === '思考研究'); if (!b || !vis(b)) return JSON.stringify({ exists: false }); return JSON.stringify({ exists: true, pressed: b.getAttribute('aria-pressed') === 'true', disabled: !!b.disabled }); })()`), { exists: false });
}

async function readToast(ws, d) {
  const r = parse(await d.evaluate(ws, `(() => { /* __QWEN_TOAST__ */ ${VIS_HELPER} const els = [...document.querySelectorAll('[role="status"], li, [class*="toast"]')].filter(vis).map(e => String(e.innerText || '').trim().replace(/\\s+/g, ' ')).filter(t => t && t.length < 80); return JSON.stringify({ toasts: [...new Set(els)].slice(0, 6) }); })()`), { toasts: [] });
  return (r && Array.isArray(r.toasts)) ? r.toasts : [];
}

export async function qwenSetThinking(page, value, deps = {}) {
  const d = depsOf(deps);
  const ws = wsOf(page);
  const want = value === 'on';
  const cur = await readThinking(ws, d);
  if (!cur || cur.exists === false) throw new Error('qwen thinking button not found');
  if (cur.pressed === want) return { ok: true, changed: false, pressed: want };
  const clicked = parse(await d.evaluate(ws, `(() => { /* __QWEN_THINKING_CLICK__ */ ${VIS_HELPER} const b = [...document.querySelectorAll('button')].find(x => (x.getAttribute('aria-label') || '') === '思考研究' || String(x.innerText || '').trim() === '思考研究'); if (!b || !vis(b)) return JSON.stringify({ ok: false, error: 'thinking-button-not-found' }); if (b.disabled) return JSON.stringify({ ok: false, error: 'thinking-button-disabled' }); b.click(); return JSON.stringify({ ok: true }); })()`), { ok: false });
  if (!clicked || clicked.ok === false) throw new Error('qwen setThinking click failed: ' + ((clicked && clicked.error) || 'unknown'));
  for (let i = 0; i < 8; i++) {
    await d.sleep(250);
    const st = await readThinking(ws, d);
    if (st && st.pressed === want) return { ok: true, changed: true, pressed: want };
  }
  const toasts = await readToast(ws, d);
  throw new Error('qwen thinking toggle unverified (want ' + (want ? 'on' : 'off') + ')' + (toasts.length ? ': ' + toasts.join(' / ') : ''));
}

async function readWorkMode(ws, d) {
  // 2026-12-30 实测：聊天页也含 surfaceSwitch 容器，工作台仅以 URL /workbench 路径判定
  return parse(await d.evaluate(ws, `(() => { /* __QWEN_WORKMODE_READ__ */ ${VIS_HELPER} const path = String(location.pathname || ''); const wb = /\\/workbench(\\/|$)/i.test(path); const chatTab = [...document.querySelectorAll('button[role="tab"]')].filter(vis).find(b => String(b.innerText || '').trim() === '对话'); const goBtn = [...document.querySelectorAll('button')].filter(vis).find(b => /千问Go/.test(String(b.innerText || '')) && !/本地电脑版/.test(String(b.innerText || ''))); return JSON.stringify({ workbench: !!wb, hasChatTab: !!chatTab, hasGoBtn: !!goBtn, url: String(location.href || '') }); })()`), { workbench: false });
}

export async function qwenSetWorkMode(page, value, deps = {}) {
  const d = depsOf(deps);
  const ws = wsOf(page);
  const wantTask = value === 'task';
  const cur = await readWorkMode(ws, d);
  if (!!cur.workbench === wantTask) return { ok: true, changed: false, workMode: wantTask ? 'task' : 'chat', url: cur.url || '' };
  if (wantTask) {
    const clicked = parse(await d.evaluate(ws, `(() => { /* __QWEN_WORKMODE_TASK__ */ ${VIS_HELPER} const b = [...document.querySelectorAll('button')].filter(vis).find(x => /千问Go/.test(String(x.innerText || '')) && !/本地电脑版/.test(String(x.innerText || ''))); if (!b) return JSON.stringify({ ok: false, error: 'workmode-go-button-not-found' }); b.click(); return JSON.stringify({ ok: true }); })()`), { ok: false });
    if (!clicked || clicked.ok === false) throw new Error('qwen setWorkMode(task) failed: ' + ((clicked && clicked.error) || 'unknown'));
    for (let i = 0; i < 10; i++) {
      await d.sleep(300);
      const st = await readWorkMode(ws, d);
      if (st && st.workbench) return { ok: true, changed: true, workMode: 'task', url: st.url || '' };
    }
    const toasts = await readToast(ws, d);
    throw new Error('qwen workMode task not reached' + (toasts.length ? ': ' + toasts.join(' / ') : ''));
  }
  const clicked = parse(await d.evaluate(ws, `(() => { /* __QWEN_WORKMODE_CHAT__ */ ${VIS_HELPER} const tab = [...document.querySelectorAll('button[role="tab"]')].filter(vis).find(b => String(b.innerText || '').trim() === '对话'); if (!tab) return JSON.stringify({ ok: false, error: 'workmode-chat-tab-not-found' }); tab.click(); return JSON.stringify({ ok: true }); })()`), { ok: false });
  if (!clicked || clicked.ok === false) throw new Error('qwen setWorkMode(chat) failed: ' + ((clicked && clicked.error) || 'unknown'));
  for (let i = 0; i < 10; i++) {
    await d.sleep(300);
    const st = await readWorkMode(ws, d);
    if (st && !st.workbench) return { ok: true, changed: true, workMode: 'chat', url: st.url || '' };
  }
  throw new Error('qwen workMode chat not reached');
}

export async function qwenApplySelection(page, sel = {}, deps = {}) {
  const val = validateManifestSelection('qwen', sel);
  if (!val.ok) return { ok: false, outcome: 'blocked', error: val.errors.join('; '), errors: val.errors };
  const model = sel.model || qwenDefaults().model;
  if (sel.thinking !== undefined && !isModelThinkingSupported('qwen', model, sel.thinking)) {
    const msg = `qwen capability mismatch: ${model} 不支持思考研究(${sel.thinking})；请改用 qwen-快速 或 thinking=off`;
    return { ok: false, outcome: 'blocked', error: msg, capabilityBlocked: true, errors: [msg] };
  }
  try {
    const out = {};
    if (sel.model) out.model = await qwenApplyModel(page, sel.model, deps);
    if (sel.thinking !== undefined) out.thinking = await qwenSetThinking(page, sel.thinking, deps);
    if (sel.workMode !== undefined) out.workMode = await qwenSetWorkMode(page, sel.workMode, deps);
    return { ok: true, results: out };
  } catch (e) {
    return { ok: false, outcome: 'blocked', error: String((e && e.message) || e) };
  }
}

export async function qwenApplyDefaults(page, deps = {}) {
  return qwenApplySelection(page, qwenDefaults(), deps);
}

export async function qwenNewChat(page, deps = {}) {
  const d = depsOf(deps);
  const ws = wsOf(page);
  const clicked = parse(await d.evaluate(ws, `(() => { /* __QWEN_NEWCHAT__ */ ${VIS_HELPER} const els = [...document.querySelectorAll('div, span, button')].filter(e => vis(e) && String(e.innerText || '').trim() === '新对话'); for (const el of els) { let e = el; for (let k = 0; k < 6 && e && e !== document.body; k++) { const cs = getComputedStyle(e); if (cs.cursor === 'pointer' || e.tagName === 'BUTTON') { e.click(); return JSON.stringify({ ok: true, clicked: true }); } e = e.parentElement; } } return JSON.stringify({ ok: false, clicked: false }); })()`), { ok: false, clicked: false });
  if (clicked && clicked.clicked) return { ok: true, clicked: true };
  await d.sendCommand(ws, 'Page.navigate', { url: QWEN_URL }, 30);
  return { ok: true, clicked: false, navigated: true };
}

export async function qwenSendPrompt(page, prompt, deps = {}) {
  const d = depsOf(deps);
  const ws = wsOf(page);
  const text = String(prompt || '');
  const focused = parse(await d.evaluate(ws, `(() => { /* __QWEN_FOCUS__ */ ${VIS_HELPER} const box = document.querySelector('[contenteditable="true"][role="textbox"], [contenteditable="true"], textarea'); if (!box || !vis(box)) return JSON.stringify({ ok: false, error: 'no-composer' }); box.focus(); if (box.tagName === 'TEXTAREA' || box.tagName === 'INPUT') { try { box.select(); } catch (e) {} } else { const sel = window.getSelection(); const r = document.createRange(); r.selectNodeContents(box); sel.removeAllRanges(); sel.addRange(r); } return JSON.stringify({ ok: true }); })()`), { ok: false, error: 'eval-parse-failed' });
  if (!focused || focused.ok === false) throw new Error('qwen send failed: ' + ((focused && focused.error) || 'no-composer'));
  await d.sendCommand(ws, 'Input.insertText', { text }, 30);
  await d.sleep(350);
  const clicked = parse(await d.evaluate(ws, `(() => { /* __QWEN_SEND__ */ ${VIS_HELPER} const btn = [...document.querySelectorAll('button')].filter(vis).find(b => /发送消息|发送/.test(((b.getAttribute('aria-label') || '') + ' ' + (b.innerText || '')))); if (!btn) return JSON.stringify({ ok: false, error: 'no-send-button' }); if (btn.disabled) return JSON.stringify({ ok: false, error: 'send-disabled' }); btn.click(); return JSON.stringify({ ok: true, sent: true }); })()`), { ok: false, error: 'eval-parse-failed' });
  if (!clicked || clicked.ok === false) throw new Error('qwen send failed: ' + ((clicked && clicked.error) || 'unknown'));
  return clicked;
}

export async function qwenWaitReply(page, opts = {}, depsIn = {}) {
  const { timeoutSec = 600, pollMs = 1000 } = opts || {};
  const d = depsOf({ ...(opts && opts.deps ? opts.deps : {}), ...(depsIn || {}) });
  const ws = wsOf(page);
  const end = Date.now() + Math.max(1, Number(timeoutSec) || 600) * 1000;
  let last = { generating: false, stopped: false, text: '', errorText: '' };
  while (Date.now() < end) {
    let st = null;
    try {
      st = parse(await d.evaluate(ws, `(() => { /* __QWEN_READ__ */ ${VIS_HELPER} const btns = [...document.querySelectorAll('button')].filter(vis); const stop = btns.find(b => /停止|stop/i.test(((b.getAttribute('aria-label') || '') + ' ' + (b.innerText || '')))); const answers = [...document.querySelectorAll('.message-list-content-container .chat-answers-card-wrap')]; let text = ''; if (answers.length) { const lastA = answers[answers.length - 1]; const card = lastA.querySelector('.answer-common-card') || lastA; text = String(card.innerText || '').trim(); } if (!text) { const cards = [...document.querySelectorAll('.answer-common-card')]; if (cards.length) text = String(cards[cards.length - 1].innerText || '').trim(); } const err = document.querySelector('[class*="error"]'); return JSON.stringify({ generating: !!stop, stopped: !stop, text, errorText: err ? String(err.innerText || '').trim().slice(0, 200) : '' }); })()`), null);
    } catch { st = null; }
    if (st && typeof st === 'object') last = st;
    if (st && st.stopped && !st.generating && (st.text || st.errorText)) {
      return { ok: !st.errorText, stopped: true, generating: false, text: String(st.text || ''), errorText: String(st.errorText || '') };
    }
    await d.sleep(Math.max(10, Number(pollMs) || 1000));
  }
  return { ok: false, timeout: true, stopped: false, generating: !!last.generating, text: String(last.text || ''), errorText: String(last.errorText || '') };
}
