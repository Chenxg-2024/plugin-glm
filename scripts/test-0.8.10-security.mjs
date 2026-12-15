// S2 回归：HTTP MCP Host/Origin 本地校验纯函数测试（不需要服务在线）。
import { isAllowedHost, isAllowedOrigin, checkLocalRequest } from './lib/local-origin.mjs';

let pass = 0;
let fail = 0;
const ok = (name, cond, extra = '') => { if (cond) { pass++; console.log('PASS', name); } else { fail++; console.log('FAIL', name, extra); } };

const goodHosts = ['127.0.0.1:9030', 'localhost:9030', '127.0.0.1', 'localhost', 'LOCALHOST:9030'];
const badHosts = ['evil.example', '127.0.0.1.evil.com:9030', 'localhost.evil.com:9030', 'localhost:3000', '127.0.0.1:80', '', '0.0.0.0:9030', '[::1]:9030', '127.0.0.1:9030@evil.com'];
for (const h of goodHosts) ok('host-allow:' + h, isAllowedHost(h));
for (const h of badHosts) ok('host-reject:' + (h || '<empty>'), !isAllowedHost(h));

const goodOrigins = [undefined, null, '', 'http://127.0.0.1:9030', 'http://localhost:9030', 'HTTP://LOCALHOST:9030'];
const badOrigins = ['http://localhost:3000', 'http://127.0.0.1', 'http://localhost', 'https://127.0.0.1:9030', 'http://evil.example:9030', 'null', 'http://127.0.0.1:90301', 'http://localhost:9030.evil.com'];
for (const o of goodOrigins) ok('origin-allow:' + String(o), isAllowedOrigin(o));
for (const o of badOrigins) ok('origin-reject:' + o, !isAllowedOrigin(o));

ok('req-good-local', checkLocalRequest({ headers: { host: '127.0.0.1:9030' } }).ok);
ok('req-good-origin', checkLocalRequest({ headers: { host: 'localhost:9030', origin: 'http://localhost:9030' } }).ok);
ok('req-bad-host', (() => { const r = checkLocalRequest({ headers: { host: 'evil.example', origin: 'http://evil.example:9030' } }); return !r.ok && r.error === 'forbidden-host'; })());
ok('req-bad-origin', (() => { const r = checkLocalRequest({ headers: { host: '127.0.0.1:9030', origin: 'http://localhost:3000' } }); return !r.ok && r.error === 'forbidden-origin'; })());
ok('req-null-origin', (() => { const r = checkLocalRequest({ headers: { host: '127.0.0.1:9030', origin: 'null' } }); return !r.ok && r.error === 'forbidden-origin'; })());

console.log(JSON.stringify({ pass, fail }));
process.exit(fail ? 1 : 0);
