/**
 * 原型体检阈值（rules-meta 阈值的唯一来源）
 *
 * 全部为确定性常量；不读环境、不读时间。
 * 字段名与 §5.8 / rules-meta 的 thresholds 对齐；额外提供 `contrast` 别名对象，
 * 供 spec/compare.mjs 读取 `thresholds.contrast.minRatio`。
 */

export const THRESHOLDS = Object.freeze({
  // 几何 / 布局
  overlapRatio: 0.3,          // WD-02：几何重叠面积 / 较小节点面积
  radiusTolerancePx: 0.5,     // 圆角容差
  overflowTolerancePx: 1,     // 溢出容差（像素）
  grid: 4,                    // 栅格步长
  maxPagePixels: 8000,        // 页面画布最大边长（像素）
  deepNesting: 8,             // 嵌套深度阈值
  // 字号 / 对比度
  minFontSize: 12,            // VS-02：正文最小字号（px）
  contrastNormal: 4.5,        // VS-01：普通文本对比度下限
  contrastLarge: 3.0,         // VS-01：大字号文本对比度下限
  largeTextPx: 18,            // 大字号判定（px）
  boldLargeTextPx: 14,        // 粗体大字号判定（px）
  // 证据 / 截图
  bboxPad: 8,                 // bbox 外扩像素
  // 控件
  controlWidthTolerance: 1,   // 控件宽度一致性容差
  // WD-07 标签
  labelAbovePx: 24,           // 标签在控件上方距离（px）内视为关联
  labelLeftPx: 120,           // 标签在控件左侧距离（px）内视为关联
  // CT-02 重复文本
  duplicateTextMinCount: 5,   // 同一文本出现次数 ≥ 此值判为测试数据
  duplicateTextMaxLen: 20,    // 同一文本长度 ≤ 此值判为测试数据
  // IX-08 弹窗
  dialogCloseEvents: ['click'], // 关闭动作可接受的事件（仅统计 click）
  // ST-04 孤岛
  reachability: Object.freeze({ minPagesToCheck: 2 }),
  // CT-04 术语词表（组内词形不一致 → 提示统一）
  termGroups: Object.freeze([
    Object.freeze({ key: 'login', words: Object.freeze(['登录', '登陆']) }),
    Object.freeze({ key: 'account', words: Object.freeze(['账户', '账号', '帐户']) }),
    Object.freeze({ key: 'user', words: Object.freeze(['用户', '客户']) }),
    Object.freeze({ key: 'order', words: Object.freeze(['订单', '定单']) }),
  ]),
  // 对比度别名（spec/compare.mjs 读 thresholds.contrast?.minRatio）
  contrast: Object.freeze({
    minRatio: 4.5,
    largeMinRatio: 3.0,
    largeTextPx: 18,
    boldLargeTextPx: 14,
  }),
});

/** 可被 options.thresholds 覆盖的键（白名单，避免注入任意字段） */
export const THRESHOLD_KEYS = Object.freeze([
  'overlapRatio', 'radiusTolerancePx', 'overflowTolerancePx', 'grid', 'maxPagePixels', 'deepNesting',
  'minFontSize', 'contrastNormal', 'contrastLarge', 'largeTextPx', 'boldLargeTextPx', 'bboxPad',
  'controlWidthTolerance', 'labelAbovePx', 'labelLeftPx', 'duplicateTextMinCount', 'duplicateTextMaxLen',
]);

function numberOr(v, fallback) {
  if (v === undefined || v === null || v === '') return fallback;
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

function positiveOr(v, fallback) {
  if (v === undefined || v === null || v === '') return fallback;
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

/**
 * 合并阈值：默认值 + 白名单覆盖（options.thresholds 或 options 顶层同名键）。
 * 返回冻结对象；不会修改 THRESHOLDS。
 */
export function normalizeThresholds(input = {}) {
  const src = input && typeof input === 'object' ? input : {};
  const out = { ...THRESHOLDS };
  for (const k of THRESHOLD_KEYS) {
    if (k in src) out[k] = numberOr(src[k], THRESHOLDS[k]);
  }
  if (src.termGroups && Array.isArray(src.termGroups)) {
    const groups = [];
    for (const g of src.termGroups) {
      if (!g || typeof g !== 'object') continue;
      const key = String(g.key ?? '').trim();
      const words = Array.isArray(g.words) ? g.words.map(w => String(w ?? '').trim()).filter(Boolean) : [];
      if (key && words.length >= 2) groups.push(Object.freeze({ key, words: Object.freeze(words) }));
    }
    if (groups.length) out.termGroups = Object.freeze(groups);
  }
  // 保证大字号阈值不低于粗体阈值
  if (out.largeTextPx < out.boldLargeTextPx) out.largeTextPx = out.boldLargeTextPx;
  out.contrast = Object.freeze({
    minRatio: out.contrastNormal,
    largeMinRatio: out.contrastLarge,
    largeTextPx: out.largeTextPx,
    boldLargeTextPx: out.boldLargeTextPx,
    ...(src.contrast && typeof src.contrast === 'object' ? {
      minRatio: positiveOr(src.contrast.minRatio, out.contrastNormal),
      largeMinRatio: positiveOr(src.contrast.largeMinRatio, out.contrastLarge),
      largeTextPx: positiveOr(src.contrast.largeTextPx, out.largeTextPx),
      boldLargeTextPx: positiveOr(src.contrast.boldLargeTextPx, out.boldLargeTextPx),
    } : {}),
  });
  return Object.freeze(out);
}

export function isLargeText(style, thresholds = THRESHOLDS) {
  const size = Number(style?.fontSize);
  if (!Number.isFinite(size)) return false;
  const weight = Number(style?.fontWeight) || 400;
  const bold = weight >= 600 || style?.bold === true;
  if (size >= thresholds.largeTextPx) return true;
  if (bold && size >= thresholds.boldLargeTextPx) return true;
  return false;
}

export default { THRESHOLDS, THRESHOLD_KEYS, normalizeThresholds, isLargeText };
