// 0.8.10-fixed P1/P2 静态回归：只做源码锚定与纯函数断言，不需要 Chrome。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { repairTaskInput } from './lib/task-repair.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const has = (text, re) => re.test(text);
let pass = 0;
let fail = 0;
const ok = (name, cond, extra = '') => {
  if (cond) { pass++; console.log('PASS', name); } else { fail++; console.log('FAIL', name, extra); }
};

const srv = read('scripts/lib/server-tools.mjs');
const sch = read('scripts/scheduler.mjs');
const store = read('scripts/lib/task-store.mjs');
const repairSrc = read('scripts/lib/task-repair.mjs');
const agentLockSrc = read('scripts/lib/agent-sessions.mjs');
const tabLockSrc = read('scripts/lib/tab-registry.mjs');
const page = read('scripts/lib/glm-page.mjs');
const httpSrv = read('scripts/glm-mcp-server.mjs');
const pkg = JSON.parse(read('package.json'));

ok('p1-1-import-closeManagedTab', /closeManagedTab,\s*\n/.test(srv), 'agent-sessions import');
ok('p1-1-safe-helper', /async function closeManagedTabSafely/.test(srv) && !/try \{ await closeManagedTab\(/.test(srv), 'helper + no raw try');
ok('p1-2-scheduler-dedup', /dedup:\s*false/.test(sch) && /reason:\s*'retry'/.test(sch), 'scheduler retry args');
ok('p1-2-resume-filter', /t\.reason === 'retry'/.test(srv) && /t\.reason === 'queue-wait'/.test(srv), 'resume filter');
ok('p1-sending-before-send', /async function markTaskSending/.test(srv) && /await markTaskSending\(args\.taskId, await ensureNotGenerating\([^)]*\)\);\s*\n\s*(?:await ensureModelReadyForSend\([^\n]*\n\s*)?(?:await updateTask\(args\.taskId, \{ sendSubmitAt:[^\n]*\n\s*)?const started = await startPrompt/.test(srv) && /await markTaskSending\(selfTask\.taskId, await ensureNotGenerating\([^)]*\)\)/.test(srv), 'sending before send');
ok('p1-sending-fail-closed', /sending-persist-failed/.test(srv) && /userMsgBaseline/.test(srv) && /assistantMsgBaseline/.test(srv) && /generating-unknown/.test(srv) && /buttonPresent === false/.test(srv), 'sending persist fail-closed + baseline + probe fail-closed');
ok('p2-12-half-block', /answer-stopped/.test(page) && /state\.stopped/.test(srv) && /assistantMsgBaseline/.test(srv) && /stopped:/.test(srv), 'stopped-half blocked + assistant baseline');
ok('p1-sync-heartbeat', /LOCAL_TASKS\.add\(syncTask\.taskId\)/.test(srv) && /startTaskHeartbeat\(syncTask\.taskId\)/.test(srv) && /LOCAL_TASKS\.delete\(syncTask\.taskId\)/.test(srv), 'sync heartbeat + LOCAL_TASKS');
ok('p2-1-retry-resume-idempotent', /st === 'queued' && String\(t\.reason \|\| ''\) === 'retry'/.test(srv), 'retry resume idempotent');
ok('p2-1-resume-reason', /launchRecordedTask\(t\)/.test(srv) && /oldEnough \|\| t\.reason === 'interrupted'/.test(srv), 'resume launches recorded task (same taskId)');
ok('p2-1-queue-reason', /retryTaskId: syncTask\.taskId, attempt: syncTask\.attempt, reason: 'queue-wait'/.test(srv), 'queueAsync persists queue-wait');
ok('p3-assert-title-5', /match\(\/\^\(M\|A\|T\)-\\d\{4,5\}\$\/\)/.test(srv), 'assertSessionTitle 4-5');
ok('p1-3-review-text', /reviewMode: 'text'/.test(srv), 'review text branch');
ok('p1-3-self-text', /if \(hasFiles\)/.test(srv) && /const reply = await waitForReply/.test(srv), 'self-review text branch');
ok('p2-1-policy', /versionPolicy \|\| readConfig\(\)\.sessionPolicy/.test(srv) && /policy === 'strict' \|\| policy === 'reject'/.test(srv), 'policy');
ok('p2-2-budget-signature', /export function assertDeliveryBudget\(text, field\)/.test(srv) && /assertDeliveryBudget\(assertTextOnly\(args\.instruction, 'instruction'\), 'instruction'\)/.test(srv), 'budget');
ok('p2-4-test-tmp', /mkdirSync\(path\.join\(ROOT, 'output', 'tmp'\)/.test(read('scripts/test-0.8.10-repair.mjs')), 'mkdir');
ok('p2-5-test-entry', !/test-mcp\.mjs/.test(JSON.stringify(pkg.scripts)) && (/test-0\.8\.10-repair/.test(JSON.stringify(pkg.scripts)) || (/test-0\.8\.10-repair\.mjs/.test(read('scripts/run-tests.mjs')) && /run-tests\.mjs/.test(JSON.stringify(pkg.scripts)))), 'package test');
ok('p2-6-status-borrow', /page = list\.find\(\(t\) => t\.type === 'page'/.test(srv), 'borrow page');
ok('p2-7-fileExists', /fs\.statSync\(abs\)\.isFile\(\)/.test(srv) && /ok = !!fileExists\(p\)/.test(repairSrc), 'ROOT fileExists');
ok('p2-8-cache', /normalizeTaskStatus\(out\.status\) === 'done'[\s\S]{0,80}putResult\(out\)/.test(store), 'cache hook done-only');
ok('p2-10-self-complete', /completeTaskWithChainGuard\(selfTask\.taskId/.test(srv) && /deliveryState = 'expired'/.test(store), 'self/recover delivery');
ok('p2-11-sessions-fields', /targetAlive:/.test(srv) && /managedTabs:/.test(srv), 'sessions fields');

// S2/C2 回归守卫
const gatePos = httpSrv.indexOf('checkLocalRequest(req, PORT)');
const healthPos = httpSrv.indexOf("req.url === '/health'");
ok('s2-http-gate', /import \{ checkLocalRequest \} from '\.\/lib\/local-origin\.mjs'/.test(httpSrv) && gatePos > 0 && healthPos > gatePos, 'checkLocalRequest before /health');
const walkJs = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => e.isDirectory() ? walkJs(path.join(dir, e.name)) : (/\.(mjs|js)$/.test(e.name) ? [path.join(dir, e.name)] : []));
const corsNeedle = ['Access-Control-', 'Allow-'].join('');
const corsHits = walkJs(path.join(ROOT, 'scripts')).filter((f) => fs.readFileSync(f, 'utf8').includes(corsNeedle));
ok('s2-no-cors', corsHits.length === 0, corsHits.join(','));
ok('s2-local-origin-exists', fs.existsSync(path.join(ROOT, 'scripts', 'lib', 'local-origin.mjs')), 'local-origin.mjs');
const recStart = srv.indexOf('export async function reconcileTaskDelivery');
const recEnd = srv.indexOf('export async function markTaskDelivered');
const recSlice = recStart >= 0 && recEnd > recStart ? srv.slice(recStart, recEnd) : '';
ok('c2-no-watchdog-resend', recSlice.length > 0 && !/startPrompt/.test(recSlice) && !/resumeAttempts/.test(recSlice) && /markTaskRetry\(/.test(recSlice) && /recover-wait|retrying/.test(recSlice), 'reconcile no startPrompt; recoverable retry/recover-wait (0.10.1)');
const recovStart = store.indexOf('export async function recoverInterruptedTasks');
const recovEnd = store.indexOf('export async function reconcileOrphansAtStart');
const recovSlice = recovStart >= 0 && recovEnd > recovStart ? store.slice(recovStart, recovEnd) : '';
ok('c2-retrying-recovered', recovSlice.includes('resumePhase') && recovSlice.includes("phase === 'retrying'") && recovSlice.includes('blocked_runtime') && !/finalizeTask\([^)]*'timeout'/.test(recovSlice), 'recoverInterruptedTasks keeps retrying/blocked, no terminal kill');
ok('n2-locks-unified', /from '\.\/file-lock\.mjs'/.test(store) && /from '\.\/file-lock\.mjs'/.test(agentLockSrc) && /from '\.\/file-lock\.mjs'/.test(tabLockSrc) && /acquireFileLock\(/.test(store) && /acquireFileLock\(/.test(agentLockSrc) && /acquireFileLock\(/.test(tabLockSrc), 'tasks/agents/tabs use file-lock');
ok('n2-no-old-lock-unlink', !/fs\.unlinkSync\(lock\)/.test(agentLockSrc) && !/fs\.unlinkSync\(lock\)/.test(tabLockSrc) && !/fs\.unlinkSync\(lf\)/.test(store), 'old unlink lock removed');

const r = repairTaskInput({ name: 'glm_review', agentId: 'a1', serverVersion: '0.8.10', args: { instruction: '评审', files: ['does-not-exist.txt'] }, fileExists: () => false });
ok('repair-review-as-text', r.ok === true && r.args.files.length === 0 && r.repairs.some((x) => x.action === 'review-as-text'), JSON.stringify(r.repairs));

console.log(JSON.stringify({ pass, fail }));
process.exit(fail ? 1 : 0);
