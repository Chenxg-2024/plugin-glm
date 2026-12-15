import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { configureTabStorage, adoptStartupPage, readTabs, readMeta, tabsFilePath } from './lib/tab-registry.mjs';
import { listPages } from './lib/chrome-provider.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TMP = fs.mkdtempSync(path.join(ROOT, 'output', 'tmp', 'test-adopt-'));
configureTabStorage({ file: path.join(TMP, 'tabs.json'), noLock: true });
const pages = await listPages(9024);
const ntp = pages.find((p) => /^chrome:\/\/newtab|^about:blank/i.test(p.url || ''));
if (!ntp) { console.log('SKIP no-ntp-page'); process.exitCode = 0; }
else {
  const r1 = await adoptStartupPage(9991, [ntp.id]);
  const t = readTabs().tabs[ntp.id];
  const meta = readMeta();
  const r2 = await adoptStartupPage(9991, [ntp.id]);
  const ok = r1.adopted === 1 && t && t.source === 'startup' && meta.adoptedGeneration === 9991 && r2.adopted === 0 && r2.done === true;
  console.log(JSON.stringify({ ok, r1, r2, tab: t, meta, target: ntp.id }));
  process.exitCode = ok ? 0 : 1;
}
try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ }
