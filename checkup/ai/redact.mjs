// checkup/ai/redact.mjs — 发送给模型之前对候选文本打码（§5.6）
// 覆盖：手机号、身份证、邮箱、银行卡、密钥/凭据、内网 URL。保持确定性、可逆性不重要，
// 只用于发送前脱敏，不影响本地校验（本地校验使用原文候选）。
const REDACT_PATTERNS = [
  {
    name: 'key-block',
    re: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
    to: '[密钥]',
  },
  {
    name: 'key',
    re: /\b(?:sk-[A-Za-z0-9_-]{8,}|sk-ant-[A-Za-z0-9_-]{8,}|ghp_[A-Za-z0-9]{20,}|gho_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{20,}|xox[baprs]-[A-Za-z0-9-]{8,})\b/g,
    to: '[密钥]',
  },
  {
    name: 'bearer',
    re: /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/g,
    to: '[密钥]',
  },
  {
    name: 'key-kv',
    re: /\b(password|passwd|pwd|passcode|token|secret|apikey|api_key|access_key|accesskey|authorization)\b(\s*[:=]\s*)(['"]?)[^\s'"，。；;]{6,}\3/gi,
    to: '[密钥]',
  },
  {
    name: 'email',
    re: /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/g,
    to: '[邮箱]',
  },
  {
    name: 'id-card',
    re: /(?<![0-9A-Za-z])(?:[1-9]\d{5}(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[\dXx]|[1-9]\d{7}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3})(?![0-9A-Za-z])/g,
    to: '[身份证]',
  },
  {
    name: 'bank-card',
    re: /(?<!\d)(?:\d{4}[ -]?){3}\d{4}(?:[ -]?\d{1,3})?(?!\d)/g,
    to: '[银行卡]',
  },
  {
    name: 'phone',
    re: /(?<!\d)1[3-9]\d{9}(?!\d)/g,
    to: '[手机号]',
  },
  {
    name: 'intranet-url',
    re: /\bhttps?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|10\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}|[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.(?:local|internal|intranet|corp|lan|home\.arpa))(?::\d{1,5})?(?:[/?#][^\s"'<>）)]*)?/gi,
    to: '[内网地址]',
  },
];

/** 对单个字符串打码。非字符串原样返回。 */
export function redactText(text) {
  if (typeof text !== 'string' || !text) return text;
  let out = text;
  for (const p of REDACT_PATTERNS) out = out.replace(p.re, p.to);
  return out;
}

/** 递归打码任意 JSON 值（字符串节点打码，结构保留）。 */
export function redactDeep(value, seen = new WeakMap()) {
  if (typeof value === 'string') return redactText(value);
  if (value === null || typeof value !== 'object') return value;
  if (seen.has(value)) return seen.get(value);
  if (Array.isArray(value)) {
    const arr = [];
    seen.set(value, arr);
    for (const v of value) arr.push(redactDeep(v, seen));
    return arr;
  }
  const obj = {};
  seen.set(value, obj);
  for (const k of Object.keys(value)) obj[k] = redactDeep(value[k], seen);
  return obj;
}

/** 对候选数组打码（返回新数组，不修改入参）。 */
export function redactCandidates(candidates) {
  if (!Array.isArray(candidates)) return redactDeep(candidates);
  return candidates.map((c) => redactDeep(c));
}

export const REDACT_RULES = REDACT_PATTERNS.map((p) => p.name);
