// P3-6：编号 4/5 位边界、标题解析不截断、M 号分配查重。
import { parseSessionTitle, buildDoneTitle } from './lib/glm-page.mjs';
import { buildSessionTitle } from './lib/server-tools.mjs';
import { formatCode, takeMissionCode } from './lib/agent-sessions.mjs';

let pass = 0;
let fail = 0;
const ok = (name, cond, extra = '') => {
  if (cond) { pass++; console.log('PASS', name); } else { fail++; console.log('FAIL', name, extra); }
};

const cases = [
  ['M-9999 a', 'M-9999', 'a', false],
  ['M-10000 b', 'M-10000', 'b', false],
  ['M-10001 c', 'M-10001', 'c', false],
  ['M-00012 d', 'M-00012', 'd', false],
  ['M-0001 2x', 'M-0001', '2x', false],
  ['Done-M-10000 e', 'M-10000', 'e', true],
  ['【Done-#0124】f', '0124', 'f', true],
  ['T-12345 g', 'T-12345', 'g', false],
];
for (const [raw, code, body, done] of cases) {
  const got = parseSessionTitle(raw);
  ok('parse:' + raw, got.code === code && got.body === body && got.done === done, JSON.stringify(got));
}

ok('format:9999', formatCode(9999) === '9999', formatCode(9999));
ok('format:10000', formatCode(10000) === '10000', formatCode(10000));
ok('format:10001', formatCode(10001) === '10001', formatCode(10001));

const data = { sessionCodeNext: 1, agents: { a: { code: 'M-0001' }, b: { code: '0001' } } };
const code = takeMissionCode(data);
ok('mission:dedupe', code === 'M-0002' && data.sessionCodeNext === 3, JSON.stringify({ code, next: data.sessionCodeNext }));

const done5 = buildDoneTitle('M-10000', 'x');
const parsedDone5 = parseSessionTitle(done5);
ok('roundtrip:done-5', done5 === 'Done-M-10000 x' && parsedDone5.done && parsedDone5.code === 'M-10000' && parsedDone5.body === 'x', done5 + ' => ' + JSON.stringify(parsedDone5));
const session5 = buildSessionTitle('M-10000', 'x');
ok('roundtrip:session-5', session5 === 'M-10000 x', session5);
const session1 = buildSessionTitle('M-0001', 'Done-M-0001 y');
ok('roundtrip:strip-done', session1 === 'M-0001 y', session1);

console.log(JSON.stringify({ pass, fail }));
process.exit(fail ? 1 : 0);
