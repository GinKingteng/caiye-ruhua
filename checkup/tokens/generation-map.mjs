/**
 * 裁页入画 · 原型体检 —— design-tokens → 生成侧 designTokens 映射（纯函数）
 *
 * 把 design-tokens.json 的统计结果映射成生成阶段 designTokens 的 14 个字段
 * （与 server.mjs 的 DEFAULT_TOKENS / DARK_BASE / normalizeDesignTokens 白名单一致）。
 * 本模块不修改生成主流程，只供规范/生成侧按需调用。
 */
import { relativeLuminance, colorHsl } from './stats.mjs';

export const DEFAULTS = Object.freeze({
  theme: 'light',
  primary: '#1C6B52',
  bg: '#F7F8FA',
  surface: '#FFFFFF',
  text: '#1F2937',
  muted: '#5F6B7A',
  line: '#EAECF0',
  sidebarBg: '#16222B',
  radius: 12,
  fontSize: 14,
  density: 'normal',
  nav: 'left',
  sidebarWidth: 220,
  cardCols: 3,
});

// 与 server.mjs 的 DARK_BASE 逐字段一致（colors only；其余字段取 DEFAULTS）
export const DARK_BASE = Object.freeze({
  theme: 'dark',
  bg: '#0F1720',
  surface: '#17222D',
  text: '#E6EDF3',
  muted: '#8FA3B0',
  line: '#25313D',
  sidebarBg: '#0B1219',
});

export function isHex6(v) {
  return typeof v === 'string' && /^#[0-9a-fA-F]{6}$/.test(v.trim());
}

const hex = (v, fb) => (isHex6(v) ? v.trim().toUpperCase() : fb);

export function clampInt(v, min, max, def) {
  if (typeof v !== 'number' || !Number.isFinite(v)) return def;
  const r = Math.round(v);
  if (r < min || r > max) return def;
  return r;
}

export function oneOf(v, allowed, def) {
  return allowed.includes(v) ? v : def;
}

function pickSurface(tokens, base) {
  const color = tokens.color && typeof tokens.color === 'object' ? tokens.color : {};
  const bgList = Array.isArray(color.background) ? color.background : [];
  const palette = Array.isArray(color.palette) ? color.palette : [];
  const palSurf = palette.find(p => p && p.role === 'surface' && isHex6(p.value));
  const raw = bgList[1] !== undefined && bgList[1] !== null ? bgList[1] : palSurf?.value;
  return hex(raw, base.surface);
}

function bodyFontSize(typography) {
  const scale = Array.isArray(typography.scale) ? typography.scale : [];
  const body = scale.find(s => s && s.role === 'body' && typeof s.fontSize === 'number' && Number.isFinite(s.fontSize));
  if (body) return body.fontSize;
  const counted = scale
    .filter(s => s && typeof s.fontSize === 'number' && Number.isFinite(s.fontSize))
    .map(s => ({ fontSize: s.fontSize, count: Number.isFinite(Number(s.count)) ? Number(s.count) : 0 }))
    .sort((a, b) => b.count - a.count || a.fontSize - b.fontSize);
  return counted.length ? counted[0].fontSize : undefined;
}

/**
 * @param {object} tokens design-tokens.json（caiye/design-tokens/1）；可为 null/undefined/部分字段
 * @returns {{theme:string,primary:string,bg:string,surface:string,text:string,muted:string,line:string,sidebarBg:string,radius:number,fontSize:number,density:string,nav:string,sidebarWidth:number,cardCols:number}}
 */
export function mapDesignTokensToGeneration(tokens) {
  const t = tokens && typeof tokens === 'object' ? tokens : {};
  const color = t.color && typeof t.color === 'object' ? t.color : {};
  const palette = Array.isArray(color.palette) ? color.palette : [];
  const bgList = Array.isArray(color.background) ? color.background : [];
  const textList = Array.isArray(color.text) ? color.text : [];
  const borderList = Array.isArray(color.border) ? color.border : [];
  const typography = t.typography && typeof t.typography === 'object' ? t.typography : {};
  const radiusIn = t.radius && typeof t.radius === 'object' ? t.radius : {};
  const layout = t.layout && typeof t.layout === 'object' ? t.layout : {};

  const bg0 = bgList[0];
  const theme = isHex6(bg0) && relativeLuminance(bg0) < 0.5 ? 'dark' : 'light';
  const base = theme === 'dark' ? { ...DEFAULTS, ...DARK_BASE } : { ...DEFAULTS };

  const pal = role => palette.find(p => p && p.role === role && isHex6(p.value));
  const primary = hex(pal('primary')?.value, base.primary);
  const bg = hex(bg0, base.bg);
  const surface = pickSurface(t, base);
  const text = hex(textList[0], base.text);
  const muted = hex(textList[1], base.muted);
  const line = hex(borderList[0], base.line);
  const sidebarBg = hex(layout.sidebarBg, base.sidebarBg);

  const radius = clampInt(radiusIn.default, 2, 24, base.radius);
  const fontSize = clampInt(bodyFontSize(typography), 11, 20, base.fontSize);
  const density = oneOf(layout.density, ['compact', 'normal', 'loose'], base.density);
  const nav = layout.nav === 'top' ? 'top' : 'left';
  const sidebarWidth = clampInt(layout.sidebarWidth, 160, 400, base.sidebarWidth);
  const cardCols = clampInt(layout.cardCols, 1, 6, base.cardCols);

  return {
    theme,
    primary,
    bg,
    surface,
    text,
    muted,
    line,
    sidebarBg,
    radius,
    fontSize,
    density,
    nav,
    sidebarWidth,
    cardCols,
  };
}

/** 与 server.mjs normalizeDesignTokens 相同口径的本地归一化（用于测试/调用方自检） */
export function normalizeLikeServer(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const out = {};
  const ENUM = { theme: ['light', 'dark'], density: ['compact', 'normal', 'loose'], nav: ['left', 'top'] };
  const NUM = { radius: [2, 24], fontSize: [11, 20], sidebarWidth: [160, 400], cardCols: [1, 6] };
  for (const [k, allowed] of Object.entries(ENUM)) {
    if (allowed.includes(String(src[k]))) out[k] = String(src[k]);
  }
  for (const [k, [min, max]] of Object.entries(NUM)) {
    const v = typeof src[k] === 'number' && Number.isFinite(src[k]) ? src[k] : 0;
    if (v >= min && v <= max) out[k] = Math.round(v);
  }
  for (const k of ['primary', 'bg', 'surface', 'text', 'muted', 'line', 'sidebarBg']) {
    if (isHex6(src[k])) out[k] = String(src[k]).trim().toUpperCase();
  }
  return out;
}

export { colorHsl };
export default { DEFAULTS, DARK_BASE, mapDesignTokensToGeneration, normalizeLikeServer, isHex6 };
