// 0.11.5 范围追加（v10）独立断言：A21 conversation-deleted 有界复核/登录排除/分类；A22 renameSession 自有弹窗清理且不自行 reload
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isConfirmedConversationDeleted } from './lib/agent-sessions.mjs';
import { classifyTaskFailure } from './lib/server-tools.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const HAS_DOCS = fs.existsSync(path.join(ROOT, 'docs'));
let pass = 0;
let fail = 0;
const ok = (name, cond, extra = '') => { if (cond) { pass++; console.log('PASS ' + name); } else { fail++; console.log('FAIL ' + name + (extra ? ' :: ' + String(extra).slice(0, 1200) : '')); } };

try {
  const blank = { sameHost: true, hasCid: false, loginVisible: false, ready: 'complete' };
  // A21：有界复核（3 次空白才判删除）
  ok('a21-three-blank-confirms-deleted', isConfirmedConversationDeleted([blank, blank, blank]) === true);
  ok('a21-less-than-three-not-confirmed', isConfirmedConversationDeleted([blank, blank]) === false && isConfirmedConversationDeleted([]) === false);
  // A21：瞬时空白（某次落回会话）→ 不判删除
  ok('a21-transient-blank-with-cid-not-deleted', isConfirmedConversationDeleted([blank, blank, { sameHost: true, hasCid: true, loginVisible: false, ready: 'complete' }]) === false);
  // A21：登录失效/登录弹窗 → 不判删除
  ok('a21-login-lost-not-deleted', isConfirmedConversationDeleted([blank, { sameHost: true, hasCid: false, loginVisible: true, ready: 'complete' }, blank]) === false);
  // A21：跳转中间态（loading）→ 不判删除
  ok('a21-loading-intermediate-not-deleted', isConfirmedConversationDeleted([blank, { sameHost: true, hasCid: false, loginVisible: false, ready: 'loading' }, blank]) === false);
  // A21：非 chatglm 域 → 不判删除
  ok('a21-foreign-host-not-deleted', isConfirmedConversationDeleted([blank, { sameHost: false, hasCid: false, loginVisible: false, ready: 'complete' }, blank]) === false);
  // A21：classifyTaskFailure → failed 不重发
  {
    const e = Object.assign(new Error('原会话已被删除或不存在'), { code: 'conversation-deleted' });
    const r = classifyTaskFailure(e, { phase: 'recover-wait', conversationId: 'cid-x' });
    ok('a21-classify-rebind', r && r.action === 'rebind' && r.errorCode === 'conversation-deleted' && r.recoveryAction === 'rebind' && /自动新建会话|改绑继续/.test(String(r.nextAction || '')), JSON.stringify(r));
  }
  // A21：缺字段/异常样本按“不删除”处理（安全方向）
  ok('a21-missing-fields-not-deleted', isConfirmedConversationDeleted([{}, {}, {}]) === false && isConfirmedConversationDeleted([null, null, null]) === false);
  // A21：改名链与 mark-done 不经过 conversation-deleted 分支（静态取证，替代原条件句）
  {
    const st = read('scripts/lib/server-tools.mjs');
    const ag = read('scripts/lib/agent-sessions.mjs');
    const md = read('scripts/mark-done.mjs');
    const autoStart = st.indexOf('export async function autoRenameSession');
    const autoEnd = st.indexOf('export function configureBackgroundRenameTest');
    const autoBody = autoStart >= 0 && autoEnd > autoStart ? st.slice(autoStart, autoEnd) : '';
    const trStart = st.indexOf('export async function processPendingTitleRepairs');
    const trEnd = st.indexOf('export async function patrolTasksAndSessions');
    const trBody = trStart >= 0 && trEnd > trStart ? st.slice(trStart, trEnd) : '';
    const noEnsure = (s) => !/ensureAgentPage\s*\(/.test(s) && !/recoverTaskPage\s*\(/.test(s);
    const nullIdx = ag.indexOf('if (!create) return null;');
    const goneIdx = ag.indexOf("gone.code = 'conversation-deleted'");
    ok('a21-rename-chain-not-through-ensureAgentPage',
      autoBody.length > 500 && noEnsure(autoBody) &&
      trBody.length > 500 && noEnsure(trBody) &&
      /ensureAgentPage\(agentId,\s*\{\s*create:\s*false,\s*readOnly:\s*true\s*\}\)/.test(md) &&
      nullIdx > 0 && goneIdx > nullIdx,
      JSON.stringify({ autoLen: autoBody.length, trLen: trBody.length, nullIdx, goneIdx }));
    const stSrc = read('scripts/lib/server-tools.mjs');
    ok('a21-callsites-no-finalize-conversation-deleted', !stSrc.includes("finalizeTask(task.taskId, 'failed', '', 'conversation-deleted'") && !stSrc.includes("finalizeTask(tid, 'failed', '', 'conversation-deleted'") && /action: 'rebind'/.test(stSrc) && /rebindTaskAfterConversationLost\(/.test(stSrc));
    if (HAS_DOCS) ok('a21-disposition-row4-unconditional', (() => { try { const d = read('docs/reviews/v0.11.5-hotfix/scope-addendum-0.11.5-v9.1.md'); return /确定结论（静态取证，无条件表述）：不经过 ensureAgentPage\/recoverTaskPage 的 conversation-deleted 分支/.test(d) && !/若 `ensureAgentPage` 只在任务发送前调用/.test(d); } catch { return false; } })());
  }
  // A21：静态接线（ensureAgentPage 使用纯函数判定 + 3 次复核 + 登录检测）
  {
    const ag = read('scripts/lib/agent-sessions.mjs');
    ok('a21-bounded-recheck-wired', /isConfirmedConversationDeleted\(samples\)/.test(ag) && /for \(let k = 0; k < 3; k\+\+\)/.test(ag) && /loginVisible/.test(ag) && /passport\|signin/.test(ag), 'ensureAgentPage recheck wiring missing');
    if (HAS_DOCS) ok('a21-callsite-disposition-table-exists', (() => { try { const d = read('docs/reviews/v0.11.5-hotfix/scope-addendum-0.11.5-v9.1.md'); return /全量调用点处置表/.test(d) && /mark-done/.test(d) && /patrol/.test(d) && /pending/.test(d) && /autoRenameSession/.test(d) && /recoverTaskPage/.test(d) && /不经过 ensureAgentPage/.test(d) && /静态取证/.test(d); } catch { return false; } })());
  }
  // A22：renameSession 切片——无 location.reload；finally 只在 renameVisible() 时清理、兜底仅移除 data-glm-owned 标记节点
  {
    const gp = read('scripts/lib/glm-page.mjs');
    const slice = gp.slice(gp.indexOf('export async function renameSession'), gp.indexOf('export async function readRenameTitleByCid'));
    ok('a22-renameSession-no-self-reload', slice.length > 0 && !/location\.reload\s*\(/.test(slice));
    ok('a22-owned-marker-click-time', slice.includes('const markNewOwnedModals = () =>') && slice.includes('preOwnedModals = new Set(') && slice.includes("setAttribute('data-glm-owned', '1')") && slice.includes("no-rename-input', ownedMarked") && (() => { const a = slice.indexOf('preOwnedModals = new Set('); const b = slice.indexOf('item.click()', a); if (a < 0 || b < 0) return false; return !/await/.test(slice.slice(a, b)); })());
    const fi = slice.lastIndexOf('} finally {');
    const after = fi >= 0 ? slice.slice(fi + '} finally {'.length) : '';
    const marker = '\n    }\n  })()' + String.fromCharCode(96);
    const endM = after.indexOf(marker);
    const finallyBody = endM >= 0 ? after.slice(0, endM) : '';
    ok('a22-finally-static-owned-condition',
      finallyBody.length > 0 &&
      !/modalOverlayOpen\s*\(/.test(finallyBody) &&
      !/closeAnyModal\s*\(/.test(finallyBody) &&
      !/hasField/.test(finallyBody) &&
      !/取消\|确定/.test(finallyBody) &&
      finallyBody.includes("querySelectorAll('[data-glm-owned=\"1\"]')") &&
      finallyBody.includes('closeOwnedRenameModal') &&
      /catch \(e\) \{ \/\* 抛错不中断兜底 \*\/ \}/.test(finallyBody) &&
      !finallyBody.includes('if (renameVisible())'),
      finallyBody.slice(0, 600));
    // 动态沙箱（vm 式 new Function 执行 finally 块体）：
    // 用例1：__glmRenameOwned=true、改名弹窗已关、页面另有带输入框的非自有弹窗 → 用户弹窗不被关闭/移除
    try {
      const fn = new Function('window', 'document', 'renameVisible', 'renameEl', 'closeOwnedRenameModal', 'markOwnedRenameModal',
        'return (async () => {' + finallyBody + '})();');
      const userModal = { id: 'user-modal', removed: false, remove() { this.removed = true; } };
      let closeOwnedCalls = 0;
      let markCalls = 0;
      const w1 = { __glmRenameOwned: true };
      const doc1 = {
        querySelectorAll(sel) {
          if (sel === '[data-glm-owned="1"]') return [];
          if (/el-overlay|el-dialog|dialog/.test(sel)) return [userModal];
          return [];
        },
      };
      await fn(w1, doc1, () => false, () => null, async () => { closeOwnedCalls++; }, () => { markCalls++; });
      ok('a22-user-modal-untouched-when-own-modal-closed',
        userModal.removed === false && closeOwnedCalls === 0 && markCalls === 0 && w1.__glmRenameOwned === false,
        JSON.stringify({ removed: userModal.removed, closeOwnedCalls, markCalls, owned: w1.__glmRenameOwned }));
      // 用例2：自有弹窗清不掉（renameVisible 仍真）→ 只移除带 data-glm-owned 标记的节点与仍可见的改名输入框
      const ownedEl = { id: 'owned-dialog', removed: false, remove() { this.removed = true; } };
      const leftTa = { id: 'owned-ta', removed: false, remove() { this.removed = true; } };
      const w2 = { __glmRenameOwned: true };
      const doc2 = { querySelectorAll(sel) { return sel === '[data-glm-owned="1"]' ? [ownedEl] : []; } };
      let mark2 = 0;
      await fn(w2, doc2, () => true, () => leftTa, async () => {}, () => { mark2++; });
      ok('a22-fallback-removes-only-owned-marked-nodes',
        ownedEl.removed === true && leftTa.removed === true && w2.__glmRenameOwned === true,
        JSON.stringify({ owned: ownedEl.removed, ta: leftTa.removed }));
    } catch (e) {
      ok('a22-finally-sandbox-runs', false, String((e && e.message) || e));
    }
    // 动态沙箱 用例3：no-rename-input（renameEl()===null）但点击后出现自有遮罩 → 遮罩被移除（cleanup 不再以 renameVisible 为前提）
    try {
      const fn2 = new Function('window', 'document', 'renameEl', 'closeOwnedRenameModal', 'renameVisible',
        'return (async () => {' + finallyBody + '})();');
      const ownedA = { removed: false, remove() { this.removed = true; } };
      const w3 = { __glmRenameOwned: true };
      const doc3 = { querySelectorAll() { return [ownedA]; } };
      let closeCalls = 0;
      await fn2(w3, doc3, () => null, async () => { closeCalls++; }, () => false);
      ok('a22-no-rename-input-owned-cleared', ownedA.removed === true && closeCalls === 1 && w3.__glmRenameOwned === false, JSON.stringify({ removed: ownedA.removed, closeCalls, owned: w3.__glmRenameOwned }));
      // 动态沙箱 用例4：closeOwnedRenameModal 抛错 → 兜底仍移除带标记节点
      const ownedB = { removed: false, remove() { this.removed = true; } };
      const w4 = { __glmRenameOwned: true };
      const doc4 = { querySelectorAll() { return [ownedB]; } };
      let threw = false;
      await fn2(w4, doc4, () => null, async () => { threw = true; throw new Error('close-boom'); }, () => false);
      ok('a22-close-throws-fallback-removes-marked', threw === true && ownedB.removed === true && w4.__glmRenameOwned === false, JSON.stringify({ threw, removed: ownedB.removed }));
    } catch (e) {
      ok('a22-finally-sandbox2-runs', false, String((e && e.message) || e));
    }
    ok('a22-reload-owned-by-r4r2', read('scripts/lib/server-tools.mjs').includes('consumeReload') && /renameWithRefreshVerify/.test(read('scripts/lib/server-tools.mjs')));
  }
  // 文档升版：spec 含 A21/A22 与 v10（仅源树有 docs 时校验）
  if (HAS_DOCS) {
    const spec = read('docs/reviews/v0.11.5-hotfix/spec.md');
    ok('v10-docs-spec-has-A21-A22', /^\| A21 \|/m.test(spec) && /^\| A22 \|/m.test(spec) && /规格版本：\*\*v10\*\*/.test(spec), 'spec v10/A21/A22 missing');
    const tasks = read('docs/reviews/v0.11.5-hotfix/tasks.md');
    ok('v10-docs-tasks-has-T07c', /任务版本：\*\*v10\*\*/.test(tasks) && /\| T-07c \|/.test(tasks));
  }
} finally {
  console.log(JSON.stringify({ pass, fail }));
}
process.exit(fail ? 1 : 0);
