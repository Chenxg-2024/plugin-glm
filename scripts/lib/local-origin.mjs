// 0.8.10-fixed S2：HTTP MCP 本地请求校验（Host/Origin）。
// 允许集合最小化：127.0.0.1 / localhost，端口缺省视作 9030；不支持反向代理/自定义域名。
const LOCAL_HOSTNAMES = ['127.0.0.1', 'localhost'];

export function normalizeHostHeader(host) {
  return String(host == null ? '' : host).trim().toLowerCase();
}

export function isAllowedHost(host, port = 9030) {
  const h = normalizeHostHeader(host);
  if (!h) return false;
  const p = Number(port) || 9030;
  return LOCAL_HOSTNAMES.some((name) => h === name || h === `${name}:${p}`);
}

export function isAllowedOrigin(origin, port = 9030) {
  // Node/CLI/stdio 客户端不带 Origin；浏览器跨源请求会带 Origin；空串视同缺省。
  if (origin === undefined || origin === null || origin === '') return true;
  const o = String(origin).trim().toLowerCase();
  const p = Number(port) || 9030;
  return LOCAL_HOSTNAMES.some((name) => o === `http://${name}:${p}`);
}

export function checkLocalRequest(req, port = 9030) {
  const headers = (req && req.headers) || {};
  if (!isAllowedHost(headers.host, port)) return { ok: false, error: 'forbidden-host' };
  if (headers.origin !== undefined && !isAllowedOrigin(headers.origin, port)) return { ok: false, error: 'forbidden-origin' };
  return { ok: true };
}
