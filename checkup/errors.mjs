/**
 * 裁页入画 · 原型体检 —— 唯一错误码表
 *
 * 所有模块一律从本文件 import { fail } 构造错误，不得在别处另写字面量码。
 * 稳定契约：
 *   CODES[code] = { http, error, hint, friendly(detail) }
 *   httpFor(code)          -> HTTP 状态码（未知码回落 500）
 *   hintFor(code, detail)  -> 下一步建议（中文）
 *   friendly(code, detail) -> 中文可读错误文本（error 字段）；单参 friendly(detail) 按 E_INTERNAL 处理
 *   fail(code, detail)     -> 返回 AppError 实例（不抛出；调用方 throw fail(...)）
 *   AppError               -> Error 子类，带 code/http/status/hint/detail
 *   errorBody(code,detail) -> { ok:false, error, code, hint, detail }（HTTP 层直接序列化）
 */

const base = (http, error, hint, friendly) => ({
  http,
  error,
  hint,
  friendly: detail => {
    if (typeof friendly === 'function') return friendly(detail ?? {});
    let out = String(error);
    const d = detail ?? {};
    if (typeof d === 'string' && d) out = `${out}：${d}`;
    else if (d && typeof d === 'object' && d.message) out = `${out}：${d.message}`;
    return out;
  },
});

const zipUnsafeText = detail => {
  const reason = detail && detail.reason;
  switch (reason) {
    case 'zip-slip': return '压缩包包含不安全的路径（zip-slip），已拒绝';
    case 'abs-path': return '压缩包包含绝对路径，已拒绝';
    case 'traversal': return '压缩包包含 ../ 路径回溯段，已拒绝';
    case 'bad-name': return '压缩包包含控制字符或非法文件名，已拒绝';
    case 'symlink': return '压缩包包含符号链接，已拒绝';
    case 'case-collision': return '压缩包内存在仅大小写不同的同名文件，已拒绝';
    default: return '压缩包包含越界或不安全的条目，已拒绝';
  }
};

export const CODES = Object.freeze({
  // ---- 上传 / 参数 ----
  // hint 由调用方按具体场景传入：同一个码既表示 kind 参数错，也表示文件类型/内容不符，
  // 固定写「kind 只能是…」会让「不是 HTML 文件」的第二行提示错配（CK-018）。
  E_BAD_KIND: base(400, '参数不合法', '请检查上传的文件类型与参数后重试',
    d => (d && d.message ? d.message : '参数不合法')),
  E_BAD_NAME: base(400, '文件名不合法', '文件名不能包含路径分隔符（/、\\）、..、盘符或控制字符'),
  E_NAME_INVALID: base(400, '文件名不合法', '文件名包含非法字符（\\ / : * ? " < > |）或 Windows 保留名'),
  E_NAME_EMPTY: base(400, '文件名为空', '清洗后的文件名为空，请重命名后再试'),
  E_BAD_TYPE: base(400, '文件类型不合法', '支持 .rp / .zip / .html / .htm / .docx / .pdf / .md / .txt / .json',
    d => (d && d.message ? `文件类型不合法：${d.message}` : '文件类型不合法')),
  E_TOO_LARGE: base(413, '文件超出大小上限', '请减小文件体积或拆分后重试',
    d => (d.size !== undefined && d.max !== undefined
      ? `文件 ${d.size}，超过 ${d.max} 上限`
      : d.maxBytes !== undefined ? `文件超过 ${d.maxBytes} 字节上限` : '文件超过大小上限')),

  // ---- zip 安全解包 ----
  E_ZIP_UNSAFE: base(400, '压缩包包含不安全的条目，已拒绝', '请使用标准方式重新导出 zip',
    d => zipUnsafeText(d)),
  E_ZIP_ENCRYPTED: base(400, '压缩包已加密', '请重新导出为未加密 zip'),
  E_ZIP_UNSUPPORTED: base(400, '压缩包使用了不支持的压缩方式', '请使用标准 zip（stored/deflate）重新导出'),
  E_ZIP_BAD: base(400, '压缩包结构损坏', '请确认文件是完整的 zip 后重试'),
  E_ZIP_CORRUPT: base(400, '压缩包内容校验失败', '压缩包内容与校验和不一致，请重新导出 zip'),
  E_ZIP_BOMB: base(400, '压缩包解压后体积过大（疑似压缩炸弹），已拒绝', '请重新导出，或减小文件体积'),
  E_ZIP_TOO_MANY: base(400, '压缩包内文件数量过多', '请减少文件数量后重试',
    d => (d.max !== undefined ? `压缩包条目数超过 ${d.max} 上限` : '压缩包条目数超过上限')),
  E_ZIP_TOO_BIG: base(400, '压缩包内单个文件过大', '请拆分或压缩单个文件后重试',
    d => (d.maxBytes !== undefined ? `单个文件解压后超过 ${d.maxBytes} 字节上限` : '单个文件解压后超过上限')),

  // ---- 原型解析 ----
  E_NOT_AXURE: base(400, '压缩包不是 Axure HTML 包', '请在 Axure 里「发布 → 生成 HTML」后重新打包上传，或用 .rp 检查',
    d => (d && d.message ? d.message : '压缩包不是 Axure HTML 包（缺少 data/document.js）')),
  E_NO_CONTENT: base(400, '页面没有可提取内容', '请确认 HTML 里有可见文字或元件，或换一个网页'),
  E_BAD_RP: base(400, '不是有效的 Axure .rp 文件', '请确认选择的是 Axure 导出的 .rp 文件，重新导出后再上传；或改用 Axure 导出的 HTML 包',
    d => (d && d.message ? d.message : '不是有效的 Axure .rp 文件（文件头应为 ac ef）')),
  E_RP_PARSE: base(400, '原型文件解析失败', '你可以导出 HTML 包再试',
    d => `这个文件解析失败：${d.message || d.reason || '结构无法识别'} 你可以导出 HTML 包再试`),
  E_NO_PAGES: base(400, '原型里没有可检查的页面', '请确认原型包含页面后重试'),
  E_TOO_MANY_PAGES: base(400, '页数过多', '请拆分后再检查',
    d => `页数${d.count !== undefined ? ` ${d.count} 页` : ''}超过上限，请拆分后再检查`),

  // ---- 规范解析 ----
  E_SPEC_EMPTY: base(400, '规范文件没有可提取的文本', '请确认文件里有文字内容，或改用 .docx / .md / .txt 规范'),
  E_SPEC_SCAN: base(400, '规范文件疑似扫描件', 'PDF 没有可提取文本（可能是扫描件），请转 docx/md/txt',
    d => ((d && d.message) ? d.message : '未能从 PDF 提取到文本（可能是扫描件），请改用 Word / Markdown / HTML 规范')),
  E_SPEC_ENCRYPTED: base(400, '规范文件已加密', '请先解除加密再上传'),
  E_SPEC_PARSE: base(400, '规范文件解析失败', '请检查文件格式后重试',
    d => (d && d.message ? `规范解析失败：${d.message}` : '规范文件解析失败')),

  // ---- 模型 / 调度 / 存储 ----
  E_NO_MODEL: base(412, '开启 AI 但未配置模型', '请在设置里配置模型，或关闭 AI 开关使用离线规则模式'),
  E_BUSY: base(409, '体检并发已满', '等当前任务结束或取消后再试'),
  E_OUT_BUSY: base(409, '体检任务运行中', '体检任务运行中，完成或取消后再切换输出目录'),
  E_OUT_CONFLICT: base(409, '目标目录已有体检数据', '目标目录已有体检数据，请换一个目录'),
  E_OUT_UNSET: base(403, '输出目录尚未同步', '外壳尚未同步输出目录'),
  E_OUT_NOT_ALLOWED: base(403, '路径不在允许的输出目录内', '只允许操作已同步输出目录内的文件'),
  E_DUP_JOB: base(409, '任务已存在', '请勿重复提交同一个任务'),
  E_NOT_FOUND: base(404, '资源不存在', '任务不存在或已被清理'),
  E_MISSING_ARTIFACT: base(409, '缺少可重新导出所需产物', '请重新检查',
    d => {
      const missing = d && Array.isArray(d.missing) && d.missing.length ? `（缺失：${d.missing.join('、')}）` : '';
      return `缺少可重新导出所需产物，请重新检查${missing}`;
    }),
  E_BAD_STATUS: base(400, '标注状态不合法', '状态必须是 open / confirmed / false-positive / ignored'),
  E_PATH: base(400, '文件路径不合法', '只允许访问白名单内的产物'),
  E_CANCELED: base(200, '任务已取消', ''),
  E_AI_FAILED: base(200, '模型调用失败', '语义检查未执行，其余检查结果仍然有效'),
  E_INTERNAL: base(500, '内部错误', '出了点问题，重试一次；仍失败请看日志',
    d => (d && d.message ? d.message : '出了点问题，重试一次；仍失败请看日志')),
  E_IR_INVALID: base(500, 'IR 结构校验失败', '原型解析结果不合法，请重试或反馈问题'),
  E_SCHEMA: base(400, '报告版本不受支持', '请重新体检生成新报告'),
});

const isKnown = code => typeof code === 'string' && Object.hasOwn(CODES, code);

export function httpFor(code) {
  return isKnown(code) ? CODES[code].http : 500;
}

export function hintFor(code, detail = {}) {
  const entry = isKnown(code) ? CODES[code] : CODES.E_INTERNAL;
  let hint = String(entry.hint ?? '');
  if (detail && typeof detail === 'object' && detail.hint) hint = String(detail.hint);
  return hint;
}

/**
 * friendly(code, detail?) -> 中文可读错误文本（响应体的 error 字段）。
 * 单参友好：friendly(detail) / friendly('text') 按 E_INTERNAL 处理；
 * 若唯一参数本身就是已知 code，则返回该码的默认错误文本。
 */
export function friendly(code, detail) {
  if (detail === undefined) {
    if (isKnown(code)) return CODES[code].friendly({});
    if (code && typeof code === 'object') return CODES.E_INTERNAL.friendly(code);
    if (typeof code === 'string' && code) return `${CODES.E_INTERNAL.error}：${code}`;
    return CODES.E_INTERNAL.error;
  }
  const entry = isKnown(code) ? CODES[code] : CODES.E_INTERNAL;
  return entry.friendly(detail);
}

export class AppError extends Error {
  constructor(code, detail = {}) {
    const c = isKnown(code) ? code : 'E_INTERNAL';
    const entry = CODES[c];
    super(friendly(c, detail ?? {}));
    this.name = 'AppError';
    this.code = c;
    this.http = entry.http;
    this.status = entry.http;
    this.hint = hintFor(c, detail ?? {});
    this.detail = detail ?? {};
    this.error = entry.error;
    if (Error.captureStackTrace) Error.captureStackTrace(this, AppError);
  }
  toJSON() {
    return { ok: false, error: this.message, code: this.code, hint: this.hint, detail: this.detail };
  }
}

/** 构造（不抛出）带 code 的 Error：调用方 `throw fail(code, detail)` */
export function fail(code, detail = {}) {
  return new AppError(code, detail);
}

export function isAppError(e) {
  return e instanceof AppError || (e instanceof Error && isKnown(e.code));
}

/** HTTP 层失败响应体 */
export function errorBody(code, detail = {}) {
  const c = isKnown(code) ? code : 'E_INTERNAL';
  return {
    ok: false,
    error: friendly(c, detail),
    code: c,
    hint: hintFor(c, detail),
    detail: detail && typeof detail === 'object' ? detail : (detail !== undefined ? { message: String(detail) } : {}),
  };
}

export default { CODES, httpFor, hintFor, friendly, fail, AppError, isAppError, errorBody };
