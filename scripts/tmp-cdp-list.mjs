import { probeCdp, listPages } from './lib/chrome-provider.mjs';
const v = await probeCdp(9024, 3000);
console.log('cdp ok', v.ok);
if (v.ok) {
  const pages = await listPages(9024).catch(() => []);
  for (const p of pages) console.log(p.type, p.id, String(p.url || '').slice(0, 140), String(p.title || '').slice(0, 40));
}
