// plugin-glm 失败整改知识库（0.10.2）：识别平台/内容类失败并给出结构化整改指引。
// 0.10.2 R1 修订：整改方向中性化（不提供绕过平台 WAF 的写法）；规则加载失败记日志并由 /health.kb 暴露；
// 整文件跨行扫描、按 sha256/mtime 缓存、异步读用于受理前预检；运行期扫描 task.files（含 path）。
import fs from 'node:fs';
import path from 'node:path';

export const RECTIFICATION_KB = [
  {
    id: 'upload-waf-chr-concat',
    title: '附件上传被 GLM 平台 WAF 拦截（chr 拼接特征）',
    errorCode: 'invalid-files',
    reasonCode: 'platform-waf-blocked',
    platform: 'aliyun-waf',
    cause: 'GLM 上传接口前置 Aliyun WAF 对上传内容返回 HTTP 405（拦截页 HTML，非 GLM API JSON）；实测文件内容中出现“两个 chr(数字) 直接用半角加号相连”的模式即触发，与文件名/大小/批处理无关。',
    direction: '按以下合规改法修改附件源文件（任选其一，保持语义一致）：① 直接用字符字面量/常量表达目标字符集合，例如 Python 中把逐字符拼接引号的表达式改写为 s.strip("\\"\'")，或定义常量 _QUOTE_CHARS = "\\"\'" 后复用；② 若该表达式仅用于日志/说明/文档，改写为描述性文本或伪代码。禁止通过插入空串、拆分 chr 拼写、编码混淆等方式绕过平台安全规则，也不得将真实攻击载荷改写后提交。修改后重新生成附件并重算 sha256/大小。',
    compliantRewrites: [
      'Python 直接字面量：s.strip("\\"\'")',
      '常量写法：_QUOTE_CHARS = "\\"\'"；后续使用 s.strip(_QUOTE_CHARS)',
      '仅日志/说明/文档用途：改写为描述性文本或伪代码，不再保留运行期 chr 拼接表达式',
    ],
    nextSteps: [
      '1) 核对错误码与位置：预检为 invalid-files（reasonCode=platform-waf-blocked），运行期为 blocked_runtime/platform-waf-blocked；查看 failedFiles 与 files[].matches[].line 得到需修改的文件与行号。',
      '2) 修改附件源：按 compliantRewrites 把命中行改为合规的字符字面量/常量写法（如 s.strip("\\"\'")）或描述性文本，保持业务语义一致；不要插入空串/拆分 chr/编码混淆绕过 WAF，也不要改写真实攻击载荷。',
      '3) 重算清单：重新生成受影响附件并更新 sha256 与大小，提交整改说明（旧→新 sha256、文件、行号、替换写法）。',
      '4) 重新委托：用整改后的附件重新提交 glm_review / glm_self_review / glm_ask；预检命中 0 后插件会自动上传→发送。',
      '5) 复验闭环：upload.done=total → sending/sent → waiting-answer → done 且结果非空即完成；若仍返回 platform-waf-blocked 且未命中已知规则，按 platform-waf-generic 指引人工核查并反馈维护者补充规则；如为登录阻塞按 nextAction 由用户登录；不要拆 probe 或调试插件。',
    ],
    standards: [
      '所有附件内容不再出现触发 WAF 的 chr 拼接模式（插件预检扫描命中 0）',
      '附件仍齐全、类型/命名/用途不变，仅做最小等价整改并提交整改说明与新旧 sha256 对照',
      '整改后重新委托任务：上传全部成功 → 发送 → waiting-answer → done 且结果非空（或仅真实登录阻塞）',
    ],
    verification: '维护者/用户复验项：每个附件单独上传 GLM chat_upload 返回 HTTP 200（无 Aliyun 405 拦截页）；插件预检对命中文件直接返回 invalid-files + rectification，整改后重新提交应通过预检并完成上传/交付。',
    docs: 'docs/知识库-失败整改.md（维护者/用户可读；委托方直接使用本响应 rectification，无需读取插件目录）',
    docsReadableBy: 'maintainer/user',
    errorCodeAtRuntime: 'platform-waf-blocked',
  },
  {
    id: 'upload-failed-generic',
    title: '附件上传失败（通用/平台偶发）',
    errorCode: 'upload-failed',
    reasonCode: 'upload-failed-generic',
    platform: 'glm-chat-upload',
    cause: 'GLM 上传接口/页面处理失败；插件已自动按单文件重试、删卡重投、页面级重来与阻塞自愈账本处理（上传类按 15→30→60 秒退避；10 分钟内同键自动重排达到 3 次会触发 recovery-flapping 停止自动恢复，count=5 为账本耗尽上限）。',
    direction: '先按插件返回的失败文件名检查是否属于平台内容拦截（预检知识库命中）；非内容拦截可保留任务等待自动退避恢复，或取消后重新委托；不要自行拆成大量 probe 任务调试插件。',
    compliantRewrites: [],
    nextSteps: [
      '1) 核对错误码：errorCode/blockedReason 为 upload-failed 或 upload-timeout；查看 failedFiles、upload.lastEvent 与 progress.stage 确认失败附件。',
      '2) 若 rectification 命中具体条目（如 upload-waf-chr-concat），按该条目的 compliantRewrites 修改附件并重算 sha256 后重新委托。',
      '3) 若为平台偶发（未命中内容规则）：保留任务等待插件自动退避恢复，或由用户取消后用 glm_review/glm_self_review/glm_ask 重新提交；不要自行运行内部脚本或拆 probe 调试。',
      '4) 复验闭环：重新委托后 upload.done=total → waiting-answer → done 且结果非空即完成；若转为 platform-waf-blocked，按平台 WAF 条目处理。',
    ],
    standards: ['若为内容拦截：按对应知识库条目整改附件后重提', '若为平台偶发：重试/重新委托后达到全部上传并 done'],
    verification: '任务状态/进度（upload.total/done/failed、lastEvent）与 blocked nextAction；rectification 缺失不代表非 WAF（二进制/UTF-16 附件不参与文本扫描）。',
    docs: 'docs/知识库-失败整改.md（维护者/用户可读；委托方直接使用本响应 rectification，无需读取插件目录）',
    docsReadableBy: 'maintainer/user',
  },
  {
    id: 'platform-waf-generic',
    title: '附件上传被 GLM 平台 WAF 拦截（未命中已知内容特征）',
    errorCode: 'platform-waf-blocked',
    reasonCode: 'platform-waf-blocked',
    platform: 'aliyun-waf',
    cause: '上传适配器从页面资源项捕获 chat_upload HTTP 405（Aliyun WAF 拦截）；附件文本未命中当前知识库特征，可能是新变体、二进制/UTF-16 附件或平台策略变化。该错误不会自动退避重试。',
    direction: '不要反复重试、改名换大小或拆 probe 调试插件；请材料方人工检查附件内容是否包含触发平台安全策略的片段并做语义等价的中性化改写（优先直接字符字面量/常量；不得为绕过平台安全控制而改写）；二进制/UTF-16/压缩包附件请由维护者/用户人工核查；如确认为新变体，请反馈维护者补充知识库规则。',
    compliantRewrites: [
      '先将命中片段改为直接字符字面量/常量（如 s.strip("\\"\'")），不要使用动态 chr 拼接、插入空串或编码混淆',
      '二进制/UTF-16/压缩包附件：由维护者/用户解包核查或改为纯文本核对说明',
    ],
    nextSteps: [
      '1) 核对错误码：blocked_runtime/platform-waf-blocked（适配器捕获 chat_upload HTTP 405）；查看 failedFiles 与 files[].matches 定位；本错误不会自动重试。',
      '2) 人工核查附件内容：优先按 compliantRewrites 改成直接字符字面量/常量或描述性文本；不得为绕过平台安全控制而改写，也不要提交真实攻击载荷。',
      '3) 重算 sha256/大小并重新委托；如确认是新变体，请反馈维护者补充 rectification-kb-rules.json 与回归测试，由用户决定是否向平台申诉。',
      '4) 复验闭环：重新委托后 upload.done=total → waiting-answer → done 且结果非空即完成；仍 405 则回到第 2 步人工核查。',
    ],
    standards: [
      '附件经人工核查完成语义等价的中性化改写，或确认非内容拦截并反馈维护者',
      '重新委托后上传全部成功 → 发送 → waiting-answer → done 且结果非空（或仅真实登录阻塞）',
    ],
    verification: '维护者/用户复验项：单文件上传 chat_upload 返回 HTTP 200（无 405 拦截页）；/health.kb.ok=true 且规则命中符合预期；新变体补充 rectification-kb-rules.json 与回归测试。',
    docs: 'docs/知识库-失败整改.md（维护者/用户可读；委托方直接使用本响应 rectification，无需读取插件目录）',
    docsReadableBy: 'maintainer/user',
  },
];

export function rectificationKB() {
  return RECTIFICATION_KB.map((k) => ({ ...k }));
}

const RULES_FILE = new URL('./rectification-kb-rules.json', import.meta.url);
export function loadRectificationRules(filePath = RULES_FILE) {
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw);
    const rules = (Array.isArray(parsed && parsed.rules) ? parsed.rules : [])
      .map((r) => ({ id: String((r && r.id) || ''), re: new RegExp(String((r && r.pattern) || ''), 'gi') }))
      .filter((r) => r.id && r.re);
    if (!rules.length) return { ok: false, rules: [], error: 'rules-empty' };
    return { ok: true, rules, error: '' };
  } catch (e) {
    const error = String((e && e.message) || e).slice(0, 200);
    try { console.warn('[rectification-kb] rules load failed: ' + error); } catch { /* ignore */ }
    return { ok: false, rules: [], error };
  }
}
const KB_LOAD = loadRectificationRules();
const KB_RULES = KB_LOAD.rules;
const RULES_KEY = KB_RULES.map((r) => r.id + ':' + r.re.source).join('|') || ('none:' + KB_LOAD.error);
export function rectificationKBStatus() {
  return { rules: KB_RULES.length, ok: KB_LOAD.ok, error: KB_LOAD.error, rulesFile: 'rectification-kb-rules.json' };
}

// 供 Rust scheduler core 预检使用的规则表（id + 正则源串；大小写不敏感由 native 编译）。
export function rectificationScanRules() {
  return KB_RULES.map((r) => ({ id: r.id, pattern: r.re.source }));
}

const SCAN_CACHE = new Map();
const MAX_SCAN_BYTES = 20 * 1024 * 1024;
const MAX_MATCHES = 5;

function analyzeText(text) {
  if (typeof text !== 'string' || !text) return null;
  const found = [];
  for (const r of KB_RULES) {
    r.re.lastIndex = 0;
    let count = 0;
    for (const m of text.matchAll(r.re)) {
      const idx = Number(m.index) || 0;
      const before = text.slice(0, idx);
      const line = before.split(/\r?\n/).length;
      const lineStart = before.lastIndexOf('\n') + 1;
      let lineEnd = text.indexOf('\n', idx);
      if (lineEnd < 0) lineEnd = text.length;
      const excerpt = text.slice(lineStart, lineEnd).replace(/\s+/g, ' ').trim().slice(0, 120);
      found.push({ line, excerpt });
      if (++count >= MAX_MATCHES) break;
    }
  }
  if (!found.length) return null;
  found.sort((a, b) => a.line - b.line);
  const seen = new Set();
  const out = [];
  for (const x of found) {
    const k = x.line + '|' + x.excerpt;
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(x);
    if (out.length >= MAX_MATCHES) break;
  }
  return out;
}

function cacheGet(key) {
  return key && SCAN_CACHE.has(key) ? SCAN_CACHE.get(key) : undefined;
}
function cacheSet(key, val) {
  if (!key) return;
  if (SCAN_CACHE.size > 500) SCAN_CACHE.clear();
  SCAN_CACHE.set(key, val);
}

function resolveSpec(f, opts) {
  const raw = typeof f === 'string' ? f : String((f && (f.path || f.name)) || '');
  if (!raw) return null;
  const root = String((opts && opts.root) || process.cwd());
  const abs = path.isAbsolute(raw) ? raw : path.resolve(root, raw);
  const sha256 = f && typeof f === 'object' ? String(f.sha256 || '') : '';
  return { abs, name: path.basename(abs), sha256 };
}

function cacheKeyFor(spec, st) {
  return spec.sha256
    ? ('sha:' + spec.sha256 + '|' + RULES_KEY)
    : (spec.abs + '|' + st.size + '|' + st.mtimeMs + '|' + RULES_KEY);
}

function buildRectification(hits) {
  const entry = RECTIFICATION_KB.find((k) => k.id === 'upload-waf-chr-concat');
  if (!entry || !hits.length) return null;
  return {
    kbId: entry.id,
    title: entry.title,
    errorCode: entry.errorCode,
    errorCodeAtRuntime: entry.errorCodeAtRuntime || 'platform-waf-blocked',
    reasonCode: entry.reasonCode || 'platform-waf-blocked',
    cause: entry.cause,
    direction: entry.direction,
    compliantRewrites: entry.compliantRewrites || [],
    nextSteps: entry.nextSteps || [],
    standards: entry.standards,
    verification: entry.verification,
    docs: entry.docs,
    docsReadableBy: entry.docsReadableBy || 'maintainer/user',
    failedFiles: hits.map((h) => h.name),
    // 0.10.2 R3 P3：不回传绝对路径与触发行 excerpt，避免泄露本机路径或把触发字面量再次带入平台请求。
    files: hits.map((h) => ({ name: h.name, matches: (h.matches || []).map((m) => ({ line: Number(m.line) || 0 })) })),
  };
}

function scanBuffer(buf) {
  if (!buf || buf.includes(0)) return null;
  return analyzeText(String(buf));
}

function scanOneSync(spec) {
  try {
    const st = fs.statSync(spec.abs);
    if (!st.isFile() || st.size > MAX_SCAN_BYTES) return null;
    const key = cacheKeyFor(spec, st);
    const cached = cacheGet(key);
    if (cached !== undefined) return cached;
    const res = scanBuffer(fs.readFileSync(spec.abs));
    cacheSet(key, res);
    return res;
  } catch { return null; }
}

async function scanOneAsync(spec) {
  try {
    const st = await fs.promises.stat(spec.abs);
    if (!st.isFile() || st.size > MAX_SCAN_BYTES) return null;
    const key = cacheKeyFor(spec, st);
    const cached = cacheGet(key);
    if (cached !== undefined) return cached;
    const res = scanBuffer(await fs.promises.readFile(spec.abs));
    cacheSet(key, res);
    return res;
  } catch { return null; }
}

export function scanFilesForRectification(files = [], opts = {}) {
  if (!KB_RULES.length) return null;
  const list = Array.isArray(files) ? files : [];
  const hits = [];
  for (const f of list) {
    const spec = resolveSpec(f, opts);
    if (!spec) continue;
    const matched = scanOneSync(spec);
    if (!matched) continue;
    hits.push({ name: spec.name, path: spec.abs, matches: matched });
  }
  return buildRectification(hits);
}

export async function scanFilesForRectificationAsync(files = [], opts = {}) {
  if (!KB_RULES.length) return null;
  const list = Array.isArray(files) ? files : [];
  const hits = [];
  for (const f of list) {
    const spec = resolveSpec(f, opts);
    if (!spec) continue;
    const matched = await scanOneAsync(spec);
    if (!matched) continue;
    hits.push({ name: spec.name, path: spec.abs, matches: matched });
  }
  return buildRectification(hits);
}

// Rust scheduler core 预检结果（path/name/size/sha256/matches[{line}]）→ 结构化整改资料。
export function rectificationFromScannedFiles(files = []) {
  if (!KB_RULES.length) return null;
  const hits = (Array.isArray(files) ? files : [])
    .filter((f) => f && Array.isArray(f.matches) && f.matches.length)
    .map((f) => ({ name: String(f.name || ''), path: String(f.path || ''), matches: f.matches }));
  return buildRectification(hits);
}

export function genericUploadRectification() {
  const g = RECTIFICATION_KB.find((k) => k.id === 'upload-failed-generic');
  return g ? { ...g, kbId: g.id, generic: true } : null;
}

export function genericWafRectification() {
  const g = RECTIFICATION_KB.find((k) => k.id === 'platform-waf-generic');
  return g ? { ...g, kbId: g.id, generic: true, waf405: true } : null;
}
