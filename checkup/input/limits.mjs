/** 输入与运行上限（rules-meta.json 的 limits 原文来源） */

export const LIMITS = Object.freeze({
  rpMaxBytes: 100 * 1024 * 1024,
  zipMaxBytes: 200 * 1024 * 1024,
  unzipMaxBytes: 500 * 1024 * 1024,
  maxFiles: 20000,
  singleFileMaxBytes: 50 * 1024 * 1024,
  docxUnzipMaxBytes: 200 * 1024 * 1024,
  pdfMaxPages: 500,
  softMaxPages: 300,
  maxInlineImages: 200,
  maxLlmCalls: 8,
  llmInputTokens: 8000,
  renderTimeoutMs: 15000,
});

export const LIMIT_TEXT = Object.freeze({
  rpMaxBytes: 'rp 文件 ≤ 100MB',
  zipMaxBytes: 'zip 包 ≤ 200MB',
  unzipMaxBytes: '解压总量 ≤ 500MB',
  maxFiles: 'zip 条目 ≤ 20000',
  singleFileMaxBytes: '单文件 ≤ 50MB',
  docxUnzipMaxBytes: 'docx 解压 ≤ 200MB',
  pdfMaxPages: 'PDF ≤ 500 页',
  softMaxPages: '页面数 > 300 时提示截断风险',
  maxInlineImages: '报告最多内嵌 200 张图',
  maxLlmCalls: '模型调用 ≤ 8 次',
  llmInputTokens: '单次输入 ≤ 8000 tokens',
  renderTimeoutMs: '单页渲染超时 15s',
});

export function formatBytes(n) {
  const v = Number(n) || 0;
  if (v >= 1024 * 1024 * 1024) return `${(v / 1024 / 1024 / 1024).toFixed(2)}GB`;
  if (v >= 1024 * 1024) return `${(v / 1024 / 1024).toFixed(1)}MB`;
  if (v >= 1024) return `${(v / 1024).toFixed(1)}KB`;
  return `${v}B`;
}

export function limitsForMeta() {
  return { ...LIMITS };
}

export default { LIMITS, LIMIT_TEXT, formatBytes, limitsForMeta };
