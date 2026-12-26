// chatglm.cn 页面适配层：模型选择、模式检查、对话、文件上传、回复等待
import fs from 'node:fs';
import path from 'node:path';
import { ensureChatPage, evaluate, sendCommand, runCommandsFile, CDP_PORT, CHAT_URL, MODEL_NAME } from './cdp.mjs';
import { resolveProfile } from './profile.mjs';
import { URL_PARSE_SOURCE, parseChatUrl } from './agent-sessions.mjs';
import { hash as nodeHash } from 'node:crypto';
import { runUploadPipeline, normalizeUploadFiles, sizeLabel } from './upload-pipeline.mjs';
import { clampUploadTimeoutSec } from './scheduler-resilience.mjs';
import { recordSelfAction } from './self-action-log.mjs';

const DEEP_LABEL = '深度';

function jsString(s) {
  return JSON.stringify(String(s));
}

// 0.8.6：标题解析单点。兼容正式 `#0124 描述`、测试 `T-0124 描述`，
// 以及旧 `【Done-#0124】描述` / 新 `Done-#0124 描述` / `Done-T-0124 描述`。
// 所有从标题提取编号/状态的地方必须用这个函数，避免 Done 前缀破坏 bind/探测。
export const TITLE_PARSE_SOURCE = `
function parseSessionTitle(raw) {
  const s = String(raw == null ? '' : raw).trim();
  const m = s.match(/^(?:【Done-|Done-)?(?:(#|M-|A-)(\\d{4,5})|T-(\\d{4,5}))(?=\\s|$|】)】?\\s*([\\s\\S]*)$/);
  const done = /^(?:【Done-|Done-)/.test(s) && !!m;
  const code = m ? (m[1] ? (m[1] === '#' ? m[2] : m[1] + m[2]) : ('T-' + m[3])) : '';
  return { done, code, body: m ? String(m[4] || '').trim() : s };
}
`;
const parseSessionTitleFn = new Function(TITLE_PARSE_SOURCE + '\nreturn parseSessionTitle;')();
export function parseSessionTitle(raw) { return parseSessionTitleFn(raw); }

// 0.8.8：只提取“最终回答”。思考块在 .process-node--think 内；回答块是同一条 assistant 消息里
// 不在思考容器内的 .markdown-body。两者共用 class，必须按 DOM 归属区分，不能按文本开头猜。
export const ANSWER_EXTRACT_SOURCE = `
function extractAnswerText(node) {
  if (!node) return { text: '', thinking: '' };
  const thinkingNode = node.querySelector('.process-node--think');
  const thinking = thinkingNode ? String(thinkingNode.innerText || '').trim() : '';
  const isThinking = (el) => !!(el.closest && el.closest('.process-node--think'));
  const bodies = [...node.querySelectorAll('.markdown-body')].filter((m) => !isThinking(m));
  let text = bodies.map((m) => String(m.innerText || '').trim()).filter(Boolean).join('\\n\\n');
  if (!text) {
    const main = node.querySelector('.assistant-message-item__main') || node;
    const clone = main.cloneNode(true);
    clone.querySelectorAll('.process-node--think').forEach((n) => n.remove());
    text = String(clone.innerText || '').trim();
  }
  return { text, thinking };
}
`;

function titleCode(code) {
  const c = String(code || '0000');
  return /^(?:T|A|M)-\d{4,5}$/.test(c) ? c : 'M-' + c;
}

export function buildDoneTitle(code, summary) {
  const prefix = 'Done-' + titleCode(code) + ' ';
  const clean = String(summary || '')
    .replace(/\s+/g, ' ')
    .replace(/^(?:【Done-|Done-)?(?:M|A|T)-\d{4,5}\s+/i, '')
    .trim();
  const body = [...clean].slice(0, 10).join('');
  return prefix + body;
}

export async function pageStatus({ withBody = false, wsUrl = '' } = {}) {
  if (!wsUrl) throw new Error('pageStatus 需要 wsUrl：只读探测，禁止隐式开页');
  const page = { webSocketDebuggerUrl: wsUrl };
  const expr = `(async () => {
    ${URL_PARSE_SOURCE}
    ${ANSWER_EXTRACT_SOURCE}
    const sleep = (ms) => new Promise(r => setTimeout(r, ms));
    const btn = document.querySelector('button.think-mode-button');
    const modes = [...document.querySelectorAll('.mode-switch__item')].map(el => ({
      text: (el.innerText || '').trim(),
      active: String(el.className || '').includes('--active')
    }));
    const msgs = document.querySelectorAll('.assistant-message-item');
    const lastAssistant = [...msgs].pop();
    const extractedAnswer = extractAnswerText(lastAssistant);
    const answerText = extractedAnswer.text;
    const thinkingText = extractedAnswer.thinking;
    const cards = [...document.querySelectorAll('.upload-card')].map(c => (c.innerText || '').trim());

    const readyDeadline = Date.now() + 8000;
    while (document.readyState !== 'complete' && Date.now() < readyDeadline) await sleep(200);
    await sleep(900);
    const visible = (el) => !!(el.offsetWidth || el.offsetHeight);
    const textOf = (el) => ((el.innerText || '').replace(/\\s+/g, ' ').trim());
    const loginTextRe = /^(登录|登录\\/注册|立即登录|注册)$/;
    const loginButton = [...document.querySelectorAll('button, a')]
      .some(el => visible(el) && loginTextRe.test(textOf(el)));
    const loginDialog = [...document.querySelectorAll('.el-dialog, .el-overlay, [class*="login-dialog"]')]
      .some(el => visible(el) && /登录|注册/.test(textOf(el).slice(0, 300)));
    const userAvatar = [...document.querySelectorAll('img[class*="avatar"], [class*="user-avatar"], [class*="user-info"]')]
      .some(el => visible(el));
    const composer = [...document.querySelectorAll('textarea, [contenteditable="true"]')]
      .some(el => visible(el));
    let storageHints = [];
    try {
      storageHints = Object.keys(localStorage)
        .filter(k => /user|token|session|auth/i.test(k))
        .slice(0, 12);
    } catch { storageHints = []; }
    const selectedRow = document.querySelector('.sidebar-recent__row--selected');
    const sessionTitle = selectedRow ? (selectedRow.getAttribute('aria-label') || (selectedRow.innerText || '').trim()) : '';
    const sidebarEl = document.querySelector('.app-shell-sidebar-inline') || document.querySelector('[class*="sidebar"]');
    const sidebarOpen = sidebarEl ? sidebarEl.getBoundingClientRect().width > 100 : false;
    const conversationId = parseChatUrl(location.href).cid;
    const loginEvidence = [
      loginButton ? 'login-button' : '',
      loginDialog ? 'login-dialog' : '',
      userAvatar ? 'user-avatar' : '',
      composer ? 'composer' : '',
      storageHints.length ? ('storage:' + storageHints.join(',')) : ''
    ].filter(Boolean).join(' ');
    let loginState = 'unknown';
    if (loginButton || loginDialog) loginState = 'out';
    else if (userAvatar) loginState = 'in';
    else if (composer && btn && visible(btn)) loginState = 'in';
    const loggedIn = loginState === 'in';

    return JSON.stringify({
      title: document.title,
      url: location.href,
      modelButton: btn ? (btn.innerText || '').trim() : null,
      modelDeep: btn ? /深度/.test(btn.innerText || '') : false,
      model54: btn ? /GLM-5\\.4/.test(btn.innerText || '') : false,
      modes,
      loggedIn,
      loginState,
      loginButton,
      loginDialog,
      userAvatar,
      composer,
      storageHints,
      loginEvidence,
      loginHint: document.body.innerText.includes('登录/注册'),
      conversationId,
      sessionTitle,
      sidebarOpen,
      assistantCount: msgs.length,
      userMsgCount: document.querySelectorAll('.user-message-item').length,
      pendingFiles: cards,
      answerText,
      thinkingText,
      bodyText: ${withBody ? 'answerText.slice(0, 4000)' : 'null'}
    });
  })()`;
  const raw = await evaluate(page.webSocketDebuggerUrl, expr, 30);
  return JSON.parse(raw);
}

export async function listSidebarSessions(wsUrl) {
  const expr = `(async () => {
    const sleep = ms => new Promise(r => setTimeout(r, ms));
    let sc = document.querySelector('.sidebar-recent');
    while (sc && sc !== document.body && sc.scrollHeight <= sc.clientHeight + 10) sc = sc.parentElement;
    if (sc === document.body) sc = null;
    const seen = new Map();
    const collect = () => {
      for (const el of document.querySelectorAll('.sidebar-recent__row')) {
        const title = el.getAttribute('aria-label') || (el.innerText || '').replace(/\\s+/g, ' ').trim();
        if (title) seen.set(title, { title, selected: String(el.className || '').includes('--selected') });
      }
    };
    if (sc) { try { sc.scrollTop = 0; } catch (e) { /* ignore */ } await sleep(150); }
    collect();
    let last = -1;
    for (let i = 0; i < 40 && sc; i++) {
      const top = Number(sc.scrollTop) || 0;
      const max = Math.max(0, sc.scrollHeight - sc.clientHeight);
      if (top >= max - 2) break;
      sc.scrollTop = Math.min(max, top + Math.max(160, Math.floor(sc.clientHeight * 0.6)));
      await sleep(280);
      collect();
      const now = Number(sc.scrollTop) || 0;
      if (now === last) break;
      last = now;
    }
    const all = [...seen.values()];
    const sidebarEl = document.querySelector('.app-shell-sidebar-inline') || document.querySelector('[class*="sidebar"]');
    return JSON.stringify({
      sessions: all.slice(0, 300),
      truncated: all.length > 300,
      sidebarOpen: sidebarEl ? sidebarEl.getBoundingClientRect().width > 100 : false,
    });
  })()`;
  return JSON.parse(await evaluate(wsUrl, expr, 40));
}

export async function bindSidebarSession(wsUrl, title) {
  const target = jsString(title);
  const expr = `(async () => {
    ${TITLE_PARSE_SOURCE}
    const sleep = (ms) => new Promise(r => setTimeout(r, ms));
    const target = ${target};
    const targetNorm = parseSessionTitle(target);
    const findScroll = () => {
      let sc = document.querySelector('.sidebar-recent');
      while (sc && sc !== document.body && sc.scrollHeight <= sc.clientHeight + 10) sc = sc.parentElement;
      return sc === document.body ? null : sc;
    };
    const readRows = () => [...document.querySelectorAll('.sidebar-recent__row')].map(el => {
      const title = el.getAttribute('aria-label') || (el.innerText || '').replace(/\\s+/g, ' ').trim();
      return { el, title, norm: parseSessionTitle(title) };
    }).filter(r => r.title);
    const classify = (r) => {
      const exact = !!(targetNorm.code && r.norm.code === targetNorm.code && r.norm.body === targetNorm.body);
      const loose = exact
        || (targetNorm.code && r.norm.code === targetNorm.code && r.norm.body.includes(targetNorm.body))
        || r.title.includes(target);
      return { exact, loose };
    };
    const sc = findScroll();
    if (sc) { try { sc.scrollTop = 0; } catch (e) { /* ignore */ } await sleep(280); }
    const matches = new Map();
    const collect = () => {
      for (const r of readRows()) {
        const m = classify(r);
        if (!m.exact && !m.loose) continue;
        const prev = matches.get(r.title);
        if (!prev || (m.exact && !prev.exact)) matches.set(r.title, { title: r.title, exact: m.exact, loose: true });
      }
    };
    collect();
    let last = -1;
    for (let i = 0; i < 40 && sc; i++) {
      const top = Number(sc.scrollTop) || 0;
      const max = Math.max(0, sc.scrollHeight - sc.clientHeight);
      if (top >= max - 2) break;
      sc.scrollTop = Math.min(max, top + Math.max(160, Math.floor(sc.clientHeight * 0.6)));
      await sleep(280);
      collect();
      const now = Number(sc.scrollTop) || 0;
      if (now === last) break;
      last = now;
    }
    const exact = [...matches.values()].filter(x => x.exact);
    const pool = exact.length ? exact : [...matches.values()].filter(x => x.loose);
    const uniq = [...new Map(pool.map(x => [x.title, x])).values()];
    if (!uniq.length) return JSON.stringify({ ok: false, error: 'not-found', scanned: matches.size });
    if (uniq.length > 1) return JSON.stringify({ ok: false, error: 'ambiguous', candidates: uniq.map(x => x.title).slice(0, 10) });
    const want = uniq[0].title;
    if (sc) { try { sc.scrollTop = 0; } catch (e) { /* ignore */ } await sleep(280); }
    for (let i = 0; i < 45; i++) {
      const row = readRows().find(r => r.title === want);
      if (row) {
        row.el.click();
        await sleep(1800);
        const selected = document.querySelector('.sidebar-recent__row--selected');
        return JSON.stringify({
          ok: true,
          url: location.href,
          title: selected ? (selected.getAttribute('aria-label') || '') : '',
          scanned: matches.size,
        });
      }
      if (!sc) break;
      const top = Number(sc.scrollTop) || 0;
      const max = Math.max(0, sc.scrollHeight - sc.clientHeight);
      if (top >= max - 2) break;
      sc.scrollTop = Math.min(max, top + Math.max(160, Math.floor(sc.clientHeight * 0.6)));
      await sleep(280);
    }
    return JSON.stringify({ ok: false, error: 'not-found-after-scroll', title: want });
  })()`;
  return JSON.parse(await evaluate(wsUrl, expr, 45));
}

export async function renameSession(wsUrl, newTitle, expectedCid = '') {
  const target = jsString(String(newTitle).slice(0, 30));
  const expected = jsString(expectedCid || '');
  const expr = `(async () => {
    ${URL_PARSE_SOURCE}
    const expected = ${expected};
    const sleep = (ms) => new Promise(r => setTimeout(r, ms));
    const newTitle = ${target};
    const norm = (s) => String(s == null ? '' : s).replace(/\\s+/g, ' ').trim();
    const newNorm = norm(newTitle);
    const originalUrl = location.href;
    const init = parseChatUrl(originalUrl);
    const renameEl = () => {
      const el = document.querySelector('.conversation-rename__textarea');
      return (el && (el.offsetWidth || el.offsetHeight)) ? el : null;
    };
    const renameVisible = () => !!renameEl();
    // A22（修订）：点击“重命名”前同步快照页面已有遮罩集合 preOwnedModals；点击后只给“新出现”的遮罩打 data-glm-owned
    let preOwnedModals = null;
    const markNewOwnedModals = () => {
      let n = 0;
      try {
        const els = [...document.querySelectorAll('.el-overlay, .el-dialog, .el-dialog__wrapper, [role="dialog"]')];
        for (const el of els) {
          if (!el || (preOwnedModals && preOwnedModals.has(el))) continue;
          try { if (el.getAttribute('data-glm-owned') !== '1') { el.setAttribute('data-glm-owned', '1'); n++; } } catch (e) { /* ignore */ }
        }
        if (n) window.__glmOwnedMarked = (Number(window.__glmOwnedMarked) || 0) + n;
      } catch (e) { /* ignore */ }
      return n;
    };
    const markOwnedRenameModal = () => markNewOwnedModals();
    const titleOfRow = (row) => row ? norm(row.getAttribute('aria-label') || row.innerText || '') : '';
    const allRows = () => [...document.querySelectorAll('.sidebar-recent__row')];
    const selectedRow = () => {
      const rows = allRows().filter(r => r && r.classList && r.classList.contains('sidebar-recent__row--selected'));
      return rows.length === 1 ? rows[0] : null;
    };
    const clickTextBtn = (re) => [...document.querySelectorAll('button, [role="button"]')]
      .find(b => re.test(norm(b.innerText || b.getAttribute('aria-label') || '')) && (b.offsetWidth || b.offsetHeight));
    const closeOwnedRenameModal = async () => {
      for (let i = 0; i < 4 && renameVisible(); i++) {
        const cancel = clickTextBtn(/^(取消|关闭)$/);
        if (cancel) cancel.click();
        await sleep(140);
        if (renameVisible()) {
          document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
          await sleep(140);
        }
        if (renameVisible()) {
          const close = document.querySelector('.el-dialog__headerbtn, .conversation-rename__close, [aria-label="关闭"]');
          if (close) close.click();
          await sleep(140);
        }
      }
      const left = renameEl();
      if (left) {
        const overlay = left.closest('.el-overlay, .el-dialog__wrapper, [role="dialog"]');
        if (overlay) { try { overlay.remove(); } catch (e) { /* ignore */ } }
        else { try { left.remove(); } catch (e) { /* ignore */ } }
        await sleep(100);
      }
      window.__glmRenameOwned = renameVisible();
      return !renameVisible();
    };
    // 灰屏救护：任何弹窗/遮罩仍在显示（rename 文本域没出现或关闭失败）都视为“卡死”，
    // 先尝试 Esc/关闭/取消，仍不行就让页面 refresh（重载）——刷新即可清除残留遮罩（用户已知解法）。
    const modalOverlayOpen = () => {
      const els = [...document.querySelectorAll('.el-overlay, .el-dialog, .el-dialog__wrapper, .el-message-box, [role="dialog"]')];
      return els.some((el) => {
        if (!el || !(el.offsetWidth || el.offsetHeight)) return false;
        try {
          const cs = window.getComputedStyle(el);
          if (cs && (cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity === '' ? 1 : cs.opacity) === 0)) return false;
        } catch (e) { /* ignore */ }
        return true;
      });
    };
    const closeAnyModal = async () => {
      for (let round = 0; round < 3; round++) {
        if (!modalOverlayOpen() && !renameVisible()) return true;
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        await sleep(150);
        if (!modalOverlayOpen() && !renameVisible()) return true;
        const closeBtn = document.querySelector('.el-dialog__headerbtn, .el-dialog__close, .conversation-rename__close, [aria-label="关闭"]');
        if (closeBtn && (closeBtn.offsetWidth || closeBtn.offsetHeight)) { closeBtn.click(); await sleep(150); }
        if (!modalOverlayOpen() && !renameVisible()) return true;
        const cancelBtn = clickTextBtn(/^(取消|关闭)$/);
        if (cancelBtn) { cancelBtn.click(); await sleep(150); }
      }
      return !modalOverlayOpen() && !renameVisible();
    };
    try {
      if (!expected && (!init.blank || document.querySelectorAll('.user-message-item').length > 0)) {
        return JSON.stringify({ ok: false, error: 'not-blank', url: originalUrl });
      }
      if (renameVisible()) {
        if (window.__glmRenameOwned !== true) {
          return JSON.stringify({ ok: false, error: 'rename-modal-open-user' });
        }
        if (!(await closeOwnedRenameModal())) {
          return JSON.stringify({ ok: false, error: 'rename-modal-stuck', url: location.href });
        }
      }
      let targetRow = null;
      let targetIndex = -1;
      let fast = false;
      if (expected) {
        const curCid = parseChatUrl(location.href).cid;
        const sel0 = selectedRow();
        if (curCid === expected && sel0 && (sel0.offsetWidth || sel0.offsetHeight)) {
          const idx0 = allRows().indexOf(sel0);
          const t0 = titleOfRow(sel0);
          await sleep(120);
          const sel1 = selectedRow();
          if (idx0 >= 0 && parseChatUrl(location.href).cid === expected && allRows().indexOf(sel1) === idx0 && titleOfRow(sel1) === t0) {
            fast = true;
            targetRow = sel1;
            targetIndex = idx0;
          }
        }
        if (!fast) {
          const started = Date.now();
          const rows = allRows();
          const n = Math.min(rows.length, 60);
          for (let i = 0; i < n; i++) {
            if (Date.now() - started > 25000) {
              return JSON.stringify({ ok: false, error: 'scan-timeout', url: location.href });
            }
            const rowNow = allRows()[i];
            if (!rowNow) continue;
            if (!(rowNow.classList && rowNow.classList.contains('sidebar-recent__row--selected'))) rowNow.click();
            for (let k = 0; k < 8; k++) {
              await sleep(150);
              const hitRow = allRows()[i];
              const hitSel = hitRow && hitRow.classList && hitRow.classList.contains('sidebar-recent__row--selected');
              const cidNow = parseChatUrl(location.href).cid;
              if (cidNow === expected && hitSel) {
                targetRow = hitRow;
                targetIndex = i;
                break;
              }
            }
            if (targetRow) break;
          }
          if (!targetRow) {
            try { location.href = originalUrl; } catch (e) { /* ignore */ }
            await sleep(350);
            return JSON.stringify({ ok: false, error: 'cid-not-found', url: location.href });
          }
          await sleep(120);
          const selX = selectedRow();
          const rowAt = allRows()[targetIndex];
          if (!(parseChatUrl(location.href).cid === expected && selX && allRows().indexOf(selX) === targetIndex && rowAt && titleOfRow(selX) === titleOfRow(rowAt))) {
            return JSON.stringify({ ok: false, error: 'selection-lost', url: location.href });
          }
          targetRow = selX;
        }
      } else {
        const sel = selectedRow();
        if (!sel) return JSON.stringify({ ok: false, error: 'no-selected-session', url: location.href });
        targetRow = sel;
        targetIndex = allRows().indexOf(sel);
      }
      const beforeTitle = titleOfRow(targetRow);
      const targetLabel = beforeTitle;
      if (beforeTitle && beforeTitle === newNorm) {
        return JSON.stringify({ ok: true, sameTitle: true, before: beforeTitle, title: newTitle, cid: parseChatUrl(location.href).cid, url: location.href });
      }
      const trigger = targetRow.querySelector('.conversation-action-trigger')
        || (targetRow.parentElement && targetRow.parentElement.querySelector('.conversation-action-trigger'));
      if (!trigger) return JSON.stringify({ ok: false, error: 'no-action-trigger' });
      trigger.click();
      await sleep(650);
      if (expected) {
        const selNow = selectedRow();
        const rowNow = targetIndex >= 0 ? allRows()[targetIndex] : null;
        if (parseChatUrl(location.href).cid !== expected || !selNow || allRows().indexOf(selNow) !== targetIndex || !rowNow || titleOfRow(selNow) !== targetLabel) {
          return JSON.stringify({ ok: false, error: 'selection-lost-before-rename', url: location.href });
        }
      }
      const item = [...document.querySelectorAll('.conversation-action-popover__item')]
        .find(el => /重命名/.test(el.innerText || ''));
      if (!item) return JSON.stringify({ ok: false, error: 'no-rename-item' });
      window.__glmRenameOwned = true;
      window.__glmOwnedMarked = 0;
      // A22：快照与点击同一同步块（中间无 await），只标记点击后新出现的遮罩
      preOwnedModals = new Set([...document.querySelectorAll('.el-overlay, .el-dialog, .el-dialog__wrapper, [role="dialog"]')]);
      item.click();
      let ta = null;
      for (let i = 0; i < 24 && !ta; i++) { markNewOwnedModals(); await sleep(150); markNewOwnedModals(); ta = renameEl(); }
      markNewOwnedModals();
      if (!ta) return JSON.stringify({ ok: false, error: 'no-rename-input', ownedMarked: Number(window.__glmOwnedMarked) || 0 });
      const modalInitial = norm(ta.value || '');
      if (beforeTitle && modalInitial && modalInitial !== beforeTitle) {
        return JSON.stringify({ ok: false, error: 'rename-target-mismatch', currentTitle: modalInitial, expectedTitle: beforeTitle });
      }
      const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set;
      setter.call(ta, newTitle);
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      ta.dispatchEvent(new Event('change', { bubbles: true }));
      await sleep(350);
      if (expected && parseChatUrl(location.href).cid !== expected) {
        return JSON.stringify({ ok: false, error: 'selection-lost-before-confirm', url: location.href });
      }
      const collectConfirmDiag = () => {
        const out = { dialogText: '', disabledButtons: [] };
        try {
          const taD = renameEl();
          const dlg = taD ? taD.closest('.el-dialog, .el-overlay, [role="dialog"], .conversation-rename')
            : document.querySelector('.el-dialog, .el-overlay, [role="dialog"]');
          if (dlg) out.dialogText = norm(dlg.innerText || '').slice(0, 300);
          const btns = [...document.querySelectorAll('button, [role="button"]')]
            .filter(b => norm(b.innerText || '') === '确定' && (b.offsetWidth || b.offsetHeight));
          for (const b of btns.slice(0, 3)) {
            out.disabledButtons.push({
              disabled: !!b.disabled,
              ariaDisabled: String(b.getAttribute('aria-disabled') || ''),
              cls: String(b.className || '').slice(0, 80),
            });
          }
        } catch (e) { /* ignore */ }
        return out;
      };
      let confirm = null;
      // R4：确认按钮检测窗扩至≈3s（25×120ms）；仍灰 → confirm-unavailable（不改名、不进入回读）
      for (let i = 0; i < 25; i++) {
        const btns = [...document.querySelectorAll('button, [role="button"]')];
        confirm = btns.find(b => norm(b.innerText || '') === '确定'
          && (b.offsetWidth || b.offsetHeight) && !b.disabled
          && b.getAttribute('aria-disabled') !== 'true'
          && !(b.classList && b.classList.contains('is-disabled')));
        if (confirm) break;
        await sleep(120);
      }
      if (!confirm) {
        let curSel = '';
        for (let i = 0; i < 5; i++) {
          curSel = titleOfRow(selectedRow());
          if (curSel && curSel === newNorm) break;
          await sleep(150);
        }
        if (curSel && curSel === newNorm) {
          await closeOwnedRenameModal();
          return JSON.stringify({ ok: true, sameTitle: true, before: beforeTitle, title: newTitle, cid: parseChatUrl(location.href).cid, url: location.href });
        }
        return JSON.stringify({ ok: false, error: 'confirm-unavailable', currentTitle: curSel || beforeTitle, diagnostics: collectConfirmDiag() });
      }
      confirm.click();
      let modalGone = false;
      let applied = false;
      for (let i = 0; i < 30; i++) {
        await sleep(120);
        if (!renameVisible()) modalGone = true;
        const curSel = titleOfRow(selectedRow());
        if (curSel && curSel === newNorm) applied = true;
        if (modalGone) break;
      }
      if (!modalGone) {
        const curSel = titleOfRow(selectedRow());
        if (curSel && curSel === newNorm) {
          await closeOwnedRenameModal();
          modalGone = !renameVisible();
          applied = modalGone;
        }
      }
      if (!modalGone) {
        return JSON.stringify({ ok: false, error: 'save-failed', url: location.href, currentTitle: titleOfRow(selectedRow()) || beforeTitle });
      }
      if (!applied) {
        for (let i = 0; i < 12 && !applied; i++) {
          await sleep(120);
          if (titleOfRow(selectedRow()) === newNorm) applied = true;
        }
      }
      if (!applied) {
        // R1：弹窗已消失但 DOM 标题未应用（疑 SPA/异步 stale-DOM 假阴性）→ pending，交上层刷新后按 cid 回读
        return JSON.stringify({
          ok: false,
          pending: 'refresh-verify',
          cid: expected || parseChatUrl(location.href).cid || '',
          newTitle,
          beforeTitle: beforeTitle || '',
          url: location.href,
        });
      }
      const after = parseChatUrl(location.href);
      if (expected && after.cid !== expected) {
        return JSON.stringify({ ok: false, error: 'selection-lost', url: location.href, expected });
      }
      if (!expected && after.kind !== 'blank' && after.kind !== 'chat') {
        return JSON.stringify({ ok: false, error: 'not-chatglm-after', url: location.href });
      }
      return JSON.stringify({ ok: true, before: beforeTitle || '', title: newTitle, cid: after.cid, url: location.href });
    } catch (e) {
      return JSON.stringify({ ok: false, error: String((e && e.message) || e || 'unknown') });
    } finally {
      try {
        if (window.__glmRenameOwned === true) {
          // A22（修订）：清理条件=存在带 data-glm-owned="1" 的节点（不再以 renameVisible 为前提）；
          // 只处理本次改名点击后新出现的自有遮罩，不触碰无标记用户弹窗；不自行 reload。
          let ownedNow = [];
          try { ownedNow = [...document.querySelectorAll('[data-glm-owned="1"]')]; } catch (e) { ownedNow = []; }
          if (ownedNow.length > 0 || renameEl()) {
            try { await closeOwnedRenameModal(); } catch (e) { /* 抛错不中断兜底 */ }
            try {
              const leftOwned = [...document.querySelectorAll('[data-glm-owned="1"]')];
              const rmSet = new Set();
              for (const el of leftOwned) {
                rmSet.add(el);
                try { const wrap = el.closest && el.closest('.el-overlay, .el-dialog__wrapper'); if (wrap) rmSet.add(wrap); } catch (e) { /* ignore */ }
              }
              const leftTa2 = renameEl();
              if (leftTa2) { rmSet.add(leftTa2); try { const w2 = leftTa2.closest && leftTa2.closest('.el-overlay, .el-dialog__wrapper'); if (w2) rmSet.add(w2); } catch (e) { /* ignore */ } }
              for (const el of rmSet) { try { el.remove(); } catch (e) { /* ignore */ } }
            } catch (e) { /* ignore */ }
          }
        }
      } catch (e) { /* ignore */ }
      window.__glmRenameOwned = renameVisible();
    }
  })()`;
  return JSON.parse(await evaluate(wsUrl, expr, 45));
}

// R2：刷新后按 cid 定位侧栏行回读标题（不依赖选中态；行不存在归 unverified 证据）
export async function readRenameTitleByCid(wsUrl, cid) {
  const target = jsString(String(cid || ''));
  const expr = `(() => {
    ${URL_PARSE_SOURCE}
    const cid = ${target};
    const norm = (s) => String(s == null ? '' : s).replace(/\\s+/g, ' ').trim();
    const cur = parseChatUrl(location.href);
    if (cur.cid !== cid) return JSON.stringify({ ok: false, error: 'cid-mismatch-before-refresh', cid: cur.cid || '', url: location.href });
    const rows = [...document.querySelectorAll('.sidebar-recent__row')];
    let hit = rows.find((r) => r && r.classList && r.classList.contains('sidebar-recent__row--selected')) || null;
    if (!hit) {
      hit = rows.find((r) => { try { return String(r.outerHTML || '').includes(cid); } catch (e) { return false; } }) || null;
    }
    if (!hit) return JSON.stringify({ ok: true, found: false, url: location.href });
    try { hit.scrollIntoView({ block: 'nearest' }); } catch (e) { /* ignore */ }
    const t = norm(hit.getAttribute('aria-label') || hit.innerText || '');
    return JSON.stringify({ ok: true, found: true, title: t, url: location.href });
  })()`;
  try { return JSON.parse(await evaluate(wsUrl, expr, 10)); }
  catch (e) { return { ok: false, error: 'readback-eval-failed', detail: String((e && e.message) || e) }; }
}

// R2：刷新后按 cid 回读判定改名结果（空闲前置 → cid 校验 → reload 预算 → 按 cid 回读 ≤15s → unverified 出口）
export async function verifyRenameAfterRefresh(wsUrl, cid, newTitle, opts = {}) {
  const c = String(cid || '').trim();
  const wanted = String(newTitle || '').trim();
  const o = opts && typeof opts === 'object' ? opts : {};
  const beforeTitle = String(o.beforeTitle || '');
  const kind = String(o.kind || 'verify');
  const pendingRecord = () => ({ kind, cid: c, newTitle: wanted, beforeTitle, at: new Date().toISOString() });
  const sleepF = typeof o.sleep === 'function' ? o.sleep : (ms) => new Promise((r) => setTimeout(r, ms));
  const readTitle = typeof o.readTitle === 'function' ? o.readTitle : (u, cc) => readRenameTitleByCid(u, cc);
  const reloadFn = typeof o.reloadFn === 'function' ? o.reloadFn : async () => { try { await evaluate(wsUrl, 'location.reload(); "reloading"', 5); } catch (e) { /* reload 销毁上下文属预期 */ } };
  if (!c || !wanted) return { ok: false, error: 'invalid-args', unverified: true };
  try {
    // 1) 空闲前置闸门（忙碌/生成中/上传中 → deferred 不 reload）
    let busy = o.pageBusy === true;
    if (!busy && typeof o.isBusy === 'function') { try { busy = !!(await o.isBusy()); } catch { busy = false; } }
    if (busy) return { ok: false, deferred: true, reason: 'page-busy', pending: pendingRecord() };
    // 2) reload 前校验当前 cid（漂移归 unverified）
    const pre = await readTitle(wsUrl, c);
    if (pre && pre.ok === false && pre.error === 'cid-mismatch-before-refresh') {
      return { ok: false, error: 'cid-mismatch-before-refresh', unverified: true, cid: c, currentCid: String(pre.cid || '') };
    }
    // 3) reload 预算（每次验证 ≤1 reload；每次改名合计 ≤2 由调用方 budget 控制）
    if (typeof o.consumeReload === 'function') {
      let okReload = false;
      try { okReload = !!(await o.consumeReload()); } catch { okReload = false; }
      if (!okReload) return { ok: false, deferred: true, reason: 'reload-budget-exhausted', pending: pendingRecord() };
    }
    await reloadFn();
    // 4) 等待渲染并回读（≤15s；最多重读 2 次）
    const totalMs = Math.max(1000, Math.min(30000, Number(o.readbackTimeoutMs) || 15000));
    const deadline = Date.now() + totalMs;
    let sawMissing = false;
    while (Date.now() < deadline) {
      await sleepF(600);
      const r = await readTitle(wsUrl, c);
      if (r && r.ok === false) {
        if (r.error === 'cid-mismatch-before-refresh') return { ok: false, error: 'cid-mismatch-before-refresh', unverified: true, cid: c, currentCid: String(r.cid || '') };
        continue;
      }
      if (r && r.ok === true && r.found === true) {
        let curT = String(r.title || '');
        if (curT === wanted) return { ok: true, verifiedAfterRefresh: true, title: curT, url: String(r.url || '') };
        for (let k = 0; k < 2; k++) {
          if (Date.now() >= deadline) break;
          await sleepF(500);
          const r2 = await readTitle(wsUrl, c);
          if (r2 && r2.ok === true && r2.found === true) {
            curT = String(r2.title || '');
            if (curT === wanted) return { ok: true, verifiedAfterRefresh: true, title: curT, url: String(r2.url || '') };
          }
        }
        return { ok: false, error: 'rename-not-applied-after-refresh', currentTitle: curT };
      }
      if (r && r.ok === true && r.found === false) sawMissing = true;
    }
    if (sawMissing) return { ok: false, error: 'cid-row-missing-after-refresh', unverified: true };
    return { ok: false, error: 'readback-timeout', unverified: true };
  } catch (e) {
    return { ok: false, error: 'readback-timeout', unverified: true, detail: String((e && e.message) || e) };
  }
}

export async function deleteSessionByCid(wsUrl, cid) {
  const target = jsString(String(cid || ''));
  const expr = `(async () => {
    ${URL_PARSE_SOURCE}
    const cid = ${target};
    if (!cid) return JSON.stringify({ ok: false, error: 'no-cid' });
    const sleep = (ms) => new Promise(r => setTimeout(r, ms));
    const rows = [...document.querySelectorAll('.sidebar-recent__row')];
    let hit = null;
    for (let i = 0; i < Math.min(rows.length, 60); i++) {
      const rr = document.querySelectorAll('.sidebar-recent__row')[i];
      if (!rr) continue;
      rr.click();
      for (let k = 0; k < 5; k++) {
        await sleep(400);
        if (parseChatUrl(location.href).cid === cid) { hit = rr; break; }
      }
      if (hit) break;
    }
    if (!hit) return JSON.stringify({ ok: false, error: 'cid-not-found' });
    const trigger = hit.querySelector('.conversation-action-trigger')
      || hit.parentElement?.querySelector('.conversation-action-trigger');
    if (!trigger) return JSON.stringify({ ok: false, error: 'no-action-trigger' });
    trigger.click();
    await sleep(650);
    const item = [...document.querySelectorAll('.conversation-action-popover__item')]
      .find(el => /删除/.test(el.innerText || ''));
    if (!item) return JSON.stringify({ ok: false, error: 'no-delete-item' });
    item.click();
    await sleep(650);
    const confirm = document.querySelector('.confirm-action__button--danger')
      || [...document.querySelectorAll('.confirm-action__footer button')]
        .find(b => /删除/.test((b.innerText || '').trim()) && !b.disabled);
    if (!confirm) return JSON.stringify({ ok: false, error: 'no-confirm-delete' });
    confirm.click();
    await sleep(1200);
    return JSON.stringify({ ok: true, url: location.href });
  })()`;
  const out = JSON.parse(await evaluate(wsUrl, expr, 45));
  if (out && out.ok) {
    try { recordSelfAction({ action: 'delete', reason: 'delete-session', targetId: String(cid || '') }); } catch { /* ignore */ }
  }
  return out;
}

export async function ensureLoggedIn(wsUrl) {
  const state = await pageStatus({ wsUrl });
  const profileDir = resolveProfile().profileDir;
  if (state.loginState === 'in') return state;
  if (state.loginState === 'out') {
    throw new Error(
      '未登录 chatglm.cn（profile: ' + profileDir + '）：请告知用户本人在 Chrome 窗口中登录后再调用（登录态保存在当前浏览器配置目录）。'
    );
  }
  throw new Error(
    '无法确认登录态（profile: ' + profileDir + '）：页面可能仍在加载或结构已变化；请先 glm_status 重试，仍失败请告知用户/维护者查看状态页与登录证据。'
  );
}

export async function ensureChatMode(wsUrl) {
  const expr = `(async () => {
    const sleep = ms => new Promise(r => setTimeout(r, ms));
    let items = [...document.querySelectorAll('.mode-switch__item')];
    if (!items.length) return JSON.stringify({ changed: false, reason: 'no-mode-switch' });
    const chat = items.find(el => (el.innerText || '').trim() === '对话');
    if (!chat) return JSON.stringify({ changed: false, reason: 'no-chat-mode' });
    if (!String(chat.className || '').includes('--active')) {
      chat.click();
      await sleep(900);
    }
    items = [...document.querySelectorAll('.mode-switch__item')];
    const now = items.find(el => (el.innerText || '').trim() === '对话');
    return JSON.stringify({
      changed: true,
      active: now ? String(now.className || '').includes('--active') : false,
    });
  })()`;
  return JSON.parse(await evaluate(wsUrl, expr, 20));
}

export const MODEL_TIERS = [
  { id: 'glm-5.4-deep', label: 'GLM-5.4 深度', rowRe: /GLM-5\.4/, subRe: /深度/ },
  { id: 'glm-5.3-extreme', label: 'GLM-5.3 极致', rowRe: /GLM-5\.3(?!\s*[-_]?\s*Flash)/i, subRe: /极致/ },
  { id: 'glm-5.3-flash-extreme', label: 'GLM-5.3-Flash 极致', rowRe: /GLM-5\.3\s*[-_]?\s*Flash/i, subRe: /极致/ },
];
export function modelTierOf(text) {
  const t = String(text || '');
  for (let i = 0; i < MODEL_TIERS.length; i++) {
    const d = MODEL_TIERS[i];
    if (d.rowRe.test(t) && d.subRe.test(t)) return i;
  }
  return -1;
}
export function isModelTierText(text, tier) {
  const d = MODEL_TIERS[Number(tier) || 0];
  const t = String(text || '');
  return !!(d && d.rowRe.test(t) && d.subRe.test(t));
}
export async function ensureModelTier(wsUrl, tier = 0) {
  const idx = Math.max(0, Math.min(MODEL_TIERS.length - 1, Number(tier) || 0));
  const def = MODEL_TIERS[idx];
  const read = `(() => {
    const btn = document.querySelector('button.think-mode-button');
    return JSON.stringify({ text: btn ? (btn.innerText || '').trim() : null });
  })()`;
  let state = JSON.parse(await evaluate(wsUrl, read, 20));
  if (state.text && def.rowRe.test(state.text) && def.subRe.test(state.text)) {
    return { ok: true, tier: idx, label: def.label, text: state.text, changed: false };
  }
  const rowSrc = def.rowRe.source, rowFlags = def.rowRe.flags || '';
  const subSrc = def.subRe.source, subFlags = def.subRe.flags || '';
  const pick = `(async () => {
    const sleep = ms => new Promise(r => setTimeout(r, ms));
    const btn = document.querySelector('button.think-mode-button');
    if (!btn) return JSON.stringify({ ok: false, error: 'no-model-button' });
    const menuOpen = () => [...document.querySelectorAll('.sender-think-menu__row')].some(r => r.offsetWidth || r.offsetHeight);
    if (!menuOpen()) { btn.click(); await sleep(700); }
    const rowRe = new RegExp(${JSON.stringify(rowSrc)}, ${JSON.stringify(rowFlags)});
    const subRe = new RegExp(${JSON.stringify(subSrc)}, ${JSON.stringify(subFlags)});
    const rows = [...document.querySelectorAll('.sender-think-menu__row')];
    const target = rows.find(r => rowRe.test(r.innerText || ''));
    if (!target) return JSON.stringify({ ok: false, error: 'no-model-row' });
    target.click();
    await sleep(500);
    if (!menuOpen()) { btn.click(); await sleep(700); }
    const simple = [...document.querySelectorAll('.sender-think-menu__row')].find(r => /思考强度/.test(r.innerText || ''));
    if (!simple) return JSON.stringify({ ok: false, error: 'no-strength-row' });
    simple.dispatchEvent(new MouseEvent('mouseenter', { bubbles: true }));
    simple.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
    await sleep(900);
    const subs = [...document.querySelectorAll('.sender-think-sub-menu__row')];
    const deep = subs.find(r => subRe.test(r.innerText || ''));
    if (!deep) return JSON.stringify({ ok: false, error: 'no-tier-sub-row' });
    deep.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
    deep.click();
    await sleep(800);
    const now = (btn.innerText || '').trim();
    if (!(rowRe.test(now) && subRe.test(now))) return JSON.stringify({ ok: false, error: 'tier-verify-failed', text: now });
    return JSON.stringify({ ok: true, text: now });
  })()`;
  const picked = JSON.parse(await evaluate(wsUrl, pick, 30));
  if (!picked.ok) throw new Error('切换 ' + def.label + ' 失败：' + (picked.error || '未知原因'));
  return { ok: true, tier: idx, label: def.label, text: picked.text, changed: true };
}
export async function ensureDeepModel(wsUrl) {
  const r = await ensureModelTier(wsUrl, 0);
  return { ok: true, text: r.text, changed: r.changed };
}

export async function newChat(wsUrl) {
  const expr = `(async () => {
    ${URL_PARSE_SOURCE}
    const sleep = ms => new Promise(r => setTimeout(r, ms));
    const beforeUrl = location.href;
    const before = parseChatUrl(beforeUrl);
    const beforeUserCount = document.querySelectorAll('.user-message-item').length;
    const btn = [...document.querySelectorAll('button')].find(b =>
      b.getAttribute('aria-label') === '新对话' && (b.offsetWidth || b.offsetHeight)
    );
    if (btn) btn.click();
    await sleep(1600);
    const afterUrl = location.href;
    const after = parseChatUrl(afterUrl);
    return JSON.stringify({
      clicked: !!btn,
      beforeUrl, afterUrl,
      beforeCid: before.cid, afterCid: after.cid,
      beforeWasBlank: before.blank, afterWasBlank: after.blank,
      beforeUserCount,
      afterUserCount: document.querySelectorAll('.user-message-item').length
    });
  })()`;
  const r = JSON.parse(await evaluate(wsUrl, expr, 25));
  await ensureChatMode(wsUrl);
  return r;
}

export async function ensureConversation(wsUrl, expectedCid = '') {
  // 只校验，不发送任何预热消息；空白页由首条真实内容创建会话。
  const state = await pageStatus({ wsUrl });
  const parsed = parseChatUrl(state.url);
  if (expectedCid) {
    if (parsed.cid !== expectedCid) {
      throw new Error('页面会话已漂移：记录为 ' + expectedCid + '，当前为 ' + (parsed.cid || '空白/首页'));
    }
    return { created: false, url: state.url };
  }
  if (!parsed.blank) throw new Error('页面不是空白新会话：' + state.url);
  return { created: false, url: state.url, blank: true };
}

export async function startPrompt(wsUrl, prompt, expectedCid = '') {
  const expected = jsString(expectedCid || '');
  const expr = `(async () => {
    ${URL_PARSE_SOURCE}
    const expected = ${expected};
    const cur = parseChatUrl(location.href);
    if (expected && cur.cid !== expected) {
      return JSON.stringify({ ok: false, error: 'conversation-drift', url: location.href, currentCid: cur.cid });
    }
    if (!expected && (cur.blank === false || document.querySelectorAll('.user-message-item').length > 0)) {
      return JSON.stringify({ ok: false, error: 'not-blank', url: location.href, currentCid: cur.cid });
    }
    const sleep = ms => new Promise(r => setTimeout(r, ms));
    // 改名弹窗未关闭时严禁发送：残留弹窗会遮挡输入区，造成“看不见还能输入”。
    const renameEl = () => {
      const el = document.querySelector('.conversation-rename__textarea');
      return (el && (el.offsetWidth || el.offsetHeight)) ? el : null;
    };
    if (renameEl()) {
      // 给淡出中的弹窗一点时间；消失则继续，仍在才判定归属。
      await sleep(1200);
    }
    if (renameEl()) {
      if (!window.__glmRenameOwned) {
        return JSON.stringify({ ok: false, error: 'rename-modal-open-user', url: location.href });
      }
      const clickText = (re) => [...document.querySelectorAll('button, [role="button"]')]
        .find(b => re.test((b.innerText || b.getAttribute('aria-label') || '').trim()) && (b.offsetWidth || b.offsetHeight));
      const cancel = clickText(/^(取消|关闭)$/);
      if (cancel) cancel.click();
      await sleep(400);
      if (renameEl()) {
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        await sleep(400);
      }
      if (renameEl()) {
        const close = document.querySelector('.el-dialog__headerbtn, .conversation-rename__close, [aria-label="关闭"]');
        if (close) close.click();
        await sleep(500);
      }
      if (renameEl()) {
        // 插件自己打开的残留弹窗：最后兜底移除遮罩，避免永久遮挡输入区。
        const el = renameEl();
        const overlay = el && el.closest('.el-overlay, .el-dialog__wrapper, [role="dialog"]');
        if (overlay) overlay.remove(); else if (el) el.remove();
        await sleep(300);
      }
      window.__glmRenameOwned = false;
      if (renameEl()) {
        return JSON.stringify({ ok: false, error: 'rename-modal-open', url: location.href });
      }
    }
    const ta = document.querySelector('textarea.el-textarea__inner');
    if (!ta) return JSON.stringify({ ok: false, error: 'no-input' });
    const beforeUsers = document.querySelectorAll('.user-message-item').length;
    const beforeAnswers = document.querySelectorAll('.assistant-message-item').length;
    const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set;
    setter.call(ta, ${jsString(prompt)});
    ta.dispatchEvent(new Event('input', { bubbles: true }));
    ta.dispatchEvent(new Event('change', { bubbles: true }));
    await sleep(700);
    const send = document.querySelector('button.send-button');
    if (!send || send.disabled) return JSON.stringify({ ok: false, error: 'send-unavailable', beforeUsers, beforeAnswers });
    send.click();
    let sent = false;
    for (let i = 0; i < 10; i++) {
      await sleep(500);
      if (document.querySelectorAll('.user-message-item').length > beforeUsers) { sent = true; break; }
    }
    if (!sent) {
      const send2 = document.querySelector('button.send-button');
      // 发送按钮已 disabled 或输入框已清空：消息很可能已发出，只是渲染慢，绝不再点一次。
      const likelySent = (send2 && send2.disabled) || !String(ta.value || '').trim();
      if (!likelySent && send2 && !send2.disabled) send2.click();
      for (let i = 0; i < 20; i++) {
        await sleep(500);
        if (document.querySelectorAll('.user-message-item').length > beforeUsers) { sent = true; break; }
      }
    }
    const dialog = [...document.querySelectorAll('.el-dialog, .el-overlay')]
      .some(el => (el.offsetWidth || el.offsetHeight) && /登录|注册/.test((el.innerText || '').slice(0, 300)));
    if (!sent) {
      return JSON.stringify({ ok: false, error: 'send-lost', url: location.href, beforeUsers, beforeAnswers });
    }
    return JSON.stringify({
      ok: !dialog,
      error: dialog ? 'login-required' : '',
      url: location.href,
      beforeUsers,
      beforeAnswers,
      phase: 'sent',
    });
  })()`;
  return JSON.parse(await evaluate(wsUrl, expr, 45));
}

// 生成中判定唯一来源：发送按钮带 stop class 时为生成中（真实 DOM 取证：output/page-generating-dom.json）。
// waitForReply 与 pageAnswerState 必须共用此表达式，禁止各自内联。
export const DETECT_GENERATING_JS = "!!(document.querySelector('button.send-button') && /send-button--stop/.test(String(document.querySelector('button.send-button').className || '')))";

// 0.10.1：等待回答（页面快照、目标新增助手消息限定、停止去抖确证、四类页面消息判定、不交付半截）。
// 生成中/文本增长证据：真实 stopped 至少观察到 generating 或文本增长；未观察到时只算误判继续等待。
const REPLY_WATCH_SOURCE = `
function __glmNorm(s) {
  return String(s || '').replace(/\\s+/g, ' ').trim();
}
function __glmFp(s) {
  s = String(s || '').replace(/\\s+/g, ' ').trim();
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
  return (h >>> 0).toString(16).padStart(8, '0') + ':' + s.length;
}
function __glmReadPage(beforeUsers, beforeAnswers) {
  const userNodes = [...document.querySelectorAll('.user-message-item')];
  const users = userNodes.length;
  const answers = [...document.querySelectorAll('.assistant-message-item')];
  const answersCount = answers.length;
  const targetIndex = answersCount - 1;
  const target = targetIndex >= beforeAnswers ? answers[targetIndex] : null;
  const extracted = (target && typeof extractAnswerText === 'function') ? extractAnswerText(target) : { text: '', thinking: '' };
  const text = String((extracted && extracted.text) || '');
  const thinking = String((extracted && extracted.thinking) || '');
  const errorEl = target ? target.querySelector('.assistant-message-item__error') : null;
  const errorText = errorEl ? __glmNorm(errorEl.innerText || '') : '';
  const isPlaceholder = /^(正在思考|思考中|思考结束|正在生成|正在加载|请稍候)/.test(text);
  const sendBtn = document.querySelector('button.send-button');
  const buttonPresent = !!sendBtn;
  const generating = ${DETECT_GENERATING_JS};
  const buttons = target ? [...target.querySelectorAll('button')] : [];
  const buttonTexts = buttons.map((b) => String(b.innerText || b.getAttribute('aria-label') || '').trim()).filter(Boolean).slice(0, 10);
  const stopped = !!(target && buttons.some((b) => /重新回答/.test(String(b.innerText || ''))));
  const loginEl = [...document.querySelectorAll('.el-dialog, .el-overlay')].find((el) => (el.offsetWidth || el.offsetHeight) && /登录|注册/.test((el.innerText || '').slice(0, 300)));
  return { userNodes, users, answers, answersCount, targetIndex, target, text, thinking, errorText, isPlaceholder, sendBtn, buttonPresent, generating, buttons, buttonTexts, stopped, login: !!loginEl, loggedIn: loginEl ? false : null };
}
function __glmReplySnapshot(ctx) {
  const btn = document.querySelector('button.think-mode-button');
  const modelText = btn ? String(btn.innerText || '').trim() : '';
  const uploads = [...document.querySelectorAll('.upload-card')].map((el) => ({ name: String(el.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 60) }));
  return {
    url: location.href,
    loggedIn: ctx.loggedIn === true ? true : (ctx.loggedIn === false ? false : null),
    modelText,
    deepModel: /GLM-5\\.4/.test(modelText) && /深度/.test(modelText),
    userMsgCount: ctx.users,
    assistantCount: ctx.answersCount,
    baseline: { user: ctx.beforeUsers, assistant: ctx.beforeAnswers },
    generating: !!ctx.generating,
    stopped: !!ctx.stopped,
    buttonTexts: Array.isArray(ctx.buttonTexts) ? ctx.buttonTexts : [],
    lastAnswerLen: String(ctx.text || '').length,
    lastAnswerFingerprint: ctx.text ? __glmFp(ctx.text) : '',
    thinkingLen: 0,
    thinkingFingerprint: '',
    uploadCards: uploads.slice(0, 10),
    pageState: ctx.pageState || '',
  };
}
function __glmError(code, extra) {
  return JSON.stringify(Object.assign({ ok: false, error: code }, extra || {}));
}
`;

function fnvPromptText(text) {
  const s = String(text || '').replace(/\s+/g, ' ').trim();
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(16).padStart(8, '0') + ':' + s.length;
}
export function normalizePromptForFp(text) { return String(text || '').replace(/\s+/g, ' ').trim(); }
export function promptFingerprint(text) {
  const s = normalizePromptForFp(text);
  const sha = nodeHash('sha256', s, 'hex').slice(0, 32);
  return ['sha256-16', sha, String(s.length), s.slice(0, 64)].join(':');
}
export function parsePromptFingerprint(fp) {
  const parts = String(fp || '').split(':');
  if (parts.length < 4 || parts[0] !== 'sha256-16') return null;
  const sha = parts[1] || '';
  const len = Number(parts[2]);
  if (!/^[0-9a-f]{32}$/.test(sha) || !Number.isFinite(len)) return null;
  return { sha, len, prefix: parts.slice(3).join(':') };
}

// 0.10.1 RC-8 绑定采纳判定纯函数（Node 单测与页面内联共用同一函数源码；match 为页面强指纹比对结果）。
// match: 'match' | 'mismatch' | 'missing' | ''
export function cidAdoptStep(input = {}) {
  const exp = String(input.expectedCid || '');
  const ad = String(input.adoptedCid || '');
  const now = String(input.cidNow || '');
  const allow = input.allowCidAdopt === true;
  const beforeUsers = Number(input.beforeUsers) || 0;
  const beforeAnswers = Number(input.beforeAnswers) || 0;
  const users = Number(input.users) || 0;
  const answersCount = Number(input.answersCount) || 0;
  const match = String(input.match || '');
  if (exp) {
    if (now === exp) return { action: 'keep', adoptedCid: ad || exp };
    if (!allow || !now) return { action: 'drift', reason: 'expected-cid-changed' };
    if (users === beforeUsers + 1 && match === 'match') {
      if (answersCount > beforeAnswers) return { action: 'adopt', adoptedCid: now };
      return { action: 'wait', reason: 'awaiting-answer' };
    }
    if (users > beforeUsers) return { action: 'drift', reason: 'fingerprint-mismatch' };
    return { action: 'wait', reason: 'awaiting-user-message' };
  }
  if (ad) {
    if (now && now !== ad) return { action: 'drift', reason: 'adopted-cid-changed' };
    return { action: 'keep', adoptedCid: ad };
  }
  if (!now) return { action: 'wait', reason: 'no-cid' };
  if (!allow) return { action: 'adopt', adoptedCid: now };
  if (users === beforeUsers + 1 && match === 'match' && answersCount > beforeAnswers) return { action: 'adopt', adoptedCid: now };
  if (users > beforeUsers && !(users === beforeUsers + 1 && match === 'match')) return { action: 'drift', reason: 'fingerprint-mismatch' };
  return { action: 'wait', reason: 'awaiting-binding' };
}

// 兼容单测入口：把指纹串相等折成 match 状态后交给 cidAdoptStep（单一判定源）。
export function evaluateCidAdoption({ expectedCid = '', adoptedCid = '', cidNow = '', allowCidAdopt = false, beforeUsers = 0, beforeAnswers = 0, users = 0, answersCount = 0, userFingerprint = '', promptFp = '' } = {}) {
  const fp = String(userFingerprint || '');
  const want = String(promptFp || '');
  let match = '';
  if (fp && fp === want) match = 'match';
  else if (fp) match = 'mismatch';
  else if (want) match = 'missing';
  return cidAdoptStep({ expectedCid, adoptedCid, cidNow, allowCidAdopt, beforeUsers, beforeAnswers, users, answersCount, match });
}

// 0.10.1：等待回答/RC-8 采纳的页面表达式（导出供执行级测试；waitForReply 与测试共用同一生成源）。
export function buildWaitForReplyExpr(input = {}) {
  const timeoutMs = Math.max(30, Number(input.timeoutMs) || 30000);
  const allowCidAdopt = input.allowCidAdopt === true;
  const bindingFp = String(input.bindingFp || '');
  const beforeUsers = Number(input.beforeUsers ?? input.userMsgBaseline ?? 0) || 0;
  const beforeAnswers = Number(input.beforeAnswers ?? input.assistantMsgBaseline ?? 0) || 0;
  const expected = jsString(String(input.expectedCid || ''));
  const promptText = String(input.promptText || '');
  const promptFp = promptText ? promptFingerprint(promptText) : '';
  const strongWant = parsePromptFingerprint(bindingFp) || (promptFp ? parsePromptFingerprint(promptFp) : null);
  // 0.10.1：按调用上下文区分停止证据。worker 从发送起等待时要求观察到生成/文本增长；
  // collector 或 recoverPage 重开后的等待允许“去抖确证”（新增回答已停止、文本非空、稳定 ≥2.5s、连续 3 次）。
  const allowStoppedDebounce = input.allowStoppedDebounce === true;
  const expr = `(async () => {
    ${URL_PARSE_SOURCE}
    ${cidAdoptStep.toString()}
    ${ANSWER_EXTRACT_SOURCE}
    ${REPLY_WATCH_SOURCE}
    const sleep = ms => new Promise(r => setTimeout(r, ms));
    const beforeUsers = ${beforeUsers};
    const beforeAnswers = ${beforeAnswers};
    let expectedCid = ${expected};
    const wantSha = ${jsString(strongWant ? strongWant.sha : '')};
    const wantLen = ${Number(strongWant ? strongWant.len : 0)};
    const wantPrefix = ${jsString(strongWant ? strongWant.prefix : '')};
    const promptFnv = ${jsString(promptText ? fnvPromptText(promptText) : '')};
    const promptLen = ${Number(promptText ? normalizePromptForFp(promptText).length : 0)};
    const promptPrefix = ${jsString(promptText ? normalizePromptForFp(promptText).slice(0, 64) : '')};
    const allowCidAdopt = ${allowCidAdopt ? 'true' : 'false'};
    const allowStoppedDebounce = ${allowStoppedDebounce ? 'true' : 'false'};
    const started = Date.now();
    let last = '';
    let stableAt = started;
    let observedGenerating = false;
    let observedGrowth = false;
    let stoppedStreak = 0;
    let stoppedSince = 0;
    let duplicateSend = false;
    let adoptedCid = expectedCid;
    let cidDriftTicks = 0;
    let cidEmptyTicks = 0;
    let lastSeenCid = expectedCid || '';
    let sawOwnUser = false;
    let emptiedTicks = 0;
    let neverSeenTicks = 0;
    while (Date.now() - started < ${timeoutMs}) {
      const st = __glmReadPage(beforeUsers, beforeAnswers);
      // 0.11.6：曾观察到本任务用户消息后页面消息被清空（会话被删但 SPA 未离开 URL）持续 3 tick → 判漂移，交上层 recover→conversation-deleted→rebind
      if (st && st.users >= beforeUsers + 1) { sawOwnUser = true; neverSeenTicks = 0; }
      const ownEmptyAfterSeen = sawOwnUser && st && st.users < beforeUsers + 1 && Number(st.answersCount || 0) <= beforeAnswers;
      const neverSeenEmpty = !sawOwnUser && beforeUsers === 0 && st && st.users === 0 && Number(st.answersCount || 0) === 0 && !st.generating;
      if (ownEmptyAfterSeen) {
        if (++emptiedTicks >= 4) return __glmError('conversation-drift-during-wait', { url: location.href, currentCid: '', adoptBinding: 'page-emptied-session-deleted' });
      } else {
        emptiedTicks = 0;
      }
      if (neverSeenEmpty) {
        if (++neverSeenTicks >= 12) return __glmError('conversation-drift-during-wait', { url: location.href, currentCid: '', adoptBinding: 'own-user-message-missing' });
      } else {
        neverSeenTicks = 0;
      }
      if (typeof parseChatUrl === 'function') {
        const cidNow = parseChatUrl(location.href).cid;
        // P1-1（B 批）：强指纹匹配 = 规范化文本 length + 前 64 字符 + WebCrypto SHA-256 前 16 字节（32 hex）。
        const userMatch = async (node) => {
          if (!node) return 'missing';
          const raw = String(node.innerText || '').replace(/\s+/g, ' ').trim();
          if (!wantSha || raw.length !== wantLen || raw.slice(0, 64) !== wantPrefix) return 'mismatch';
          try {
            const c = globalThis.crypto;
            if (!c || !c.subtle) return 'mismatch';
            const d = await c.subtle.digest('SHA-256', new TextEncoder().encode(raw));
            const bytes = new Uint8Array(d).slice(0, 16);
            let hx = '';
            for (let i = 0; i < bytes.length; i++) hx += bytes[i].toString(16).padStart(2, '0');
            return hx === wantSha ? 'match' : 'mismatch';
          } catch { return 'mismatch'; }
        };
        // B-R3 P1：采纳判定与 evaluateCidAdoption 共用同一 cidAdoptStep 源码；等待分支可达（多 tick 等用户消息/回答），
        // 只有指纹不匹配或 cid 被外部改变才 drift。
        const inTransition = !!expectedCid && cidNow !== expectedCid;
        const inInitialBind = !expectedCid && !adoptedCid && !!cidNow;
        let match = '';
        if (allowCidAdopt && cidNow && (inTransition || inInitialBind)) {
          if (st.users === beforeUsers + 1) {
            match = await userMatch(st.userNodes ? st.userNodes[beforeUsers] : null);
          } else if (st.users > beforeUsers) {
            match = 'mismatch';
          } else {
            match = 'missing';
          }
        }
        // 0.11.6：等待中页面曾出现 cid（含新建会话首获的 cid）后 URL 变空（会话被删/回落首页）持续 3 tick → 判漂移，交上层 recover→conversation-deleted→rebind
        if (cidNow) lastSeenCid = cidNow;
        if (lastSeenCid && !cidNow) {
          if (++cidEmptyTicks >= 3) return __glmError('conversation-drift-during-wait', { url: location.href, currentCid: '', expectedCid: lastSeenCid, adoptBinding: 'page-lost-empty-cid' });
        } else {
          cidEmptyTicks = 0;
        }
        const dec = cidAdoptStep({ expectedCid, adoptedCid, cidNow, allowCidAdopt, beforeUsers, beforeAnswers, users: st.users, answersCount: st.answersCount, match });
        if (dec.action === 'drift') {
          return __glmError('conversation-drift-during-wait', { url: location.href, currentCid: cidNow, adoptBinding: dec.reason || '' });
        }
        if (dec.action === 'adopt') {
          if (expectedCid && cidNow !== expectedCid) expectedCid = '';
          adoptedCid = dec.adoptedCid;
          cidDriftTicks = 0;
        } else if (dec.action === 'wait' && allowCidAdopt && inTransition && dec.reason === 'awaiting-user-message') {
          // 0.11.3：轮换/发送后页面回落到草稿或空白 cid，且始终没有出现本任务用户消息 → 发送未落地（send-lost），
          // 不再拖到 hard drift + phantom cid 恢复；交调度器清失效 cid 重排重发。
          if (++cidDriftTicks > 6) return __glmError('send-lost-during-wait', { url: location.href, currentCid: cidNow, adoptBinding: 'no-user-message' });
        }
      }
      const snap = __glmReplySnapshot({ loggedIn: st.loggedIn, beforeUsers, beforeAnswers, users: st.users, answersCount: st.answersCount, generating: st.generating, stopped: st.stopped, buttonTexts: st.buttonTexts, text: st.text, pageState: '' });
      // 0.11.4 模型自动降级：GLM 网页返回“服务器被挤爆了，请稍后重试”等忙/限流文本时，立即以 model-busy 失败交上层计数降级（不计为正常回答）。
      if (/服务器被挤爆|请稍后重试|服务器繁忙|服务繁忙|当前使用人数过多|系统繁忙|overloaded|too many requests/i.test(String(st.errorText || '') + ' ' + String(st.text || ''))) {
        return __glmError('model-busy', { text: st.text, adoptedCid, page: snap });
      }
      if (st.login) return __glmError('login-required', { adoptedCid, page: snap });
      // 页面四类判定：正常消息数 / 多 1 条同摘要重复发送 / 额外非本任务消息→页面干扰
      if (st.users > beforeUsers + 1) {
        let extraSame = false;
        if (st.users === beforeUsers + 2 && promptFnv) {
          const extraNode = st.userNodes[beforeUsers + 1];
          const exNorm = extraNode ? __glmNorm(extraNode.innerText || '') : '';
          extraSame = !!extraNode && exNorm.length === promptLen && exNorm.slice(0, 64) === promptPrefix && __glmFp(extraNode.innerText || '') === promptFnv;
        }
        if (extraSame) duplicateSend = true;
        else return __glmError('page-user-interference', { phase: 'blocked_page-interference', adoptedCid, page: snap });
      }
      if (st.generating) { observedGenerating = true; stoppedStreak = 0; stoppedSince = 0; }
      if (st.text !== last) {
        if (last && st.text.length > last.length) observedGrowth = true;
        last = st.text;
        stableAt = Date.now();
        stoppedStreak = 0;
        stoppedSince = 0;
      }
      // 停止判定限定在本次新增助手消息（index >= beforeAnswers）；必须观察到生成或文本增长（或允许去抖确证的恢复等待中文本非空），连续 3 次且跨 >=2.5s。
      if (st.stopped && !st.generating && !st.isPlaceholder) {
        if (!stoppedStreak) stoppedSince = Date.now();
        stoppedStreak++;
        const stableFor = stableAt ? Date.now() - stableAt : 0;
        if (stoppedStreak >= 3 && Date.now() - stoppedSince >= 2500 && stableFor >= 2500) {
          const debounceOk = allowStoppedDebounce && !!String(st.text || '').trim();
          if (observedGenerating || observedGrowth || debounceOk) {
            return __glmError('answer-stopped-real', { phase: 'stopped', text: st.text, observedGenerating, observedGrowth, stoppedDebounce: debounceOk && !(observedGenerating || observedGrowth), adoptedCid, page: snap });
          }
          // 无生成/增长证据：answer-stopped-false-positive；继续等待，不判 stopped。
        }
      } else if (!st.stopped || st.generating || st.isPlaceholder) {
        if (stoppedStreak) { stoppedStreak = 0; stoppedSince = 0; }
      }
      const usersOk = st.users === beforeUsers + 1 || (duplicateSend && st.users === beforeUsers + 2);
      if (st.buttonPresent && !st.generating && usersOk && st.answersCount > beforeAnswers && st.target && st.text && !st.isPlaceholder && !st.stopped) {
        if (st.text === last && Date.now() - stableAt >= 3500) {
          return JSON.stringify({ ok: true, text: st.text, elapsedSec: Math.round((Date.now() - started) / 1000), adoptedCid, duplicateSend: !!duplicateSend, page: snap });
        }
      }
      await sleep(900);
    }
    const fin = __glmReadPage(beforeUsers, beforeAnswers);
    const snapFin = __glmReplySnapshot({ loggedIn: fin.loggedIn, beforeUsers, beforeAnswers, users: fin.users, answersCount: fin.answersCount, generating: fin.generating, stopped: fin.stopped, buttonTexts: fin.buttonTexts, text: fin.text, pageState: '' });
    const phase = fin.stopped ? 'stopped' : (fin.users <= beforeUsers ? 'send-lost' : (fin.answersCount <= beforeAnswers ? 'sent-no-reply' : 'generating'));
    return __glmError('reply-timeout', { text: last, adoptedCid, phase, page: snapFin });
  })()`;
  return expr;
}

export async function waitForReply(wsUrl, baseline = {}, timeoutSec = 600, expectedCid = '', opts = {}) {
  const allowStoppedDebounce = baseline.stoppedDebounce === true;
  const expr = buildWaitForReplyExpr({
    timeoutMs: Math.max(30, timeoutSec) * 1000,
    allowCidAdopt: !!(opts && opts.allowCidAdopt === true),
    bindingFp: String((opts && opts.sendBinding && opts.sendBinding.sentPromptFingerprint) || ''),
    beforeUsers: baseline.beforeUsers ?? baseline.userMsgBaseline ?? 0,
    beforeAnswers: baseline.beforeAnswers ?? baseline.assistantMsgBaseline ?? 0,
    expectedCid: String(expectedCid || ''),
    promptText: baseline.promptText || baseline.prompt || baseline.instruction || '',
    allowStoppedDebounce,
  });
  const wait = JSON.parse(await evaluate(wsUrl, expr, Math.max(60, timeoutSec) + 30));
  if (wait.ok) return wait;
  const msg = wait.error === 'login-required'
    ? '登录已失效：请告知用户本人在 Chrome 中重新登录 chatglm.cn 后再调用。'
    : (wait.error === 'conversation-drift-during-wait'
      ? '等待期间页面会话已漂移（' + (wait.currentCid || '空白/首页') + '），已停止等待；已发送内容无法撤回。'
      : (wait.error === 'send-lost-during-wait'
      ? '等待期间页面会话回落到未发送状态（无本任务用户消息）：发送未落地，交调度器重发'
      : (wait.error === 'page-user-interference'
        ? 'page-user-interference：页面出现非本任务的额外用户消息（本任务进入 blocked_page-interference），不删除消息、不自动重发'
        : (wait.error === 'model-busy'
        ? '模型繁忙（服务器被挤爆/请稍后重试）：触发模型自动降级/暂停'
        : (wait.error === 'answer-stopped-real'
          ? '回复已停止（阶段 stopped），不交付半截答案；保持同一任务恢复/重新生成'
          : '等待回复超时（阶段 ' + (wait.phase || 'unknown') + '，已收到部分文本）')))));
  const err = new Error(msg);
  if (wait.error === 'conversation-drift-during-wait') {
    err.code = 'conversation-drift-during-wait';
  } else {
    err.code = wait.error === 'reply-timeout' ? 'reply-timeout' : wait.error;
  }
  err.errorCode = err.code;
  err.adoptedCid = String(wait.adoptedCid || '');
  err.adoptBinding = String(wait.adoptBinding || '');
  err.phase = wait.phase || (wait.error === 'page-user-interference' ? 'blocked_page-interference' : (wait.error === 'login-required' ? 'blocked_login' : ''));
  err.page = wait.page || null;
  err.observedGenerating = !!wait.observedGenerating;
  err.observedGrowth = !!wait.observedGrowth;
  err.partialText = String(wait.text || '');
  err.recoverable = wait.error !== 'page-user-interference';
  throw err;
}

// 轻量只读探测（blocked 探测/恢复条件判定）：四类分类 + 页面快照，不修改页面、不占执行槽。
export async function probePageReply(wsUrl, { baseline = {}, expectedCid = '', promptText = '' } = {}) {
  const beforeUsers = Number(baseline.beforeUsers ?? baseline.userMsgBaseline ?? 0) || 0;
  const beforeAnswers = Number(baseline.beforeAnswers ?? baseline.assistantMsgBaseline ?? 0) || 0;
  const promptFp = promptText ? fnvPromptText(promptText) : '';
  const promptNorm = promptText ? normalizePromptForFp(promptText) : '';
  const expr = `(() => {
    ${URL_PARSE_SOURCE}
    ${ANSWER_EXTRACT_SOURCE}
    ${REPLY_WATCH_SOURCE}
    const beforeUsers = ${beforeUsers};
    const beforeAnswers = ${beforeAnswers};
    const expectedCid = ${jsString(String(expectedCid || ''))};
    const promptFp = ${jsString(promptFp)};
    const promptLen = ${Number(promptNorm.length)};
    const promptPrefix = ${jsString(promptNorm.slice(0, 64))};
    const st = __glmReadPage(beforeUsers, beforeAnswers);
    const snap = __glmReplySnapshot({ loggedIn: st.loggedIn, beforeUsers, beforeAnswers, users: st.users, answersCount: st.answersCount, generating: st.generating, stopped: st.stopped, buttonTexts: st.buttonTexts, text: st.text, pageState: '' });
    const pageCid = (typeof parseChatUrl === 'function') ? parseChatUrl(location.href).cid : '';
    let classification = 'normal';
    if (st.login) classification = 'login-required';
    else if (st.users > beforeUsers + 1) {
      let extraSame = false;
      if (st.users === beforeUsers + 2 && promptFp) {
        const extraNode = st.userNodes[beforeUsers + 1];
        const exNorm = extraNode ? __glmNorm(extraNode.innerText || '') : '';
        extraSame = !!extraNode && exNorm.length === promptLen && exNorm.slice(0, 64) === promptPrefix && __glmFp(extraNode.innerText || '') === promptFp;
      }
      classification = extraSame ? 'duplicate-send-detected' : 'page-user-interference';
    } else if (st.users <= beforeUsers) classification = 'send-lost';
    else if (st.stopped && !st.generating) classification = 'answer-stopped';
    else if (st.answersCount > beforeAnswers && st.text && !st.isPlaceholder && !st.generating) classification = 'answer-ready';
    return JSON.stringify({ ok: true, classification, cid: pageCid, drifted: !!(expectedCid && pageCid && pageCid !== expectedCid), users: st.users, answersCount: st.answersCount, generating: !!st.generating, stopped: !!st.stopped, text: st.text, page: snap });
  })()`;
  try {
    const r = JSON.parse(await evaluate(wsUrl, expr, 15));
    return r;
  } catch (e) {
    return { ok: false, errorCode: 'probe-failed', error: String((e && e.message) || e) };
  }
}

// 仅点击本次新增助手消息（index >= assistantMsgBaseline）的“重新回答”，严禁作用于历史回答。
export async function regenerateLastAnswer(wsUrl, baseline = {}, expectedCid = '') {
  const beforeAnswers = Number(baseline.beforeAnswers ?? baseline.assistantMsgBaseline ?? 0) || 0;
  const expr = `(() => {
    ${URL_PARSE_SOURCE}
    ${REPLY_WATCH_SOURCE}
    const expectedCid = ${jsString(String(expectedCid || ''))};
    if (typeof parseChatUrl === 'function' && expectedCid) {
      if (parseChatUrl(location.href).cid !== expectedCid) return JSON.stringify({ ok: false, error: 'conversation-drift', url: location.href });
    }
    const answers = [...document.querySelectorAll('.assistant-message-item')];
    const beforeAnswers = ${beforeAnswers};
    const targetIndex = answers.length - 1;
    if (targetIndex < beforeAnswers) return JSON.stringify({ ok: false, error: 'regenerate-unavailable', targetIndex, answersCount: answers.length, url: location.href });
    const target = answers[targetIndex];
    const btn = target ? [...target.querySelectorAll('button')].find((b) => /重新回答/.test(String(b.innerText || ''))) : null;
    if (!btn) return JSON.stringify({ ok: false, error: 'regenerate-unavailable', targetIndex, answersCount: answers.length, url: location.href });
    btn.click();
    return JSON.stringify({ ok: true, clicked: true, targetIndex, answersCount: answers.length, url: location.href });
  })()`;
  try { return JSON.parse(await evaluate(wsUrl, expr, 15)); }
  catch (e) { return { ok: false, error: 'regenerate-failed', errorText: String((e && e.message) || e) }; }
}

export async function pageSnapshot(wsUrl, baseline = {}) {
  const beforeUsers = Number(baseline.beforeUsers ?? baseline.userMsgBaseline ?? 0) || 0;
  const beforeAnswers = Number(baseline.beforeAnswers ?? baseline.assistantMsgBaseline ?? 0) || 0;
  const expr = `(() => {
    ${URL_PARSE_SOURCE}
    ${ANSWER_EXTRACT_SOURCE}
    ${REPLY_WATCH_SOURCE}
    const st = __glmReadPage(${beforeUsers}, ${beforeAnswers});
    return JSON.stringify(__glmReplySnapshot({ loggedIn: st.loggedIn, beforeUsers: ${beforeUsers}, beforeAnswers: ${beforeAnswers}, users: st.users, answersCount: st.answersCount, generating: st.generating, stopped: st.stopped, buttonTexts: st.buttonTexts, text: st.text, pageState: '' }));
  })()`;
  try { return JSON.parse(await evaluate(wsUrl, expr, 15)); } catch { return null; }
}

export async function sendPrompt(wsUrl, prompt, timeoutSec = 600, expectedCid = '', opts = {}) {
  if (typeof opts.onBeforeSubmit === 'function') await opts.onBeforeSubmit();
  const started = await startPrompt(wsUrl, prompt, expectedCid);
  if (!started.ok) {
    if (started.error === 'login-required') throw new Error('登录已失效：请告知用户本人在 Chrome 中重新登录 chatglm.cn 后再调用。');
    if (started.error === 'conversation-drift') throw new Error('页面会话已漂移，已拒绝发送：' + (started.currentCid || '空白/首页'));
    if (started.error === 'not-blank') throw new Error('页面不是空白新会话，已拒绝发送');
    throw new Error('发送失败：' + (started.error || '未知原因'));
  }
  if (typeof opts.onStarted === 'function') await opts.onStarted(started);
  const reply = typeof opts.waitReply === 'function'
    ? await opts.waitReply(wsUrl, started, timeoutSec, expectedCid)
    : await waitForReply(wsUrl, started, timeoutSec, expectedCid, opts);
  return { ...reply, startedUrl: started.url, beforeUsers: started.beforeUsers, beforeAnswers: started.beforeAnswers };
}

export async function uploadFiles(wsUrl, files) {
  const abs = files.map((f) => path.resolve(f));
  for (const f of abs) {
    if (!fs.existsSync(f)) throw new Error('文件不存在：' + f);
    const st = fs.statSync(f);
    if (!st.isFile()) throw new Error('不是文件：' + f);
    if (st.size > 20 * 1024 * 1024) throw new Error('文件超过 20MB：' + f);
  }

  return uploadFilesViaSequence(wsUrl, abs);
}

// 通过 PowerShell 命令序列完成上传（同一会话内 getDocument → querySelector → setFileInputFiles）
// 0.8.7：上传失败不是偶发噪声——先点“重试”，整轮仍失败则重新投递文件，最后才报错。
async function clearFailedUploads(wsUrl) {
  try {
    await evaluate(wsUrl, `(() => {
      const cards = [...document.querySelectorAll('.upload-card')];
      for (const c of cards) {
        if (!/上传失败/.test(c.innerText || '')) continue;
        const del = [...c.querySelectorAll('button, span, div, svg')]
          .find(el => /删除|close|remove|trash/i.test(String(el.getAttribute && el.getAttribute('aria-label') || '') + ' ' + String(el.className || '')));
        if (del && typeof del.click === 'function') del.click();
      }
      const input = document.querySelector('input.file-input');
      if (input) { try { input.value = ''; } catch { /* ignore */ } }
      return 'ok';
    })()`, 10);
  } catch { /* 清理失败不阻断主错误 */ }
}

// 0.10.1：上传适配器（把页面 DOM 能力注入 upload-pipeline 纯逻辑）。
function makeUploadAdapter(wsUrl, opts = {}) {
  const asJson = (raw) => {
    try { return typeof raw === 'string' ? JSON.parse(raw) : raw; } catch { return raw; }
  };
  return {
    now: typeof opts.now === 'function' ? opts.now : () => Date.now(),
    sleep: typeof opts.sleep === 'function' ? opts.sleep : ((ms) => new Promise((r) => setTimeout(r, ms))),
    onEvent: typeof opts.onEvent === 'function' ? opts.onEvent : () => {},
    async setFiles(paths) {
      const commands = [
        { method: 'DOM.getDocument', params: { depth: 0 } },
        { method: 'DOM.querySelector', params: { nodeId: '${prev.result.root.nodeId}', selector: 'input.file-input' } },
        { method: 'DOM.setFileInputFiles', params: { files: paths, nodeId: '${prev.result.nodeId}' } },
      ];
      const out = await runCommandsFile(wsUrl, commands, 30);
      const q = out[1];
      const set = out[2];
      if (q && q.error) throw new Error('找不到文件输入框：' + JSON.stringify(q.error));
      if (set && set.error) throw new Error('投递文件失败：' + JSON.stringify(set.error));
    },
    async readCards() {
      const raw = await evaluate(wsUrl, `(() => { const cardText = (c) => { const t = (c.innerText || '').replace(/\\s+/g, ' ').trim(); if (t) return t; const img = c.querySelector('img.upload-card__preview, img'); const alt = img && String((img.getAttribute && (img.getAttribute('alt') || img.getAttribute('title'))) || '').trim(); return alt ? alt + ' IMG' : ''; }; return [...document.querySelectorAll('.upload-card')].map(cardText).filter(Boolean); })()`, 15);
      const arr = asJson(raw);
      return Array.isArray(arr) ? arr : [];
    },
    // 0.11.4 止血热修：把清场后仍残留的旧卡片打上基线标记；本轮上传的读取/重试/删卡只认未标记的新卡。
    async markBaseline() {
      try {
        await evaluate(wsUrl, `(() => { const cards = [...document.querySelectorAll('.upload-card')]; for (const c of cards) { try { c.setAttribute('data-pg-baseline', '1'); } catch (e) {} } return cards.length; })()`, 15);
      } catch { /* best effort */ }
    },
    async readFreshCards() {
      const raw = await evaluate(wsUrl, `(() => { const cardText = (c) => { const t = (c.innerText || '').replace(/\\s+/g, ' ').trim(); if (t) return t; const img = c.querySelector('img.upload-card__preview, img'); const alt = img && String((img.getAttribute && (img.getAttribute('alt') || img.getAttribute('title'))) || '').trim(); return alt ? alt + ' IMG' : ''; }; return [...document.querySelectorAll('.upload-card')].filter(c => c.getAttribute('data-pg-baseline') !== '1').map(cardText).filter(Boolean); })()`, 15);
      const arr = asJson(raw);
      return Array.isArray(arr) ? arr : [];
    },
    async clickRetry(file) {
      const want = JSON.stringify({ base: String(file.base || '').slice(0, 48), full: String(file.base || '') });
      const raw = await evaluate(wsUrl, `(() => {
        const want = ${want};
        const cards = [...document.querySelectorAll('.upload-card')].filter(c => c.getAttribute('data-pg-baseline') !== '1');
        const norm = (s) => String(s || '').replace(/\\s+/g, ' ').trim().toLowerCase();
        const cardNorm = (c) => { const t = norm(c.innerText); if (t) return t; const img = c.querySelector('img.upload-card__preview, img'); const alt = img && String((img.getAttribute && (img.getAttribute('alt') || img.getAttribute('title'))) || '').trim(); return norm(alt); };
        const cand = cards.find(c => { const t = cardNorm(c); return t.includes(want.full) || (want.base.length >= 8 && t.includes(want.base)); });
        if (!cand) return 'no-card';
        const btn = [...cand.querySelectorAll('button, a, span, div')].find(el => /^重试$/.test(String(el.innerText || '').trim()) && (el.offsetWidth || el.offsetHeight))
          || [...cand.querySelectorAll('button, a, span, div')].find(el => /重试/.test(String(el.innerText || '').trim()));
        if (!btn) return 'no-button';
        btn.click();
        return 'clicked';
      })()`, 15);
      return String(asJson(raw)) === 'clicked';
    },
    async deleteCard(file) {
      const want = JSON.stringify({ base: String(file.base || '').slice(0, 48), full: String(file.base || ''), label: sizeLabel(file.size || 0) });
      const raw = await evaluate(wsUrl, `(() => {
        const want = ${want};
        const cards = [...document.querySelectorAll('.upload-card')].filter(c => c.getAttribute('data-pg-baseline') !== '1');
        const norm = (s) => String(s || '').replace(/\\s+/g, ' ').trim().toLowerCase();
        const cardNorm = (c) => { const t = norm(c.innerText); if (t) return t; const img = c.querySelector('img.upload-card__preview, img'); const alt = img && String((img.getAttribute && (img.getAttribute('alt') || img.getAttribute('title'))) || '').trim(); return norm(alt); };
        const cand = cards.find(c => { const t = cardNorm(c); return t.includes(want.full) || (want.base.length >= 8 && t.includes(want.base)); });
        if (!cand) return 'no-card';
        const clsOf = (el) => String((el.className && el.className.baseVal) || el.className || '');
        const del = [...cand.querySelectorAll('button, a, span, div, svg, i')].find(el => /删除|close|remove|trash/i.test(String((el.getAttribute && (el.getAttribute('aria-label') || el.getAttribute('title'))) || '') + ' ' + clsOf(el)));
        if (!del) return 'no-delete';
        del.click();
        return 'deleted';
      })()`, 15);
      return String(asJson(raw)) === 'deleted';
    },
    async clearAll() {
      // 0.11.4 止血热修：逐轮点击删除并等待 DOM 收敛（原先同步连点不等渲染，残留卡越积越多）。
      try {
        for (let round = 0; round < 30; round++) {
          const raw = await evaluate(wsUrl, `(() => {
            const cards = [...document.querySelectorAll('.upload-card')];
            if (!cards.length) return JSON.stringify({ left: 0, clicked: 0 });
            const clsOf = (el) => String((el.className && el.className.baseVal) || el.className || '');
            const cand = cards.find(c => [...c.querySelectorAll('button, a, span, div, svg, i')].some(el => /删除|close|remove|trash/i.test(String((el.getAttribute && (el.getAttribute('aria-label') || el.getAttribute('title'))) || '') + ' ' + clsOf(el))));
            if (!cand) return JSON.stringify({ left: cards.length, clicked: 0 });
            const del = [...cand.querySelectorAll('button, a, span, div, svg, i')].find(el => /删除|close|remove|trash/i.test(String((el.getAttribute && (el.getAttribute('aria-label') || el.getAttribute('title'))) || '') + ' ' + clsOf(el)));
            if (!del) return JSON.stringify({ left: cards.length, clicked: 0 });
            del.click();
            return JSON.stringify({ left: cards.length, clicked: 1 });
          })()`, 15);
          const info = asJson(raw) || {};
          if (!Number(info.clicked)) break;
          await new Promise((r) => setTimeout(r, 180));
          if (Number(info.left) <= 1) break;
        }
        await evaluate(wsUrl, `(() => { const input = document.querySelector('input.file-input'); if (input) { try { input.value = ''; } catch (e) {} } return true; })()`, 5);
        await new Promise((r) => setTimeout(r, 220));
      } catch { /* best effort */ }
    },
    async detectUploadWaf() {
      try {
        const raw = await evaluate(wsUrl, `(() => { try { const es = performance.getEntriesByType('resource') || []; return es.filter((e) => String(e.name || '').includes('chat_upload') && Number(e.responseStatus) === 405).slice(-10).map((e) => ({ url: String(e.name || '').split('?')[0].slice(0, 200), status: Number(e.responseStatus) || 0, at: Math.round(Number(e.startTime) || 0) })); } catch (err) { return []; } })()`, 5);
        const arr = asJson(raw);
        const hits = Array.isArray(arr) ? arr : [];
        return { waf405: hits.length > 0, hits };
      } catch { return { waf405: false, hits: [] }; }
    },
  };
}

export async function uploadFilesViaSequence(wsUrl, absFiles, opts = {}) {
  const list = normalizeUploadFiles(absFiles);
  for (const f of list) {
    if (!fs.existsSync(f.path)) throw new Error('文件不存在：' + f.path);
    const st = fs.statSync(f.path);
    if (!st.isFile()) throw new Error('不是文件：' + f.path);
    if (st.size > 20 * 1024 * 1024) throw new Error('文件超过 20MB：' + f.path);
  }
  await new Promise((r) => setTimeout(r, 800));
  const adapter = makeUploadAdapter(wsUrl, opts);
  // 0.10.2 R2：扩大资源计时缓冲并在每轮上传前清空旧条目，避免 chat_upload HTTP 405 证据被默认缓冲/上一轮残留淹没。
  try {
    await evaluate(wsUrl, `(() => { try { if (performance.setResourceTimingBufferSize) performance.setResourceTimingBufferSize(1000); if (performance.clearResourceTimings) performance.clearResourceTimings(); } catch (e) {} return true; })()`, 5);
  } catch { /* ignore */ }
  // 0.10.2 P1-3：clearBeforeStart=true 让流水线在首批投递前先 clearAll 清理复用页残留失败卡（含 200ms 等待）。
  const totalTimeoutSec = clampUploadTimeoutSec(opts.uploadTimeoutSec != null ? opts.uploadTimeoutSec : (opts.totalTimeoutSec != null ? opts.totalTimeoutSec : 600));
  const cards = await runUploadPipeline(list, adapter, {
    timeoutSec: Math.max(30, Number(opts.timeoutSec) || 900),
    totalTimeoutSec,
    onEvent: opts.onEvent,
    clearBeforeStart: true,
  });
  return cards;
}

export async function uploadAndAsk(wsUrl, files, instruction, timeoutSec = 900, beforeSend, expectedCid = '', opts = {}) {
  if (typeof beforeSend !== 'function') {
    throw new Error('uploadAndAsk 缺少发送前校验（beforeSend 必传）');
  }
  const before = await pageStatus({ wsUrl });
  if (modelTierOf(before.modelButton) < 0) await ensureModelTier(wsUrl, 0);
  const cards = await uploadFilesViaSequence(wsUrl, files.map((f) => path.resolve(f)), { timeoutSec, uploadTimeoutSec: opts.uploadTimeoutSec, onEvent: opts.onEvent });
  await beforeSend();
  const reply = await sendPrompt(wsUrl, instruction, timeoutSec, expectedCid, opts);
  return { text: reply.text, cards, elapsedSec: reply.elapsedSec, startedUrl: reply.startedUrl || '', adoptedCid: reply.adoptedCid || '' };
}
