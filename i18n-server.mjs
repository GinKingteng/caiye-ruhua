// i18n-server.mjs — 服务端文案本地化（英文模式下把返回给前端的错误/提示翻成英文）。
// 词典与前端共用 public/i18n/<locale>.json：{ strings: { 中文原文: 英文 }, patterns: [{ re, en }] }。
// 只翻译错误类字段（error / message / hint），不碰用户数据与任务标题。
import { readFileSync, existsSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const DICT_PATH = join(HERE, 'public', 'i18n', 'en-US.json');
export const UI_LANGS = ['auto', 'zh-CN', 'en-US'];

let cache = { mtime: 0, strings: {}, patterns: [], compiled: [], fragRe: null };
function loadDict() {
  try {
    const st = statSync(DICT_PATH);
    if (st.mtimeMs === cache.mtime) return cache;
    const j = JSON.parse(readFileSync(DICT_PATH, 'utf8'));
    const strings = (j && j.strings) || {};
    const patterns = (j && Array.isArray(j.patterns)) ? j.patterns : [];
    const compiled = patterns.map(p => {
      try { return { re: new RegExp('^(?:' + p.re + ')$'), en: String(p.en), reSrc: p.re }; } catch { return null; }
    }).filter(Boolean);
    // 片段兜底用的正则：键长>=2 的中文词块，按长度降序（正则交替优先匹配靠前的）。
    // 上限 40：长字典键只做整句/pattern 精确匹配，不参与片段兜底，避免误翻用户内容（长固定句由 patterns 覆盖）。
    const escRe = (x) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const allKeys = Object.keys(strings).filter(k => typeof k === 'string' && k.length >= 2 && k.length <= 200 && /[\u3400-\u9FFF]/.test(k))
      .sort((a, b) => b.length - a.length);
    const mkFrag = (ks) => { if (!ks.length) return null; try { return new RegExp(ks.map(escRe).join('|'), 'g'); } catch { return null; } };
    const fragKeys = allKeys.filter(k => k.length <= 40);
    const fragRe = mkFrag(fragKeys);
    // 长键（41–200）只在命中已知错误模板 pattern 时用来翻译捕获到的固定说明；普通文本/用户内容不走它
    const fragReLong = mkFrag(allKeys);
    cache = { mtime: st.mtimeMs, strings, patterns, compiled, fragRe, fragReLong };
  } catch { /* 没词典就原样返回 */ }
  return cache;
}

// 把整句中文翻成英文（保留首尾空白）；翻不到返回原文
export function localizeText(text, lang) {
  if (lang !== 'en-US' || typeof text !== 'string') return text;
  const m = /^(\s*)([\s\S]*?)(\s*)$/.exec(text);
  if (!m) return text;
  const core = m[2];
  if (!core) return text;
  const d = loadDict();
  let out; let viaPattern = false;
  if (Object.prototype.hasOwnProperty.call(d.strings, core)) out = d.strings[core];
  else {
    for (const p of d.compiled) {
      if (p.re.test(core)) { out = core.replace(p.re, p.en); viaPattern = true; break; }
    }
  }
  if (out === undefined || out === null) out = core;
  const fragReUse = viaPattern ? (d.fragReLong || d.fragRe) : d.fragRe;
  if (fragReUse && /[\u3400-\u9FFF]/.test(out)) {
    // 片段兜底：模板拼出的整句里替换已知词块。命中错误模板 pattern 允许长键（捕获到的固定说明）；普通文本只做 ≤40 短键，避免误翻用户内容
    out = out.replace(fragReUse, (m0) => (Object.prototype.hasOwnProperty.call(d.strings, m0) ? d.strings[m0] : m0));
  }
  if (out === core) return text;
  // 片段替换后仍残留中文说明整句未翻译，宁可保留原文也不返回中英混排
  if (/[\u3400-\u9FFF]/.test(out)) return text;
  {
    out = String(out)
      .replace(/：/g, ': ').replace(/，/g, ', ').replace(/。/g, '. ')
      .replace(/（/g, ' (').replace(/）/g, ')').replace(/、/g, ', ')
      .replace(/；/g, '; ').replace(/！/g, '! ').replace(/？/g, '? ')
      .replace(/「/g, '“').replace(/」/g, '”').replace(/[ \t]{2,}/g, ' ').trim();
  }
  return m[1] + out + m[3];
}

// 只处理接口对象的错误类字段；返回浅拷贝，不修改原对象
export function localizeApiBody(body, lang) {
  if (lang !== 'en-US' || !body || typeof body !== 'object' || Array.isArray(body)) return body;
  let changed = false;
  const out = { ...body };
  for (const k of ['error', 'message', 'hint']) {
    if (typeof out[k] === 'string' && out[k]) {
      const t = localizeText(out[k], lang);
      if (t !== out[k]) { out[k] = t; changed = true; }
    }
  }
  // errorBody 的错误详情字段叫 detail（单数），其它接口有 details（复数）；两者都做同样的 message/hint 本地化。
  for (const dk of ['details', 'detail']) {
    if (out[dk] && typeof out[dk] === 'object' && !Array.isArray(out[dk])) {
      const det = { ...out[dk] };
      let dc = false;
      for (const k of ['message', 'hint']) {
        if (typeof det[k] === 'string' && det[k]) {
          const t = localizeText(det[k], lang);
          if (t !== det[k]) { det[k] = t; dc = true; }
        }
      }
      if (dc) { out[dk] = det; changed = true; }
    }
  }
  return changed ? out : body;
}

export function normalizeLang(v) {
  const s = String(v || '');
  if (s === 'en-US' || s === 'en') return 'en-US';
  if (s === 'zh-CN' || s === 'zh') return 'zh-CN';
  return 'auto';
}
