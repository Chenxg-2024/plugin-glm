// 冒烟测试：--status / --new / --ask <prompt> / --review <file...> --instruction <text>
import { pageStatus, ensureLoggedIn, ensureDeepModel, newChat, sendPrompt, uploadAndAsk } from './lib/glm-page.mjs';
import { waitForChatPage } from './lib/cdp.mjs';
import { resolveProfile } from './lib/profile.mjs';

function out(obj) {
  process.stdout.write(JSON.stringify(obj, null, 2) + '\n');
}

const args = process.argv.slice(2);
const page = await waitForChatPage({ timeoutSec: 15 });
const ws = page.webSocketDebuggerUrl;

if (args.includes('--status') || args.length === 0) {
  const status = await pageStatus({ wsUrl: ws, withBody: args.includes('--body') });
  const profile = resolveProfile();
  out({
    ...status,
    profileDir: profile.profileDir,
    profileSource: profile.source,
    profileResolvedFrom: profile.resolvedFrom,
  });
  process.exitCode = 0;
} else if (args.includes('--new')) {
  await ensureLoggedIn(ws);
  const r = await newChat(ws);
  await ensureDeepModel(ws);
  out({ created: r.clicked, url: r.url, status: await pageStatus({ wsUrl: ws }) });
} else if (args.includes('--ask')) {
  const i = args.indexOf('--ask');
  const prompt = args.slice(i + 1).join(' ').trim();
  if (!prompt) throw new Error('缺少提示词');
  await ensureLoggedIn(ws);
  await ensureDeepModel(ws);
  const reply = await sendPrompt(ws, prompt, 600);
  out({ ok: true, text: reply.text, elapsedSec: reply.elapsedSec });
} else if (args.includes('--review')) {
  const i = args.indexOf('--review');
  const j = args.indexOf('--instruction');
  const files = args.slice(i + 1, j > i ? j : undefined).filter((x) => !x.startsWith('--'));
  const instruction = j >= 0 ? args.slice(j + 1).join(' ').trim() : '请审核附件内容并给出结论。';
  if (!files.length) throw new Error('缺少文件路径');
  await ensureLoggedIn(ws);
  await ensureDeepModel(ws);
  const r = await uploadAndAsk(ws, files, instruction, 900, async () => { /* smoke 不走 MCP 护栏 */ });
  out({ ok: true, text: r.text, cards: r.cards, elapsedSec: r.elapsedSec });
} else {
  out({ ok: false, error: '未知参数；可用：--status --new --ask --review' });
  process.exitCode = 2;
}
