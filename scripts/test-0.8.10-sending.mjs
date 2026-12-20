// 0.8.10-fixed：phase='sending' 落盘不变量 fixture（临时台账，不发送、不碰真实台账）。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { configureTaskStorage, createTask, mutateTasks, getTask, recoverInterruptedTasks } from './lib/task-store.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TMP = path.join(ROOT, 'output', 'tmp');
fs.mkdirSync(TMP, { recursive: true });
const FILE = path.join(TMP, 'test-sending-tasks.json');
try { fs.unlinkSync(FILE); } catch { /* ignore */ }
configureTaskStorage({ file: FILE, logFile: path.join(TMP, 'test-sending.log') });

let pass = 0;
let fail = 0;
const ok = (name, cond, extra = '') => {
  if (cond) { pass++; console.log('PASS', name); } else { fail++; console.log('FAIL', name, extra); }
};
const OLD = new Date(Date.now() - 120000).toISOString();
const make = async (agentId, phase) => {
  const t = await createTask({ agentId, kind: 'ask', version: '0.8.10-fixed', batch: 'fixture', prompt: 'fixture', status: 'running', phase });
  await mutateTasks((d) => { const x = d.tasks[t.taskId]; if (x) { x.heartbeatAt = OLD; x.startedAt = OLD; } });
  return t.taskId;
};

const claimed = await make('fixture-claimed', 'claimed');
const sending = await make('fixture-sending', 'sending');
// 0.10.2：sending 无 sendSubmitAt/sendBinding 属上传/发送前窗口（可安全重排）；本用例验证“已落盘正向提交标记”的保守 blocked 分支。
await mutateTasks((d) => { const x = d.tasks[sending]; if (x) x.sendSubmitAt = OLD; });
const recovered = await recoverInterruptedTasks();
const c = getTask(claimed);
const s = getTask(sending);
ok('pre-send-recovers-queued', c.status === 'queued' && c.reason === 'interrupted' && c.resumePhase === 'claimed', JSON.stringify({ status: c.status, reason: c.reason, resumePhase: c.resumePhase }));
ok('pre-send-resumable-once', c.status === 'queued' && !/sending|sent|generating/.test(String(c.resumePhase || '')), 'candidate for one resume');
ok('post-send-not-queued', s.status === 'blocked' && s.phase === 'blocked_runtime' && s.reason === 'resume-uncertain' && s.errorCode === 'resume-uncertain', JSON.stringify({ status: s.status, phase: s.phase, reason: s.reason, errorCode: s.errorCode }));
ok('post-send-no-resend', s.deliveryState !== 'available' && String(s.result || '') === '' && s.status !== 'timeout' && s.status !== 'failed', JSON.stringify({ delivery: s.deliveryState, result: s.result, status: s.status }));
ok('recover-lists-both', recovered.includes(claimed) && recovered.includes(sending), JSON.stringify(recovered));

console.log(JSON.stringify({ pass, fail }));
fs.writeFileSync(path.join(ROOT, 'output', 'sending-fixture-report.json'), JSON.stringify({ pass, fail, claimed: c, sending: s }, null, 2), 'utf8');
process.exit(fail ? 1 : 0);
