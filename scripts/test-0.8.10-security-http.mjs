// S2 实机 HTTP 探测（9030 未监听时 SKIP，退出 0；不进 npm test）。
// 用法：先停旧服务→新代码起服务→node scripts/test-0.8.10-security-http.mjs
import http from 'node:http';

const PORT = 9030;
let pass = 0;
let fail = 0;
const ok = (name, cond, extra = '') => { if (cond) { pass++; console.log('PASS', name); } else { fail++; console.log('FAIL', name, extra); } };

function request({ method = 'GET', path = '/', headers = {}, body = '' }) {
  return new Promise((resolve) => {
    const req = http.request({ host: '127.0.0.1', port: PORT, method, path, headers: { Host: `127.0.0.1:${PORT}`, ...headers } }, (res) => {
      let data = '';
      res.on('data', (c) => { data += c; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: data }));
    });
    req.on('error', (e) => resolve({ error: String((e && e.message) || e) }));
    req.setTimeout(5000, () => { req.destroy(new Error('timeout')); });
    if (body) req.write(body);
    req.end();
  });
}

const probe = await request({ path: '/health' });
if (probe.error) {
  console.log('SKIP service not listening on 9030: ' + probe.error);
  process.exit(0);
}
ok('local-health-200', probe.status === 200 && probe.headers['access-control-allow-origin'] === undefined, JSON.stringify({ status: probe.status }));

for (const [name, opts] of [
  ['bad-host-health', { path: '/health', headers: { Host: 'evil.example' } }],
  ['bad-host-get-mcp', { path: '/mcp', headers: { Host: 'evil.example' } }],
  ['bad-host-post-mcp', { method: 'POST', path: '/mcp', headers: { Host: 'evil.example', 'Content-Type': 'application/json' }, body: '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}' }],
  ['bad-host-404', { path: '/nope', headers: { Host: 'evil.example' } }],
  ['bad-origin-post', { method: 'POST', path: '/mcp', headers: { Origin: 'http://evil.example', 'Content-Type': 'application/json' }, body: '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}' }],
  ['null-origin-post', { method: 'POST', path: '/mcp', headers: { Origin: 'null', 'Content-Type': 'application/json' }, body: '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}' }],
  ['other-port-origin-post', { method: 'POST', path: '/mcp', headers: { Origin: 'http://localhost:3000', 'Content-Type': 'application/json' }, body: '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}' }],
  ['options-bad-origin', { method: 'OPTIONS', path: '/mcp', headers: { Origin: 'http://evil.example' } }],
]) {
  const r = await request(opts);
  const bodyOk = name === 'bad-host-get-mcp' ? (String(r.body || '').length > 0 || r.status === 403) : true;
  ok(name, r.status === 403 && bodyOk, JSON.stringify({ status: r.status, ctype: r.headers && r.headers['content-type'], body: String(r.body || '').slice(0, 80) }));
  if (name === 'bad-host-get-mcp') ok('bad-host-get-mcp-no-sse', String((r.headers && r.headers['content-type']) || '').indexOf('text/event-stream') < 0, String(r.headers && r.headers['content-type']));
}

console.log(JSON.stringify({ pass, fail }));
process.exit(fail ? 1 : 0);
