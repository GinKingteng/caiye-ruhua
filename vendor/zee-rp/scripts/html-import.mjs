import { tmpdir } from 'node:os';

// 页面名/工程名不能带 emoji、控制字符、零宽字符：Axure 打开能显示，但保存时会抛异常
const EMOJI_ANY = /[\p{Extended_Pictographic}\uFE0F\u200D\u20E3]/gu;
const safeName = (s, max) => String(s == null ? '' : s)
  .replace(EMOJI_ANY, '')
  .replace(/[\u0000-\u001F\u007F-\u009F\u200B-\u200F\u2028\u2029]/g, '')
  .replace(/\s+/g, ' ')
  .trim()
  .slice(0, max || 80) || '未命名页面';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createReadStream, existsSync, mkdirSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { basename, dirname, extname, isAbsolute, join, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { assertNotProtected, resolveWorkDir } from './engine.mjs';
import { spawnPythonSync } from './python.mjs';
import { findChromeExecutable, launchChrome } from '../studio/cdp.mjs';

const SCRIPTS_DIR = dirname(fileURLToPath(import.meta.url));
const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
};

export function isHtmlInput(value) {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (!trimmed || trimmed.startsWith('{') || trimmed.startsWith('[') || trimmed.includes('\n')) return false;
  if (/^(?:https?|file):\/\//i.test(trimmed)) return true;
  return /\.html?(?:[?#].*)?$/i.test(trimmed);
}

function startLocalHtmlServer(rootDir) {
  const realRoot = realpathSync(rootDir);
  return createServer((req, res) => {
    try {
      const reqPath = decodeURIComponent(new URL(req.url || '/', 'http://127.0.0.1').pathname);
      const relPath = reqPath === '/' ? 'index.html' : reqPath.replace(/^\/+/, '');
      const full = realpathSync(resolve(realRoot, relPath));
      if (!full.startsWith(realRoot + sep) && full !== realRoot) {
        res.writeHead(404).end();
        return;
      }
      if (!statSync(full).isFile()) {
        res.writeHead(404).end();
        return;
      }
      res.setHeader('Content-Type', MIME_TYPES[extname(full).toLowerCase()] ?? 'application/octet-stream');
      createReadStream(full).on('error', () => res.destroy()).pipe(res);
    } catch {
      res.writeHead(404).end();
    }
  });
}

function rgbToHex(cssColor) {
  if (typeof cssColor !== 'string') return null;
  const trimmed = cssColor.trim();
  if (trimmed.startsWith('#')) {
    return trimmed.length === 4
      ? `#${trimmed[1]}${trimmed[1]}${trimmed[2]}${trimmed[2]}${trimmed[3]}${trimmed[3]}`.toUpperCase()
      : trimmed.slice(0, 7).toUpperCase();
  }
  const m = trimmed.match(/^rgba?\(\s*(\d+(?:\.\d+)?)\s*[,\s]\s*(\d+(?:\.\d+)?)\s*[,\s]\s*(\d+(?:\.\d+)?)(?:\s*[,/]\s*([\d.]+))?\s*\)$/i);
  if (!m) return null;
  const alpha = m[4] === undefined ? 1 : Number(m[4]);
  if (alpha < 0.04) return null;
  const hex = [m[1], m[2], m[3]].map(v => Math.max(0, Math.min(255, Math.round(Number(v)))).toString(16).padStart(2, '0')).join('').toUpperCase();
  if (alpha < 0.99) {
    const aHex = Math.max(1, Math.min(255, Math.round(alpha * 255))).toString(16).padStart(2, '0').toUpperCase();
    return `#${hex}${aHex}`;
  }
  return `#${hex}`;
}

async function extractInBrowserDom() {
    // ── 导航标记传播 ──────────────────────────────────────────────
    // 多页导入时服务端只给「当前页对应的那一个导航项」打 data-zi-nav（顶部 tab），
    // 侧边栏菜单项不在同一个组里，于是导出后点不动。这里把「文字相同」的其它导航项
    // （a / button / li / role=tab|menuitem）补上同一标记：只加属性，不动布局。
    const NAV_PROPAGATED = (() => {
      try {
        const norm = t => String(t || '').replace(/[^\u4e00-\u9fa5A-Za-z0-9]/g, '');
        const marked = [];
        document.querySelectorAll('[data-zi-nav]').forEach(el => {
          const t = norm(el.innerText || el.textContent);
          const nav = el.getAttribute('data-zi-nav');
          if (t && nav) marked.push({ t, nav });
        });
        if (!marked.length) return 0;
        let n = 0;
        document.querySelectorAll('a,button,li,[role="tab"],[role="menuitem"],[role="link"]').forEach(el => {
          if (el.hasAttribute('data-zi-nav') || el.closest('[data-zi-nav]')) return;
          const cs = getComputedStyle(el);
          if (cs.display === 'none' || cs.visibility === 'hidden') return;
          const r = el.getBoundingClientRect();
          if (r.width < 24 || r.height < 12) return;
          const t = norm(el.innerText || el.textContent);
          if (!t || t.length > 24) return;
          const hit = marked.find(m => m.t === t) ||
            marked.find(m => m.t.length >= 2 && t.length >= 2 && Math.abs(m.t.length - t.length) <= 4 &&
              (m.t.indexOf(t) >= 0 || t.indexOf(m.t) >= 0));
          if (!hit) return;
          el.setAttribute('data-zi-nav', hit.nav);
          n++;
        });

        // 同构导航组的补全：一组同父兄弟（a/button/li）里恰好只有一项带标记时，
        // 说明这组就是页面导航、顺序与视图顺序一致，按索引差把标记推给其余项。
        // 这样每一页上的侧边栏都能点去任意页，而不是只有当前页那一条能点。
        const groups = new Map();
        document.querySelectorAll('a,button,li,[role="tab"],[role="menuitem"]').forEach(el => {
          if (!el.parentElement) return;
          if (el.parentElement.closest('[data-zi-nav]')) return;
          const cs = getComputedStyle(el);
          if (cs.display === 'none' || cs.visibility === 'hidden') return;
          const r = el.getBoundingClientRect();
          if (r.width < 24 || r.height < 12) return;
          const arr = groups.get(el.parentElement) || [];
          arr.push(el);
          groups.set(el.parentElement, arr);
        });
        groups.forEach(arr => {
          if (arr.length < 3 || arr.length > 12) return;
          const anchors = arr.map((el, i) => (el.hasAttribute('data-zi-nav') ? i : -1)).filter(i => i >= 0);
          if (anchors.length !== 1) return; // 一个都没有 / 已经全有 → 不猜
          const m = /^v(\d+)$/.exec(arr[anchors[0]].getAttribute('data-zi-nav') || '');
          if (!m) return;
          const base = Number(m[1]);
          arr.forEach((el, i) => {
            if (el.hasAttribute('data-zi-nav')) return;
            const t = String(el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
            if (!t || t.length > 24) return;
            const idx = base + (i - anchors[0]);
            if (idx < 0) return;
            el.setAttribute('data-zi-nav', 'v' + idx);
            n++;
          });
        });
        return n;
      } catch (e) { return -1; }
    })();

    const SKIP = new Set(['SCRIPT', 'STYLE', 'LINK', 'META', 'HEAD', 'TITLE', 'NOSCRIPT', 'TEMPLATE', 'OPTION', 'SOURCE', 'TRACK']);
    const INLINE_TEXT_ONLY = new Set(['SPAN', 'STRONG', 'EM', 'B', 'I', 'U', 'SMALL', 'CODE', 'MARK', 'ABBR', 'TIME', 'SUP', 'SUB']);
    const sx = window.scrollX || 0;
    const sy = window.scrollY || 0;

    const toHex = c => {
      if (!c) return null;
      const m = c.match(/^rgba?\(\s*(\d+(?:\.\d+)?)[,\s]+(\d+(?:\.\d+)?)[,\s]+(\d+(?:\.\d+)?)(?:\s*[,/]\s*([\d.]+))?\s*\)$/i);
      if (!m) return c.startsWith('#') ? c : null;
      const a = m[4] === undefined ? 1 : Number(m[4]);
      if (a < 0.04) return null;
      const h = [m[1], m[2], m[3]].map(n => Math.max(0, Math.min(255, Math.round(Number(n)))).toString(16).padStart(2, '0')).join('').toUpperCase();
      if (a < 0.99) return '#' + h + Math.max(1, Math.min(255, Math.round(a * 255))).toString(16).padStart(2, '0').toUpperCase();
      return '#' + h;
    };

    // 6 位色（丢掉 alpha），渐变色标用：Axure 的渐变停靠点只吃实色
    const toHex6 = c => {
      const h = toHex(c);
      return h && h.length >= 7 ? h.slice(0, 7) : null;
    };

    // 按顶层逗号切分：rgba()/linear-gradient() 内部的逗号不切
    const splitTop = s => String(s).split(/,\s*(?![^()]*\))/);

    // CSS box-shadow → 结构化数组（Axure 原生阴影效果）
    // "rgba(20,30,60,.14) 0px 8px 24px 0px, rgba(20,30,60,.08) 0px 2px 4px 0px"
    // → [{type:'outer',color:'#141E3C',opacity:.14,x:0,y:8,blur:24,spread:0}, ...]
    const parseBoxShadow = css => {
      if (!css || css === 'none') return null;
      const out = [];
      for (const raw of splitTop(css)) {
        const part = raw.trim();
        if (!part) continue;
        const isInner = /\binset\b/i.test(part);
        const cm = part.match(/rgba?\([^)]*\)|#[0-9a-fA-F]{3,8}/);
        const color = cm ? cm[0] : '#000000';
        const lens = (part.replace(color, ' ').replace(/\binset\b/gi, ' ')
          .match(/-?\d*\.?\d+(?:px)?/g) || []).map(parseFloat);   // '0px' → 0，Number() 会得 NaN
        const [x = 0, y = 0, blur = 0, spread = 0] = lens;
        let hex = '#000000', op = 1;
        const rgb = color.match(/^rgba?\(\s*(\d+)[,\s]+(\d+)[,\s]+(\d+)(?:\s*[,/]\s*([\d.]+))?\s*\)$/i);
        if (rgb) {
          hex = '#' + [rgb[1], rgb[2], rgb[3]].map(n => Number(n).toString(16).padStart(2, '0')).join('').toUpperCase();
          op = rgb[4] === undefined ? 1 : Number(rgb[4]);
        } else if (color.startsWith('#')) {
          let h = color.slice(1);
          if (h.length === 3) h = h.split('').map(ch => ch + ch).join('');
          if (h.length === 8) { op = Number('0x' + h.slice(6)) / 255; h = h.slice(0, 6); }
          hex = '#' + h.toUpperCase();
        }
        if (op < 0.03) continue;                                   // 全透明阴影等于没有
        if (!blur && !x && !y && !spread) continue;                // 零偏移零模糊没有视觉意义
        out.push({ type: isInner ? 'inner' : 'outer', color: hex, opacity: Number(op.toFixed(3)), x, y, blur, spread });
      }
      return out.length ? out : null;
    };

    // linear-gradient(...) → "135deg,#2F6FD8,#7C4DFF"
    // 只认单层线性渐变；radial/conic 返回 null，交给背景截图兜底
    const normGradient = bgImg => {
      if (!bgImg || !/gradient/i.test(bgImg)) return null;
      const m = bgImg.match(/linear-gradient\(([^()]*(?:\([^()]*\)[^()]*)*)\)/i);
      if (!m) return null;
      let angle = 180;
      const cols = [];
      for (const tk of splitTop(m[1])) {
        const t = tk.trim();
        if (!t) continue;
        if (/^-?\d*\.?\d+deg$/i.test(t)) { angle = parseFloat(t); continue; }
        if (/^(to\s|left|right|top|bottom)/i.test(t)) continue;      // 方向关键字：按默认角度处理
        const stop = t.match(/^(rgba?\([^)]*\)|#[0-9a-fA-F]{3,8})/);
        const h = stop ? toHex6(stop[1]) : null;
        if (h) cols.push(h);
      }
      return cols.length >= 2 ? `${angle}deg,${cols.join(',')}` : null;
    };

    const imgToDataUrl = async el => {
      try {
        const w = Math.max(1, Math.round(el.getBoundingClientRect().width || el.naturalWidth || 100));
        const h = Math.max(1, Math.round(el.getBoundingClientRect().height || el.naturalHeight || 100));
        const c = document.createElement('canvas');
        c.width = w;
        c.height = h;
        const ctx = c.getContext('2d');
        ctx.drawImage(el, 0, 0, w, h);
        return c.toDataURL('image/png');
      } catch {
        return null;
      }
    };

    const svgToDataUrl = async svgEl => {
      try {
        const r = svgEl.getBoundingClientRect();
        const w = Math.max(2, Math.round(r.width));
        const h = Math.max(2, Math.round(r.height));
        const clone = svgEl.cloneNode(true);
        if (!clone.getAttribute('xmlns')) clone.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
        clone.setAttribute('width', String(w));
        clone.setAttribute('height', String(h));
        const xml = new XMLSerializer().serializeToString(clone);
        const svgUrl = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(xml);
        const img = new Image();
        await new Promise((resolveImg, rejectImg) => {
          img.onload = resolveImg;
          img.onerror = rejectImg;
          img.src = svgUrl;
        });
        const c = document.createElement('canvas');
        c.width = w;
        c.height = h;
        const ctx = c.getContext('2d');
        ctx.drawImage(img, 0, 0, w, h);
        return c.toDataURL('image/png');
      } catch {
        return null;
      }
    };

    // 图表级 SVG → 矢量路径（真可编辑）。图标走 svgToDataUrl 贴图，不走这里。
    const svgToPaths = svgEl => {
      // 实验开关：SVG 矢量直通的 DSL/axvg 链路已通，但 Python 编译层会把节点重新 group 化、
      // 丢掉 paths，产物暂时变成空框（比贴图更糟）。默认关闭，等编译层支持后再打开。
      if (!window.__SVG_VECTOR__) return null;
      try {
        const r = svgEl.getBoundingClientRect();
        const w = Math.max(2, Math.round(r.width));
        const h = Math.max(2, Math.round(r.height));
        const vb = svgEl.viewBox && svgEl.viewBox.baseVal;
        const vbW = vb && vb.width > 0 ? vb.width : w;
        const vbH = vb && vb.height > 0 ? vb.height : h;
        if (w < 120 || h < 80) return null;              // 太小是图标
        const shapes = svgEl.querySelectorAll('path, polyline, polygon, line, circle, ellipse, rect');
        if (!shapes.length) return null;
        const out = [];
        for (const k of shapes) {
          const cs = window.getComputedStyle(k);
          if (cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) === 0) continue;
          const tn = k.tagName.toLowerCase();
          let d = k.getAttribute('d');
          if (!d) {
            if (tn === 'polyline' || tn === 'polygon') {
              const raw = (k.getAttribute('points') || '').trim();
              if (raw) {
                const nums = raw.split(/[\s,]+/).map(Number).filter(Number.isFinite);
                if (nums.length >= 4) {
                  let dd = '';
                  for (let q = 0; q + 1 < nums.length; q += 2) dd += (q === 0 ? 'M' : 'L') + nums[q] + ',' + nums[q + 1] + ' ';
                  d = dd + (tn === 'polygon' ? 'Z' : '');
                }
              }
            } else if (tn === 'line') {
              d = `M${k.getAttribute('x1')},${k.getAttribute('y1')}L${k.getAttribute('x2')},${k.getAttribute('y2')}`;
            } else if (tn === 'circle') {
              const cx = Number(k.getAttribute('cx')), cy = Number(k.getAttribute('cy')), rr = Number(k.getAttribute('r'));
              if (rr > 0) d = `M${cx - rr},${cy}A${rr},${rr} 0 1,0 ${cx + rr},${cy}A${rr},${rr} 0 1,0 ${cx - rr},${cy}Z`;
            } else if (tn === 'ellipse') {
              const cx = Number(k.getAttribute('cx')), cy = Number(k.getAttribute('cy'));
              const rx = Number(k.getAttribute('rx')), ry = Number(k.getAttribute('ry'));
              if (rx > 0 && ry > 0) d = `M${cx - rx},${cy}A${rx},${ry} 0 1,0 ${cx + rx},${cy}A${rx},${ry} 0 1,0 ${cx - rx},${cy}Z`;
            } else if (tn === 'rect') {
              const rx0 = Number(k.getAttribute('x')) || 0, ry0 = Number(k.getAttribute('y')) || 0;
              const rw = Number(k.getAttribute('width')), rh = Number(k.getAttribute('height'));
              if (rw > 0 && rh > 0) d = `M${rx0},${ry0}H${rx0 + rw}V${ry0 + rh}H${rx0}Z`;
            }
          }
          if (!d || d.length < 12) continue;
          const fill = cs.fill && cs.fill !== 'none' ? toHex6(cs.fill) : null;
          const stroke = cs.stroke && cs.stroke !== 'none' ? toHex6(cs.stroke) : null;
          const sw = stroke ? Math.max(0.5, parseFloat(cs.strokeWidth) || 1) : 0;
          if (!fill && !stroke) continue;
          out.push({ d, fill, stroke, sw });
          if (out.length >= 60) break;                   // 再多就不是图表了
        }
        if (!out.length) return null;
        // 多色实心图形（饼图/环形图/多色柱）一个节点只能承载一种填充，硬合会变成单色块。
        // 这种情况退回整块贴图，视觉优先；单色/纯描边图形（折线、网格、面积）走矢量。
        const solidFills = new Set(out.filter(o => o.fill).map(o => o.fill));
        if (solidFills.size >= 2) return null;
        return { w, h, vbW, vbH, paths: out };
      } catch { return null; }
    };

    let count = 0;
    const MAX_NODES = 6000;
    const labelTextForControl = el => {
      if (el.labels && el.labels.length > 0) return (el.labels[0].textContent || '').trim();
      const parentLabel = el.closest('label');
      if (parentLabel) return (parentLabel.textContent || '').trim();
      const sib = el.nextElementSibling;
      if (sib && (sib.tagName === 'LABEL' || sib.tagName === 'SPAN')) return (sib.textContent || '').trim();
      return '';
    };

    // 装饰性元素（图标/图片）不承载文字，不该阻止「这段是纯文字」的判定
    const DECO_TAGS = new Set(['SVG', 'IMG', 'PICTURE', 'CANVAS', 'USE', 'PATH']);
    const hasOwnText = el => [...el.childNodes].some(n => n.nodeType === 3 && n.textContent.trim());

    const onlyInlineChildren = el => {
      if (el.children.length === 0) return true;
      return Array.from(el.children).every(ch => INLINE_TEXT_ONLY.has((ch.tagName || '').toUpperCase()) && ch.children.length === 0);
    };

    // 容器里同时有图标和裸文字（如 <a><svg/>工作台</a>）时，把裸文字提成一个 label 子节点
    const ownTextLabel = (el, rect, cs, absX, absY) => {
      const nodes = [...el.childNodes].filter(n => n.nodeType === 3 && n.textContent.trim());
      if (!nodes.length) return null;
      let minL = Infinity, minT = Infinity, maxR = -Infinity, maxB = -Infinity;
      for (const n of nodes) {
        const r = document.createRange();
        r.selectNodeContents(n);
        for (const b of r.getClientRects()) {
          if (b.width < 1 || b.height < 1) continue;
          minL = Math.min(minL, b.left); minT = Math.min(minT, b.top);
          maxR = Math.max(maxR, b.right); maxB = Math.max(maxB, b.bottom);
        }
      }
      if (!isFinite(minL)) return null;
      const text = nodes.map(n => n.textContent.trim()).join(' ').replace(/\s+/g, ' ').slice(0, 200);
      if (!text) return null;
      return {
        kind: 'label',
        text,
        x: Math.round(minL + sx - absX),
        y: Math.round(minT + sy - absY),
        w: Math.max(8, Math.round(maxR - minL)),
        h: Math.max(8, Math.round(maxB - minT)),
        color: toHex(cs.color) || '#000000',
        fontSize: Math.round(parseFloat(cs.fontSize) || 13),
        fontWeight: Number(cs.fontWeight) || 400,
        fontFamily: cs.fontFamily,
      };
    };

    // ------------------------------------------------------------------
    // 文字提取：按「视觉行」聚合子节点，并把 emoji / 图标符号从文本里剥离
    //
    // 背景：flex 容器（典型 .menu-item =
    //   <a><span class="mi">📈</span><span class="ml">负荷分析</span></a>）
    // 的 innerText 会在 flex item 之间插入 \n，于是「图标 + 文字」被判成两行文字，
    // 产物里就成了「图标漂上面、文字沉下面」的两个错位文本块。
    // 处理策略：同一视觉行 → 空格连接；真的换行 → 保留 \n。
    // 整块只有一个图标（⚡ 🔔 ☰ …）的元素 → 画成图片贴回原位，保留视觉锚点，
    // 不再留成一个漂着的符号文本块。关掉：window.__ZI_STRIP_EMOJI__ = false
    // ------------------------------------------------------------------
    const STRIP_EMOJI = typeof window !== 'undefined' && window.__ZI_STRIP_EMOJI__ === false ? false : true;
    const EMOJI_TEST = /[\p{Extended_Pictographic}\uFE0F\u200D\u20E3]/u;
    const EMOJI_GLOBAL = /[\p{Extended_Pictographic}\uFE0F\u200D\u20E3]/gu;
    const stripEmoji = s => String(s == null ? '' : s).replace(EMOJI_GLOBAL, '').replace(/\s+/g, ' ').trim();

    // 纯图标：去空白后 ≤2 个字符，且不含汉字/字母/数字（"MW"、"7"、"12%" 都不算）
    const isIconOnly = s => {
      const t = String(s == null ? '' : s).replace(/\s+/g, '');
      return t.length > 0 && t.length <= 2 && !/[\u4e00-\u9fa5A-Za-z0-9]/.test(t);
    };
    const isEmojiOnly = s => {
      const t = String(s == null ? '' : s).trim();
      return !!t && EMOJI_TEST.test(t) && stripEmoji(t) === '';
    };
    // 元素内的文字片段，各自带视觉框（文本节点用 range，元素节点用自身 rect）
    const textPieces = el => {
      const out = [];
      const addRange = node => {
        if (!node.textContent || !node.textContent.trim()) return;
        const rg = document.createRange();
        rg.selectNodeContents(node);
        const box = rg.getBoundingClientRect();
        if (!(box.height > 0 && box.width > 0)) return;
        out.push({ text: node.textContent.replace(/\s+/g, ' '), left: box.left, right: box.right, cy: box.top + box.height / 2 });
      };
      for (const node of el.childNodes) {
        if (node.nodeType === 3) { addRange(node); continue; }
        if (node.nodeType !== 1) continue;
        if (DECO_TAGS.has((node.tagName || '').toUpperCase())) continue;
        const nb = node.getBoundingClientRect();
        if (!(nb.height > 0 && nb.width > 0)) continue;
        const t = (node.children.length === 0
          ? (node.textContent || '')
          : (node.innerText || node.textContent || '')).replace(/\s+/g, ' ');
        if (!t.trim()) continue;
        out.push({ text: t, left: nb.left, right: nb.right, cy: nb.top + nb.height / 2 });
      }
      return out.filter(p => p.text.trim());
    };

    // 按「视觉行」重组容器文字：
    // 同一行（y 中心差 <= 0.55 倍字号，且各自 x 相邻）用空格连接，真的换行才保留 \n。
    // 这样 flex 容器不会再因为 innerText 插入的假换行把图标和文字拆成两行。
    // 返回 { text, rows, iconOnly }：rows = 视觉行数；iconOnly = 整块只有一个图标（该转图片）
    const labelText = (el, fontSize, cs) => {
      const fallback = (el.innerText || el.textContent || '').trim().replace(/\s+/g, ' ');
      const pieces = textPieces(el);
      if (!pieces.length) return { text: fallback, rows: fallback ? 1 : 0, iconOnly: false };
      const tol = Math.max(6, (fontSize || 13) * 0.55);
      const rows = [];
      for (const p of pieces.slice().sort((a, b) => a.cy - b.cy || a.left - b.left)) {
        const row = rows.find(r => Math.abs(r.cy - p.cy) <= tol);
        if (row) { row.n += 1; row.cy = (row.cy * (row.n - 1) + p.cy) / row.n; row.parts.push(p); }
        else rows.push({ cy: p.cy, n: 1, parts: [p] });
      }
      const lines = [];
      for (const row of rows) {
        const parts = row.parts.slice().sort((a, b) => a.left - b.left);
        let line = '';
        let prevRight = null;
        for (const p of parts) {
          const raw = String(p.text);
          const t = raw.trim();
          if (!t) continue;
          // 视觉上真有间隙、或原文本身带前导空白 → 补一个空格
          if (!line) line = t;
          else if ((prevRight !== null && p.left > prevRight + 2) || /^\s/.test(raw)) line += ' ' + t;
          else line += t;
          prevRight = p.right;
        }
        line = line.replace(/\s+/g, ' ').trim();
        if (line) lines.push(line);
      }
      const text = lines.join('\n').slice(0, 400);
      if (!text) return { text: fallback, rows: 1, iconOnly: false };
      return { text, rows: lines.length, iconOnly: lines.length === 1 && (isIconOnly(lines[0]) || isEmojiOnly(lines[0])) };
    };

    // 纯图标元素 → 画成图片（canvas 里画 emoji，Axure 侧就是一张透明底小图）
    const iconToImage = (el, rect, cs, fontSize, fontWeight) => {
      try {
        const glyph = (el.textContent || '').trim();
        if (!glyph || glyph.length > 4) return null;
        const dpr = Math.min(3, Math.max(1, Math.round(window.devicePixelRatio || 1)));
        const cw = Math.max(1, Math.round(rect.width));
        const ch = Math.max(1, Math.round(rect.height));
        const c = document.createElement('canvas');
        c.width = cw * dpr;
        c.height = ch * dpr;
        const ctx = c.getContext('2d');
        if (!ctx) return null;
        ctx.scale(dpr, dpr);
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        const fs = Math.max(8, Math.min(fontSize || 14, ch * 0.9, cw * 0.9));
        ctx.font = `${fontWeight || 400} ${fs}px ${fontFamilyOf(cs)}`;
        ctx.fillStyle = toHex(cs.color) || '#333333';
        ctx.fillText(glyph, cw / 2, ch / 2);
        // 空图保护：字体画不出 emoji 时别交白图给 Axure
        let ink = 0;
        const px = ctx.getImageData(0, 0, c.width, c.height).data;
        for (let i = 3; i < px.length; i += 4) { if (px[i] > 8 && ++ink > 20) break; }
        if (ink <= 20) return null;
        return c.toDataURL('image/png');
      } catch { return null; }
    };
    const fontFamilyOf = cs => (cs.fontFamily || 'system-ui, sans-serif');

    const parseRadius = cs => {
      const vals = [cs.borderTopLeftRadius, cs.borderTopRightRadius, cs.borderBottomRightRadius, cs.borderBottomLeftRadius]
        .map(v => parseFloat(v) || 0);
      const maxR = Math.max(...vals);
      return maxR > 0 ? Math.round(maxR) : undefined;
    };

    const extractBorders = cs => {
      const sides = [
        ['top', parseFloat(cs.borderTopWidth) || 0, toHex(cs.borderTopColor)],
        ['right', parseFloat(cs.borderRightWidth) || 0, toHex(cs.borderRightColor)],
        ['bottom', parseFloat(cs.borderBottomWidth) || 0, toHex(cs.borderBottomColor)],
        ['left', parseFloat(cs.borderLeftWidth) || 0, toHex(cs.borderLeftColor)],
      ].filter(([, w, col]) => w > 0 && col);
      if (!sides.length) return {};
      if (sides.length === 4 && sides.every(s => Math.abs(s[1] - sides[0][1]) < 0.6 && s[2] === sides[0][2])) {
        return { stroke: sides[0][2], strokeWidth: Math.max(1, Math.round(sides[0][1])) };
      }
      return {
        stroke: sides[0][2],
        strokeWidth: Math.max(1, Math.round(sides[0][1])),
        borderSides: sides.map(s => s[0]).join(' '),
      };
    };

    const walk = async (el, depth) => {
      if (!el || depth > 40 || count >= MAX_NODES) return null;
      const tag = (el.tagName || '').toUpperCase();
      if (SKIP.has(tag)) return null;
      if (el.hasAttribute && el.hasAttribute('data-zi-chart')) {
        try {
          const info = JSON.parse(el.getAttribute('data-zi-chart') || '{}');
          const rc = el.getBoundingClientRect();
          count++;
          return {
            domId: el.id || null, nav: el.getAttribute('data-zi-nav') || null, tag, kind: 'box',
            absX: Math.round(rc.left + sx), absY: Math.round(rc.top + sy),
            w: Math.max(1, Math.round(rc.width)), h: Math.max(1, Math.round(rc.height)),
            children: [
              ...(info.bars || []).map(b => ({
                kind: 'box',
                absX: Math.round(b.x + sx), absY: Math.round(b.y + sy),
                w: Math.max(1, Math.round(b.w)), h: Math.max(1, Math.round(b.h)),
                fill: toHex(b.fill) || '#4C7FE0',
              })),
              ...(info.segs || []).map(sg => ({
                kind: 'box',
                absX: Math.round(sg.x + sx), absY: Math.round(sg.y + sy),
                w: Math.max(1, Math.round(sg.w)), h: Math.max(1, Math.round(sg.h)),
                fill: toHex(sg.fill) || '#4C7FE0',
                rotation: Math.round(sg.rotate * 100) / 100,
              })),
              ...(info.axisLabels || []).map(lb => ({
                kind: 'label', text: lb.text,
                absX: Math.round(lb.x + sx), absY: Math.round(lb.y + sy),
                w: Math.max(18, Math.round(String(lb.text).length * lb.size * 0.7)),
                h: Math.round(lb.size * 1.5),
                color: '#8FA3BD', fontSize: lb.size, textAlign: lb.align,
              })),
            ],
          };
        } catch (e) {}
      }
      if (tag === 'CANVAS') {
        if (typeof window !== 'undefined') window.__canvasSeen = (window.__canvasSeen||0)+1;
        // 图表优先：若能拿到 ECharts 数据，重建成可编辑的折线/柱形段
        try {
          const zi = el.dataset && el.dataset.__zi;
          const info = zi !== undefined && window.__zisegs ? window.__zisegs[zi] : null;
          if (info && ((info.segs && info.segs.length) || (info.bars && info.bars.length))) {
            const rc = el.getBoundingClientRect();
            count++;
            return {
              domId: el.id || null, nav: el.getAttribute('data-zi-nav') || null, tag, kind: 'box',
              absX: Math.round(rc.left + sx), absY: Math.round(rc.top + sy),
              w: Math.max(1, Math.round(rc.width)), h: Math.max(1, Math.round(rc.height)),
              children: [
                ...(info.bars || []).map(b => ({
                  kind: 'box',
                  absX: Math.round(b.x + sx), absY: Math.round(b.y + sy),
                  w: Math.max(1, Math.round(b.w)), h: Math.max(1, Math.round(b.h)),
                  fill: toHex(b.fill) || '#4C7FE0',
                })),
                ...(info.segs || []).map(sg => ({
                  kind: 'box',
                  absX: Math.round(sg.x + sx), absY: Math.round(sg.y + sy),
                  w: Math.max(1, Math.round(sg.w)), h: Math.max(1, Math.round(sg.h)),
                  fill: toHex(sg.fill) || '#4C7FE0',
                  rotation: Math.round(sg.rotate * 100) / 100,
                })),
                ...(info.axisLabels || []).map(lb => ({
                  kind: 'label', text: lb.text,
                  absX: Math.round(lb.x + sx), absY: Math.round(lb.y + sy),
                  w: Math.max(18, Math.round(String(lb.text).length * lb.size * 0.7)),
                  h: Math.round(lb.size * 1.5),
                  color: '#8FA3BD', fontSize: lb.size, textAlign: lb.align,
                })),
              ],
            };
          }
        } catch (e) {}
        try {
          const r0 = el.getBoundingClientRect();
          const cw = Math.max(1, el.width || Math.round(r0.width));
          const ch = Math.max(1, el.height || Math.round(r0.height));
          const off = document.createElement('canvas');
          off.width = cw; off.height = ch;
          off.getContext('2d').drawImage(el, 0, 0, cw, ch);
          count++;
          return {
            domId: el.id || null, nav: el.getAttribute('data-zi-nav') || null, tag, kind: 'image',
            absX: Math.round(r0.left + sx), absY: Math.round(r0.top + sy),
            w: Math.max(2, Math.round(r0.width)), h: Math.max(2, Math.round(r0.height)),
            dataUrl: off.toDataURL('image/png'), alt: 'CANVAS_HIT',
          };
        } catch (e) {
          return null;
        }
      }
      const cs = getComputedStyle(el);
      if (cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity) === 0) return null;
      const rect = el.getBoundingClientRect();
      if (rect.width < 2 || rect.height < 2) return null;

      count++;
      const absX = Math.round(rect.left + sx);
      const absY = Math.round(rect.top + sy);
      const w = Math.max(2, Math.round(rect.width));
      const h = Math.max(2, Math.round(rect.height));

      const bgImg = cs.backgroundImage && cs.backgroundImage !== 'none' && cs.backgroundImage.includes('gradient')
        ? cs.backgroundImage
        : null;
      // 大面积渐变元素本身就是背景层（已单独截图垫底），fill 置空让截图透出来
      const vpArea = Math.max(1, (window.__ziVpW || 1280) * (window.__ziVpH || 900));
      const isBgLayer = !!bgImg && (rect.width * rect.height) >= vpArea * 0.6;
      // 线性渐变走 Axure 原生渐变填充；解析不了（radial/conic）才退回把 CSS 串当填充色
      const gradient = normGradient(bgImg);
      const fill = isBgLayer ? undefined : (gradient ? toHex(cs.backgroundColor) : (bgImg || toHex(cs.backgroundColor)));
      const radius = parseRadius(cs);
      const borders = extractBorders(cs);
      const shadow = cs.boxShadow && cs.boxShadow !== 'none' ? cs.boxShadow : undefined;
      const shadows = parseBoxShadow(cs.boxShadow);
      const opacity = parseFloat(cs.opacity) < 0.99 ? Number(parseFloat(cs.opacity).toFixed(2)) : undefined;
      const color = toHex(cs.color);
      const fontSize = Math.max(10, Math.round(parseFloat(cs.fontSize) || 14));
      const rawWeight = parseInt(cs.fontWeight, 10);
      const fontWeight = Number.isFinite(rawWeight) ? rawWeight : 400;
      const rawLh = parseFloat(cs.lineHeight);
      const lineHeight = Number.isFinite(rawLh) && rawLh > 0 ? Math.round(rawLh) : undefined;
      const textAlign = ['center', 'right', 'left'].includes(cs.textAlign) ? cs.textAlign : undefined;
      const fontFamily = (cs.fontFamily || '').split(',')[0]?.replace(/["']/g, '').trim() || undefined;

      // canvas 无法提取结构，整块截图后当图片贴入，避免出现空白区
      if (tag === 'CANVAS') {
        const dataUrl = await (async () => {
          try {
            const cw = Math.max(1, el.width || w);
            const ch = Math.max(1, el.height || h);
            const off = document.createElement('canvas');
            off.width = cw; off.height = ch;
            off.getContext('2d').drawImage(el, 0, 0, cw, ch);
            return off.toDataURL('image/png');
          } catch { return null; }
        })();
        if (dataUrl) {
          return {
            domId: el.id || null, nav: el.getAttribute('data-zi-nav') || null, tag, absX, absY, w, h,
            kind: 'image', dataUrl, alt: 'CANVAS_HIT',
            ...(radius !== undefined ? { radius } : {}),
          };
        }
      }

      const base = {
        domId: el.id || null, nav: el.getAttribute('data-zi-nav') || null,
        tag,
        absX,
        absY,
        w,
        h,
        ...(fill ? { fill } : {}),
        ...(radius !== undefined ? { radius } : {}),
        ...borders,
        ...(shadow ? { shadow } : {}),
        ...(shadows ? { shadows } : {}),
        ...(gradient ? { gradient } : {}),
        ...(opacity !== undefined ? { opacity } : {}),
      };

      // 纯图标 → 图片：image 类型不接受填充/圆角/描边这些盒子属性，带上会编译失败
      const iconNode = dataUrl => ({
        domId: base.domId, nav: base.nav || null, tag: base.tag,
        absX: base.absX, absY: base.absY, w: base.w, h: base.h,
        kind: 'image', dataUrl, alt: 'emoji-icon',
      });

      if (tag === 'HR') {
        return { ...base, kind: 'divider', color: borders.stroke || fill || '#CBD5E1' };
      }
      if (tag === 'IMG') {
        const dataUrl = await imgToDataUrl(el);
        return { ...base, kind: 'image', dataUrl, alt: el.alt || '' };
      }
      if (tag === 'SVG') {
        const vec = svgToPaths(el);
        if (vec) {
          const vecNode = { ...base, kind: 'vector', ...vec };
          // SVG 里的 <text>（典型：坐标轴标签 "0:00"）不能被 vector 吞掉，
          // 单独生成文字节点随 vector 一起返回。
          const tNodes = [];
          for (const t of el.querySelectorAll('text')) {
            const txt = (t.textContent || '').trim();
            if (!txt) continue;
            const tb = t.getBoundingClientRect();
            if (tb.width < 1 || tb.height < 1) continue;
            const tcs = getComputedStyle(t);
            const tfill = toHex(tcs.fill || t.getAttribute('fill') || 'rgb(17,24,39)');
            tNodes.push({
              domId: null, nav: null, tag: 'SPAN', kind: 'label',
              absX: Math.round(tb.left + sx), absY: Math.round(tb.top + sy),
              x: tb.left - rect.left, y: tb.top - rect.top,
              w: Math.ceil(tb.width), h: Math.ceil(tb.height),
              text: txt,
              color: tfill,
              fontSize: Math.round(parseFloat(tcs.fontSize) || 12),
              fontWeight: parseInt(tcs.fontWeight, 10) || 400,
              textPaddingX: 0,
            });
          }
          return tNodes.length ? [vecNode, ...tNodes] : vecNode;
        }
        const dataUrl = await svgToDataUrl(el);
        return { ...base, kind: 'image', dataUrl, isSvg: true };
      }
      if (tag === 'INPUT') {
        const itype = (el.type || 'text').toLowerCase();
        if (itype === 'hidden') return null;
        if (itype === 'checkbox' || itype === 'radio') {
          const text = labelTextForControl(el) || (itype === 'checkbox' ? '复选框' : '单选项');
          const labelEl = (el.labels && el.labels[0]) || el.closest('label')
            || (el.nextElementSibling && (el.nextElementSibling.tagName === 'LABEL' || el.nextElementSibling.tagName === 'SPAN') ? el.nextElementSibling : null);
          const labelBox = labelEl ? labelEl.getBoundingClientRect() : null;
          const estTextW = Array.from(text).reduce((sum, ch) => sum + (ch.charCodeAt(0) > 127 ? fontSize * 1.15 : fontSize * 0.65), 0);
          const ctrlW = Math.max(base.w, labelBox ? Math.ceil(labelBox.width) + 16 : 0, Math.ceil(estTextW + 32), 48);
          const ctrlH = Math.max(base.h, labelBox ? Math.ceil(labelBox.height) : 0, 24);
          return {
            ...base,
            w: ctrlW,
            h: ctrlH,
            kind: itype,
            checked: Boolean(el.checked),
            text,
            ...(itype === 'radio' && el.name ? { group: el.name } : {}),
            ...(el.disabled ? { disabled: true } : {}),
            ...(color ? { color } : {}),
            fontSize,
          };
        }
        if (itype === 'button' || itype === 'submit' || itype === 'reset') {
          return {
            ...base,
            kind: 'button',
            text: el.value || '按钮',
            ...(color ? { color } : {}),
            fontSize,
            fontWeight,
            ...(el.disabled ? { disabled: true } : {}),
          };
        }
        return {
          ...base,
          kind: 'input',
          value: el.value || '',
          placeholder: el.placeholder || '',
          ...(el.maxLength > 0 ? { maxLength: el.maxLength } : {}),
          ...(el.disabled ? { disabled: true } : {}),
          ...(color ? { color } : {}),
          fontSize,
        };
      }
      if (tag === 'TEXTAREA') {
        return {
          ...base,
          kind: 'input',
          multiline: true,
          value: el.value || '',
          placeholder: el.placeholder || '',
          ...(el.maxLength > 0 ? { maxLength: el.maxLength } : {}),
          ...(el.disabled ? { disabled: true } : {}),
          ...(color ? { color } : {}),
          fontSize,
        };
      }
      if (tag === 'SELECT') {
        const options = Array.from(el.options).map(o => (o.textContent || '').trim()).filter(Boolean);
        return {
          ...base,
          kind: 'combobox',
          options: options.length ? options : ['选项1'],
          selectedIndex: el.selectedIndex >= 0 ? el.selectedIndex : 0,
          ...(el.disabled ? { disabled: true } : {}),
          ...(color ? { color } : {}),
          fontSize,
        };
      }
      if (tag === 'BUTTON' || el.getAttribute('role') === 'button' || (tag === 'A' && onlyInlineChildren(el))) {
        const lt = labelText(el, fontSize, cs);
        // 纯图标按钮（🔄 🔔 …）：画成图片贴回原位，不要留一个「按钮」字样
        if (lt.iconOnly && STRIP_EMOJI) {
          const dataUrl = iconToImage(el, rect, cs, fontSize, fontWeight);
          if (dataUrl) return iconNode(dataUrl);
        }
        const txt = lt.text.replace(/\n+/g, ' ').slice(0, 120);
        // 完全透明的“按钮”（典型是深色侧边栏里的菜单项）转成文字，否则会渲染成白底块盖住背景
        const bareBtn = !fill && !borders.stroke && !(cs.backgroundImage && cs.backgroundImage !== 'none') && !shadow;
        if (bareBtn && txt) {
          return {
            ...base, kind: 'label', text: txt,
            ...(color ? { color } : {}), fontSize, fontWeight,
            ...(lineHeight ? { lineHeight } : {}),
            ...(fontFamily ? { fontFamily } : {}),
            textPaddingX: 0,
          };
        }
        if (txt || el.children.length === 0) {
          return {
            ...base,
            kind: 'button',
            text: txt || '按钮',
            ...(color ? { color } : {}),
            fontSize,
            fontWeight,
            ...(fontFamily ? { fontFamily } : {}),
            ...(el.disabled ? { disabled: true } : {}),
          };
        }
      }

      // label 包着隐藏的原生 checkbox/radio（视觉由 CSS 画）：转成原生控件，别当纯文本
      if (tag === 'LABEL' && !el.getAttribute('for')) {
        const ci = el.querySelector('input[type=checkbox],input[type=radio]');
        if (ci) {
          const itype = (ci.type || '').toLowerCase();
          const lt = labelText(el, fontSize, cs);
          const text = String(lt.text || '').replace(/^[\s☑☐✓✔✗✕■□●○]+/, '').replace(/\s+/g, ' ').trim() || (itype === 'radio' ? '单选项' : '复选框');
          return {
            ...base,
            kind: itype,
            checked: Boolean(ci.checked),
            text,
            ...(itype === 'radio' && ci.name ? { group: ci.name } : {}),
            ...(ci.disabled ? { disabled: true } : {}),
            ...(color ? { color } : {}),
            fontSize,
          };
        }
      }
      if (onlyInlineChildren(el)) {
        const lt = labelText(el, fontSize, cs);
        const txt = lt.text;
        if (txt && !el.closest('label[for]')) {
          // 「☑ 站内消息」这类用字符画出来的复选框：不转成文字，转成原生复选框，
          // 否则文字按宽度重排会错位（系统设置页踩过）
          {
            const _m = txt.match(/^\s*([☑☐✓✔✗✕■□●○])\s*(.*)$/);
            if (_m) {
              return {
                ...base,
                kind: 'checkbox',
                text: (_m[2] || '选项').replace(/\s+/g, ' ').slice(0, 60),
                checked: /[☑✓✔■●]/.test(_m[1]),
                ...(color ? { color } : {}),
                fontSize,
              };
            }
          }
          // 纯图标（⚡ 🔔 ☰ 🌙 …）：转成图片，别留成一个漂着的符号文本块
          if (lt.iconOnly && STRIP_EMOJI) {
            const dataUrl = iconToImage(el, rect, cs, fontSize, fontWeight);
            if (dataUrl) return iconNode(dataUrl);
          }
          const range = document.createRange();
          range.selectNodeContents(el);
          const ink = range.getBoundingClientRect();
          const padL = parseFloat(cs.paddingLeft) || 0;
          const padR = parseFloat(cs.paddingRight) || 0;
          const rawSpans = [...el.childNodes].map(child => {
            const style = child.nodeType === Node.ELEMENT_NODE ? getComputedStyle(child) : cs;
            return { text: child.textContent.replace(/\s+/g, ' '), fontSize: Math.round(parseFloat(style.fontSize) || fontSize),
              fontWeight: Number(style.fontWeight) || fontWeight, color: toHex(style.color) || color || '#000000' };
          }).filter(span => span.text);
          const spans = [];
          let pendingSpace = '';
          for (const span of rawSpans) {
            if (!span.text.trim()) {
              if (spans.length) pendingSpace = ' ';
              continue;
            }
            // 纯图标片段（⚡ 🔔 🖥️ …）不单独成一个 run：Axure 一个文本元件只能一种样式，
            // 单独成 run 会被编译拆成一个独立的符号元件，行内图标就变成漂着的孤儿。
            // 并进相邻文本、跟着正文一起排，位置才不会错开。
            if (STRIP_EMOJI && isIconOnly(span.text)) {
              pendingSpace = '';
              if (spans.length) spans[spans.length - 1] = { ...spans[spans.length - 1], text: spans[spans.length - 1].text + span.text.trim() };
              else spans.push({ ...span, text: span.text.trim() });
              continue;
            }
            const nextText = pendingSpace ? pendingSpace + span.text.trimStart() : span.text;
            pendingSpace = '';
            spans.push({ ...span, text: nextText });
          }
          const largestFont = Math.max(fontSize, ...spans.map(span => span.fontSize));
          // 剥过 emoji 的块按「视觉行数」定段落，别再被 emoji 撑高的行框骗成 paragraph
          // flex 容器里 range 的 ink 高度等于整行框（容易被图标撑高），只有视觉多行才算段落
          const isFlexLike = /flex|grid/.test(cs.display || '');
          const isPara = lt.rows > 1 || (!isFlexLike && ink.height > largestFont * 1.65);
          const distinct = new Set(spans.map(({ fontSize, fontWeight, color }) => [fontSize, fontWeight, color].join('/')));
          const extraW = !isPara ? Math.max(w, Math.ceil(ink.width + padL + padR + 2)) : w;
          const parentRect = el.parentElement?.getBoundingClientRect?.();
          const flushRight = Boolean(parentRect && parentRect.width > 0 && Math.abs(parentRect.right - rect.right) <= 2 && rect.left - parentRect.left > 24);
          const adjAbsX = extraW > w && flushRight ? Math.max(Math.round(parentRect.left + sx), absX - (extraW - w)) : absX;
          return {
            ...base,
            absX: adjAbsX,
            w: extraW,
            textPaddingX: fill || borders.stroke ? Math.round((padL + padR) / 2) : 0,
            ...(distinct.size > 1 ? { spans } : {}),
            kind: isPara ? 'paragraph' : 'label',
            text: txt,
            ...(color ? { color } : {}),
            fontSize,
            fontWeight,
            ...(lineHeight ? { lineHeight } : {}),
            ...(textAlign ? { textAlign } : (flushRight && !isPara ? { textAlign: 'right' } : {})),
            ...(fontFamily ? { fontFamily } : {}),
          };
        }
      }

      const children = [];
      for (const ch of el.children) {
        const parsed = await walk(ch, depth + 1);
        if (Array.isArray(parsed)) children.push(...parsed.filter(Boolean));
        else if (parsed) children.push(parsed);
      }
      // 容器自己带着裸文字（典型：<a><svg/>工作台</a>）时补一个文字节点，避免文字整体丢失
      if (children.length > 0 && hasOwnText(el)) {
        const own = ownTextLabel(el, rect, cs, absX, absY);
        if (own) children.push({
          domId: null, nav: el.getAttribute('data-zi-nav') || null, tag: 'SPAN', kind: 'label',
          absX: absX + own.x, absY: absY + own.y,
          x: own.x, y: own.y, w: own.w, h: own.h,
          text: own.text, color: own.color,
          fontSize: own.fontSize, fontWeight: own.fontWeight,
          ...(own.fontFamily ? { fontFamily: own.fontFamily } : {}),
          textPaddingX: 0,
        });
      }
      if (!children.length && !fill && !borders.stroke && !shadow && !shadows && !gradient) return null;
      return { ...base, kind: 'box', children };
    };

    const bodyCs = getComputedStyle(document.body);
    const content = [...document.body.children].filter(el => !SKIP.has(el.tagName)).map(el => el.getBoundingClientRect())
      .filter(r => r.width > 0 && r.height > 0);
    const contentBounds = content.length ? {
      x: Math.min(...content.map(r => r.left)) + sx,
      y: Math.min(...content.map(r => r.top)) + sy,
      right: Math.max(...content.map(r => r.right)) + sx,
      bottom: Math.max(...content.map(r => r.bottom)) + sy,
    } : null;
    const behaviors = [];
    for (const el of document.querySelectorAll('[onclick], [onchange], [oninput], [onsubmit], a[href]')) {
      for (const trigger of ['onclick', 'onchange', 'oninput', 'onsubmit']) {
        if (el.hasAttribute(trigger)) behaviors.push({ nodeId: el.id || null, trigger, code: el.getAttribute(trigger).slice(0, 2048) });
      }
      if (el.matches('a[href]')) behaviors.push({ nodeId: el.id || null, trigger: 'href', code: el.getAttribute('href') });
    }
    const listener = /getElementById\(\s*['"]([^'"]+)['"]\s*\)\s*\.\s*addEventListener\(\s*['"]([a-z]+)['"]/gi;
    for (const script of document.scripts) {
      for (const binding of script.textContent.matchAll(listener)) {
        behaviors.push({ nodeId: binding[1], trigger: binding[2], code: binding[0], scriptListener: true });
      }
    }
    // 预先提取图表数据：ECharts / Chart.js / Highcharts / 像素兜底
  try {
    (function analyzeCharts() {
      const out = {};
      const cssColor = (c) => {
        if (!c) return '#4C7FE0';
        if (typeof c === 'string') return c;
        if (Array.isArray(c)) return typeof c[0] === 'string' ? c[0] : '#4C7FE0';
        if (c.colorStops && c.colorStops[0]) return c.colorStops[0].color || '#4C7FE0';
        return '#4C7FE0';
      };
      const toSegs = (pts, color, rc, segs) => {
        for (let i = 0; i < pts.length - 1; i++) {
          const a = pts[i], b = pts[i + 1];
          if (!a || !b || a[0] == null || b[0] == null) continue;
          const dx = b[0] - a[0], dy = b[1] - a[1];
          const L = Math.hypot(dx, dy);
          if (L < 0.5) continue;
          const ang = Math.atan2(dy, dx) * 180 / Math.PI;
          const L2 = L + 1.2;
          segs.push({
            x: rc.left + (a[0] + b[0]) / 2 - L2 / 2,
            y: rc.top + (a[1] + b[1]) / 2 - 1.2,
            w: L2, h: 2.4, rotate: ang, fill: color,
          });
        }
      };

      const CHART_PALETTE = ['#5470c6', '#91cc75', '#fac858', '#ee6666', '#73c0de', '#3ba272', '#fc8452', '#9a60b4', '#ea7ccc'];

      // 扇区近似：Axure 没有真圆弧，用一组绕圆心旋转的细矩形拼圆环/扇形（能看出形状即可）
      // cx/cy = 圆心（canvas 内坐标），r0 = 内半径，rr = 外半径，a0/a1 = 起止角（弧度）
      const pieWedges = (cx, cy, r0, rr, a0, a1, color, rc, segs) => {
        const inner = Math.max(0, Math.min(r0, rr));
        const outer = Math.max(r0, rr);
        const span = a1 - a0;
        if (!(outer - inner > 0.5) || Math.abs(span) < 0.02) return;
        const rm = (inner + outer) / 2;
        const radial = outer - inner;
        const n = Math.max(3, Math.min(12, Math.ceil(Math.abs(span) * 180 / Math.PI / 8)));
        const step = span / n;
        for (let k = 0; k < n; k++) {
          const mid = a0 + step * (k + 0.5);
          const px = cx + rm * Math.cos(mid);
          const py = cy + rm * Math.sin(mid);
          const arc = Math.max(2.5, rm * Math.abs(step) * 1.45);
          segs.push({
            x: rc.left + px - radial / 2,
            y: rc.top + py - arc / 2,
            w: Math.max(2, radial),
            h: arc,
            rotate: Math.round(mid * 180 / Math.PI * 100) / 100,
            fill: color,
          });
        }
      };

      // ECharts 饼/环图：优先用内部布局 getItemLayout（拿得到真实圆心、内外半径、角度），
      // 拿不到就按 startAngle/clockwise/radius/center 自己算占比
      const readEchartsPie = (inst, si, sr, rc, res, palette) => {
        const data = Array.isArray(sr.data) ? sr.data : [];
        if (!data.length) return;
        const pct = v => {
          if (v === null || v === undefined) return NaN;
          if (typeof v === 'number') return v;
          const m = String(v).match(/(-?[\d.]+)%/);
          return m ? Number(m[1]) / 100 : NaN;
        };
        let layouts = null;
        try {
          const sm = inst.getModel().getSeriesByIndex(si);
          const sd = sm && sm.getData && sm.getData();
          if (sd) layouts = data.map((_, i) => { try { return sd.getItemLayout(i); } catch (e) { return null; } });
        } catch (e) {}
        const usable = Array.isArray(layouts) && layouts.some(l => l && l.cx !== undefined && l.cy !== undefined);
        if (!usable) {
          const total = data.reduce((sum, d) => sum + Math.max(0, Number((d && d.value) || 0)), 0) || 1;
          const R = Math.min(rc.width, rc.height) / 2;
          const cxp = pct(sr.center && sr.center[0]);
          const cyp = pct(sr.center && sr.center[1]);
          const cx = isNaN(cxp) ? rc.width / 2 : cxp * rc.width;
          const cy = isNaN(cyp) ? rc.height / 2 : cyp * rc.height;
          const radius = Array.isArray(sr.radius) ? sr.radius : [0, sr.radius === undefined || sr.radius === null ? '75%' : sr.radius];
          const rad0 = pct(radius[0]);
          const rad1 = pct(radius[1]);
          const r0 = isNaN(rad0) ? 0 : rad0 * R;
          const r1 = isNaN(rad1) ? R * 0.75 : rad1 * R;
          const dir = sr.clockwise === false ? -1 : 1;
          let a = ((sr.startAngle === undefined || sr.startAngle === null ? 90 : Number(sr.startAngle)) * Math.PI) / 180;
          layouts = data.map(d => {
            const span = (Math.max(0, Number((d && d.value) || 0)) / total) * Math.PI * 2 * dir;
            const seg = { cx, cy, r0, r: r1, startAngle: a, endAngle: a + span };
            a += span;
            return seg;
          });
        }
        data.forEach((d, i) => {
          const L = layouts[i];
          if (!L || L.cx === undefined || L.cy === undefined) return;
          const item = d && typeof d === 'object' ? d : {};
          const fill = (item.itemStyle && item.itemStyle.color) || palette[i % palette.length];
          const s0 = Math.min(L.startAngle, L.endAngle);
          const s1 = Math.max(L.startAngle, L.endAngle);
          pieWedges(L.cx, L.cy, L.r0 || 0, L.r || L.outerRadius || 0, s0, s1, cssColor(fill), rc, res.segs);
        });
      };

      // ① ECharts
      const readEcharts = (inst, rc, res) => {
        const o = inst.getOption();
        (o.series || []).forEach((sr, si) => {
          const palette = (Array.isArray(o.color) && o.color.length ? o.color : CHART_PALETTE);
          if (sr.type === 'pie') { try { readEchartsPie(inst, si, sr, rc, res, palette); } catch (e) {} return; }
          const col = cssColor((sr.lineStyle && sr.lineStyle.color) || (sr.itemStyle && sr.itemStyle.color) || sr.color);
          if (sr.type === 'line') {
            const pts = [];
            (sr.data || []).forEach((v, i) => {
              const val = (v && typeof v === 'object') ? v.value : v;
              try { const xy = inst.convertToPixel({ seriesIndex: si }, [i, val]); if (xy) pts.push(xy); } catch (e) {}
            });
            toSegs(pts, col, rc, res.segs);
          } else if (sr.type === 'bar') {
            (sr.data || []).forEach((v, i) => {
              const val = (v && typeof v === 'object') ? v.value : v;
              try {
                const a = inst.convertToPixel({ seriesIndex: si }, [i, 0]);
                const b = inst.convertToPixel({ seriesIndex: si }, [i, val]);
                if (!a || !b) return;
                const top = Math.min(a[1], b[1]), h = Math.abs(a[1] - b[1]);
                if (h <= 1) return;
                const nb = Math.max(1, (sr.data || []).length);
                const bw = Math.max(4, Math.min(48, (rc.width / nb) * 0.55));
                res.bars.push({ x: rc.left + b[0] - bw / 2, y: rc.top + top, w: bw, h: h, fill: col });
              } catch (e) {}
            });
          }
        });
        // 坐标轴标签
        try {
          const xa = (o.xAxis || [])[0];
          const ya = (o.yAxis || [])[0];
          if (xa && xa.data && xa.data.length) {
            const total = xa.data.length;
            const step = total > 8 ? Math.ceil(total / 8) : 1;
            xa.data.forEach((t, i) => {
              if (i % step !== 0 && i !== total - 1) return;
              try {
                const px = inst.convertToPixel({ xAxisIndex: 0 }, i);
                if (px !== null && px !== undefined) {
                  res.axisLabels.push({ text: String(t), x: rc.left + px, y: rc.bottom - 14, align: 'center', size: 10 });
                }
              } catch (e) {}
            });
          }
          if (ya) {
            let min = ya.min !== undefined && ya.min !== null ? Number(ya.min) : null;
            let max = ya.max !== undefined && ya.max !== null ? Number(ya.max) : null;
            if (min === null || max === null) {
              try {
                const mdl = inst.getModel().getComponent('yAxis', 0);
                const ext = mdl.axis.scale.getExtent();
                if (min === null) min = ext[0];
                if (max === null) max = ext[1];
              } catch (e) {}
            }
            if (min !== null && max !== null) {
              for (let i = 0; i <= 5; i++) {
                const v = min + (max - min) * (i / 5);
                try {
                  const py = inst.convertToPixel({ yAxisIndex: 0 }, v);
                  if (py !== null && py !== undefined) {
                    res.axisLabels.push({ text: String(Math.round(v * 10) / 10), x: rc.left + 2, y: rc.top + py - 6, align: 'left', size: 10 });
                  }
                } catch (e) {}
              }
            }
          }
        } catch (e) {}
      };

      // ② Chart.js
      const readChartJs = (ch, rc, res) => {
        (ch.data && ch.data.datasets || []).forEach((d, di) => {
          let meta = null;
          try { meta = ch.getDatasetMeta(di); } catch (e) { return; }
          if (!meta || meta.hidden) return;
          const type = meta.type || (ch.config && ch.config.type) || 'line';
          const col = cssColor(d.borderColor || d.backgroundColor);
          if (type === 'line') {
            const pts = (meta.data || []).map(el => {
              try { const p = el.getProps ? el.getProps(['x', 'y'], true) : el; return [p.x, p.y]; } catch (e) { return null; }
            });
            toSegs(pts, col, rc, res.segs);
          } else if (type === 'bar') {
            (meta.data || []).forEach(el => {
              try {
                const p = el.getProps ? el.getProps(['x', 'y', 'base', 'width', 'height'], true) : el;
                const w = p.width || el.width || 0;
                const base = p.base != null ? p.base : p.y;
                const top = Math.min(p.y, base), h = Math.abs(p.y - base);
                if (w > 1 && h > 1) res.bars.push({ x: rc.left + p.x - w / 2, y: rc.top + top, w: w, h: h, fill: col });
              } catch (e) {}
            });
          } else if (type === 'pie' || type === 'doughnut' || type === 'polarArea') {
            // 饼/环：每个数据元拿到圆心、内外半径、起止角，拼成一组旋转矩形近似扇区
            (meta.data || []).forEach((el, i) => {
              try {
                const p = el.getProps
                  ? el.getProps(['x', 'y', 'startAngle', 'endAngle', 'innerRadius', 'outerRadius'], true)
                  : el;
                const bg = d.backgroundColor;
                const fill = cssColor(Array.isArray(bg) ? bg[i] : (bg || d.borderColor));
                const a0 = Math.min(p.startAngle || 0, p.endAngle || 0);
                const a1 = Math.max(p.startAngle || 0, p.endAngle || 0);
                pieWedges(p.x || 0, p.y || 0, p.innerRadius || 0, p.outerRadius || 0, a0, a1, fill, rc, res.segs);
              } catch (e) {}
            });
          }
        });
        // 坐标轴刻度
        try {
          const sx = ch.scales && ch.scales.x, sy = ch.scales && ch.scales.y;
          if (sx && sx.ticks) {
            const list = sx.ticks;
            const step = list.length > 8 ? Math.ceil(list.length / 8) : 1;
            list.forEach((t, i) => {
              if (i % step !== 0 && i !== list.length - 1) return;
              try {
                const px = sx.getPixelForValue(t.value);
                if (px != null) res.axisLabels.push({ text: String(t.label != null ? t.label : t.value), x: rc.left + px, y: rc.bottom - 13, align: 'center', size: 10 });
              } catch (e) {}
            });
          }
          if (sy && sy.ticks) {
            sy.ticks.forEach(t => {
              try {
                const py = sy.getPixelForValue(t.value);
                if (py != null) res.axisLabels.push({ text: String(t.label != null ? t.label : t.value), x: rc.left + 2, y: rc.top + py - 6, align: 'left', size: 10 });
              } catch (e) {}
            });
          }
        } catch (e) {}
      };

      // ③ Highcharts
      const readHighcharts = (hc, rc, res) => {
        (hc.series || []).forEach(s => {
          const col = cssColor(s.color);
          const pts = (s.points || []).filter(p => p && p.plotX != null && p.plotY != null);
          const t = s.type || 'line';
          if (t === 'line' || t === 'spline' || t === 'area' || t === 'areaspline') {
            toSegs(pts.map(p => [p.plotX, p.plotY]), col, rc, res.segs);
          } else if (t === 'column' || t === 'bar') {
            pts.forEach(p => {
              const sa = p.shapeArgs || {};
              const w = sa.width || 12;
              const h = Math.abs(sa.height || 0) || Math.abs(p.barH || 0);
              if (h > 1 && w > 1) {
                res.bars.push({
                  x: rc.left + (sa.x != null ? sa.x : p.plotX - w / 2),
                  y: rc.top + (sa.y != null ? sa.y : p.plotY),
                  w: w, h: h, fill: col,
                });
              }
            });
          }
        });
      };

      // ④ 像素兜底：只识别柱状图（纯色底 + 竖向色块），折线精度不足不猜
      // 像素兜底：只在「看起来确实是一组分立的柱子」时才提取。
      // 折线、面积、饼环这些连续图形按列切会切出一排竖条，比贴图难看得多，
      // 所以宁可放弃（返回空，交给后面的整块截图兜底），也不硬凑。
      const readPixels = (cv, rc, res) => {
        if (res.segs.length || res.bars.length) return;
        let ctx = null;
        try { ctx = cv.getContext('2d', { willReadFrequently: true }); } catch (e) { return; }
        if (!ctx) return;
        const W = cv.width, H = cv.height;
        if (W < 60 || H < 60) return;
        let d = null;
        try { d = ctx.getImageData(0, 0, W, H).data; } catch (e) { return; }
        if (!d || d.length < W * H * 4) return;
        const k = (W / rc.width) || 1;
        // 背景色取四角里最亮的那个（图表区四角通常是底色，不会被图形占满）
        const corners = [[2, 2], [W - 3, 2], [2, H - 3], [W - 3, H - 3]];
        let br = 255, bg = 255, bb = 255, bestLum = -1;
        for (const [cx0, cy0] of corners) {
          const i = (cy0 * W + cx0) * 4;
          const lum = d[i] + d[i + 1] + d[i + 2];
          if (lum > bestLum) { bestLum = lum; br = d[i]; bg = d[i + 1]; bb = d[i + 2]; }
        }
        const diff = (i) => Math.max(Math.abs(d[i] - br), Math.abs(d[i + 1] - bg), Math.abs(d[i + 2] - bb));
        const isInk = (i) => diff(i) > 16;

        // 逐列墨迹数
        const colCount = new Int32Array(W);
        let inkTotal = 0;
        for (let x = 0; x < W; x++) {
          let c = 0;
          for (let y = 0; y < H; y++) { if (isInk((y * W + x) * 4)) c++; }
          colCount[x] = c; inkTotal += c;
        }
        // 整片都在画东西 → 连续图形（折线/面积/散点），不是柱子
        if (inkTotal > W * H * 0.78) return;   // 网格线/轴标签也算墨迹，放宽

        const thr = Math.max(6, H * 0.08);
        const segsX = [];
        let x0 = -1;
        for (let x = 0; x <= W; x++) {
          const on = x < W && colCount[x] > thr;
          if (on && x0 < 0) x0 = x;
          if ((!on || x === W) && x0 >= 0) { segsX.push([x0, x]); x0 = -1; }
        }
        // 柱子少于 2 根、或者多到像噪点，都不认
        if (segsX.length < 2 || segsX.length > 80) return;

        const bars = [];
        for (const [sx, ex] of segsX) {
          const w = ex - sx;
          if (w < 12 || w > 140) continue;      // 太窄（轴标签文字）或过宽，跳过
          // 逐行判断这一列区间里有没有墨迹
          const rowInk = new Uint8Array(H);
          for (let y = 0; y < H; y++) {
            let c = 0;
            for (let x = sx; x < ex; x++) if (isInk((y * W + x) * 4)) c++;
            rowInk[y] = c > (ex - sx) * 0.5 ? 1 : 0;   // 过半算实心行，排除细网格线
          }
          let bot = -1;
          for (let y = H - 1; y >= 0; y--) if (rowInk[y]) { bot = y; break; }
          if (bot < 0) continue;
          let top = bot;
          let gap = 0;
          for (let y = bot; y >= 0; y--) {
            if (rowInk[y]) { top = y; gap = 0; }
            else if (++gap > 3) break;                  // 连续 4 行空 → 柱顶
          }
          const h = bot - top;
          if (h < 18) continue;                 // 太矮（刻度文字/圆点）
          // 柱子应该是实心的：框内墨迹占比够高
          let ink = 0;
          for (let y = top; y <= bot; y++) {
            for (let x = sx; x < ex; x++) { if (isInk((y * W + x) * 4)) ink++; }
          }
          const fillRatio = ink / Math.max(1, w * (h + 1));
          if (fillRatio < 0.35) continue;       // 太稀，是线条不是柱体
          // 颜色取框内众数（量化到每通道 16 级），比取中点稳
          const bucket = new Map();
          for (let y = top; y <= bot; y += 2) {
            for (let x = sx; x < ex; x += 2) {
              const i = (y * W + x) * 4;
              if (!isInk(i)) continue;
              const key = ((d[i] >> 4) << 8) | ((d[i + 1] >> 4) << 4) | (d[i + 2] >> 4);
              const b = bucket.get(key) || { n: 0, r: 0, g: 0, b: 0 };
              b.n++; b.r += d[i]; b.g += d[i + 1]; b.b += d[i + 2];
              bucket.set(key, b);
            }
          }
          let top1 = null;
          for (const b of bucket.values()) if (!top1 || b.n > top1.n) top1 = b;
          if (!top1) continue;
          const mr = top1.r / top1.n, mg = top1.g / top1.n, mb = top1.b / top1.n;
          // 接近白/接近页面底色的块不是图表柱体（按钮、卡片、底板）
          const isNearWhite = mr > 244 && mg > 244 && mb > 244;
          const isNearBg = Math.max(Math.abs(mr - br), Math.abs(mg - bg), Math.abs(mb - bb)) < 24;
          if (isNearWhite || isNearBg) continue;
          const hex = '#' + [top1.r / top1.n, top1.g / top1.n, top1.b / top1.n]
            .map(v => Math.round(v).toString(16).padStart(2, '0')).join('');
          bars.push({ x: rc.left + sx / k, y: rc.top + top / k, w: w / k, h: h / k, fill: hex });
        }
        // 护栏：漏掉太多就不认（宁可整块贴图保视觉，也不交一张缺柱子的图）
        const covered = bars.reduce((a, b) => a + b.w, 0);
        const span = bars.length ? (Math.max(...bars.map(b => b.x + b.w)) - Math.min(...bars.map(b => b.x))) : 0;
        // 严格护栏：柱数够多、柱间有空隙、覆盖够宽。宁可整块贴图保视觉，也不交一张缺柱子的图。
        const okCoverage = bars.length >= 4 && covered / Math.max(1, span) > 0.18 && covered / rc.width > 0.12;
        if (okCoverage) res.bars = bars;

        // 折线像素拟合已撤：指标零变化、判据不可靠，改走 SVG 直通（见 svgToPaths）
      };

      [...document.querySelectorAll('canvas')].forEach((cv, idx) => {
        cv.dataset.__zi = String(idx);
        const rc = cv.getBoundingClientRect();
        const res = { segs: [], bars: [], axisLabels: [] };
        let inst = null, node = cv;
        for (let k = 0; k < 6 && node && !inst; k++) {
          try { inst = (window.echarts && window.echarts.getInstanceByDom(node)) || null; } catch (e) {}
          node = node.parentElement;
        }
        try {
          if (inst) {
            readEcharts(inst, rc, res);
          } else if (window.Chart && typeof window.Chart.getChart === 'function') {
            const ch = window.Chart.getChart(cv);
            if (ch) readChartJs(ch, rc, res);
          } else if (window.Highcharts && Array.isArray(window.Highcharts.charts)) {
            const hc = window.Highcharts.charts.find(c => c && c.container && c.container.contains(cv));
            if (hc) readHighcharts(hc, rc, res);
          }
        } catch (e) {}
        if (!res.segs.length && !res.bars.length && !res.axisLabels.length) {
          try { readPixels(cv, rc, res); } catch (e) {}
        }
        if (res.segs.length || res.bars.length || res.axisLabels.length) {
          out[idx] = res;
        }
      });

      // Highcharts 是 SVG 渲染，没有 canvas：按容器打标记交给 walk
      try {
        const HCs = (window.Highcharts && Array.isArray(window.Highcharts.charts)) ? window.Highcharts.charts : [];
        HCs.forEach((hc, hi) => {
          if (!hc || !hc.container) return;
          const rc = hc.container.getBoundingClientRect();
          if (rc.width < 30 || rc.height < 30) return;
          const res = { segs: [], bars: [], axisLabels: [] };
          try { readHighcharts(hc, rc, res); } catch (e) {}
          try {
            const tickList = (ax) => {
              const t = ax && ax.ticks;
              if (!t) return [];
              if (Array.isArray(t)) return t;
              return Object.keys(t).map(k => t[k]).filter(Boolean);
            };
            (hc.xAxis || []).forEach(ax => {
              if (!ax || typeof ax.toPixels !== 'function') return;
              tickList(ax).forEach(t => {
                if (!t || t.pos == null) return;
                const txt = (t.label && (t.label.textStr != null ? t.label.textStr : t.label.text)) || '';
                if (!txt) return;
                let px = null;
                try { px = ax.toPixels(Number(t.pos)); } catch (e) {}
                if (px == null || !isFinite(px)) return;
                res.axisLabels.push({ text: String(txt), x: rc.left + px, y: rc.bottom - 13, align: 'center', size: 10 });
              });
            });
            (hc.yAxis || []).forEach(ax => {
              if (!ax || typeof ax.toPixels !== 'function') return;
              tickList(ax).forEach(t => {
                if (!t || t.pos == null) return;
                const txt = (t.label && (t.label.textStr != null ? t.label.textStr : t.label.text)) || '';
                if (!txt) return;
                let py = null;
                try { py = ax.toPixels(Number(t.pos)); } catch (e) {}
                if (py == null || !isFinite(py)) return;
                res.axisLabels.push({ text: String(txt), x: rc.left + 2, y: rc.top + py - 6, align: 'left', size: 10 });
              });
            });
          } catch (e) {}
          if (res.segs.length || res.bars.length) {
            try { hc.container.setAttribute('data-zi-chart', JSON.stringify({ i: hi, ...res })); } catch (e) {}
          }
        });
      } catch (e) {}

      window.__zisegs = out;
    })();
  } catch (e) { window.__zisegs = {}; }

  try { window.__ziVpW = window.innerWidth; window.__ziVpH = window.innerHeight; } catch (e) {}
  const rootTree = await walk(document.body, 0);
    // 兜底：walk 可能因祖先剪枝错过 canvas，这里单独补一次
    try {
      const seen = new Set();
      (function collect(n) {
        if (!n) return;
        if (n.alt === 'CANVAS_HIT') seen.add((n.domId || '') + '@' + n.absX + ',' + n.absY);
        (n.children || []).forEach(collect);
      })(rootTree);
      const extra = [];
      document.querySelectorAll('canvas').forEach((cv) => {
        try {
          // 已经重建成可编辑线段的图表，不再重复贴图为图片
          const zi = cv.dataset && cv.dataset.__zi;
          if (zi !== undefined && window.__zisegs && window.__zisegs[zi]) return;
          const r0 = cv.getBoundingClientRect();
          if (r0.width < 2 || r0.height < 2) return;
          const key = (cv.id || '') + '@' + Math.round(r0.left + sx) + ',' + Math.round(r0.top + sy);
          if (seen.has(key)) return;
          const off = document.createElement('canvas');
          off.width = cv.width || Math.round(r0.width);
          off.height = cv.height || Math.round(r0.height);
          off.getContext('2d').drawImage(cv, 0, 0, off.width, off.height);
          extra.push({
            domId: cv.id || null, tag: 'CANVAS', kind: 'image',
            absX: Math.round(r0.left + sx), absY: Math.round(r0.top + sy),
            w: Math.round(r0.width), h: Math.round(r0.height),
            dataUrl: off.toDataURL('image/png'), alt: 'CANVAS_HIT',
          });
        } catch (e) {}
      });
      if (extra.length && rootTree && Array.isArray(rootTree.children)) {
        rootTree.children.push(...extra);
        if (typeof window !== 'undefined') window.__canvasExtra = extra.length;
      }
    } catch (e) {}
    return {
      title: document.title || 'HTML 导入页',
      url: location.href,
      bodyFill: toHex(bodyCs.backgroundColor) || toHex(getComputedStyle(document.documentElement).backgroundColor) || '#FFFFFF',
      pageW: Math.max(320, Math.round(document.documentElement.scrollWidth || window.innerWidth)),
      pageH: Math.max(320, Math.round(document.documentElement.scrollHeight || window.innerHeight)),
      root: rootTree,
      contentBounds,
      behaviors,
      canvasTotal: document.querySelectorAll('canvas').length,
      canvasSeen: (typeof window !== 'undefined' && window.__canvasSeen) || 0,
      pageBg: (() => {
        try {
          const vpArea = Math.max(1, window.innerWidth * window.innerHeight);
          const cands = [document.body, document.documentElement,
            ...document.querySelectorAll('div,main,section,header,aside,article')];
          const pathOf = (el) => {
            const parts = [];
            let cur = el;
            while (cur && cur !== document.body && parts.length < 8) {
              if (cur.id) { parts.unshift('#' + (window.CSS && CSS.escape ? CSS.escape(cur.id) : cur.id)); break; }
              const parent = cur.parentElement;
              if (!parent) break;
              const idx = [...parent.children].indexOf(cur) + 1;
              parts.unshift(cur.tagName.toLowerCase() + ':nth-child(' + idx + ')');
              cur = parent;
            }
            return parts.join(' > ');
          };
          let best = null;
          cands.forEach(el => {
            if (!el) return;
            let cs; try { cs = getComputedStyle(el); } catch (e) { return; }
            const bg = cs.backgroundImage || '';
            if (bg === 'none' || !(bg.includes('gradient') || bg.includes('url('))) return;
            const r = el.getBoundingClientRect();
            const area = Math.max(0, r.width) * Math.max(0, r.height);
            if (area < vpArea * 0.35) return;
            if (!best || area > best.area) best = { area, bg, el };
          });
          if (!best) return { hasGradient: false, hasImage: false, path: '', isBody: false };
          return {
            hasGradient: best.bg.includes('gradient'),
            hasImage: best.bg.includes('url('),
            path: best.el === document.body || best.el === document.documentElement ? '' : pathOf(best.el),
            isBody: best.el === document.body || best.el === document.documentElement,
          };
        } catch { return { hasGradient: false, hasImage: false, path: '', isBody: false }; }
      })(),
    };
}

function sanitizeColor(v) {
  if (!v) return undefined;
  const t = String(v).trim();
  if (!t || t === 'none' || t === 'transparent') return undefined;
  if (/^\$[a-z0-9_-]+$/i.test(t)) return t;
  const rgbm = t.match(/rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*(?:,\s*([0-9.]+)\s*)?\)/i);
  if (rgbm) {
    const h = (n) => Math.max(0, Math.min(255, Math.round(Number(n)))).toString(16).padStart(2, '0');
    const a = rgbm[4] === undefined ? '' : h(Number(rgbm[4]) * 255);
    return '#' + h(rgbm[1]) + h(rgbm[2]) + h(rgbm[3]) + a;
  }
  if (/^#([0-9a-f]{3,8})$/i.test(t)) return t;
  const hex = t.match(/#[0-9a-f]{6,8}/i);
  if (hex) return hex[0];
  return undefined;
}

// 在页面里跑：找出「切换视图」的那一组导航项，并逐个点一遍验证它真的换了内容。
// 只认三种明确信号，不猜：data-page / data-view / data-tab / data-nav，或 role=tab。
// 返回 [{ i, label, ok }]，ok 表示点下去内容区确实变了。
function detectNavViews() {
  const SELS = ['data-page', 'data-view', 'data-tab', 'data-nav'];
  const groups = new Map();
  for (const attr of SELS) {
    document.querySelectorAll('[' + attr + ']').forEach(el => {
      const p = el.parentElement;
      if (!p) return;
      const key = attr + '#' + (p.className || p.tagName);
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(el);
    });
  }
  document.querySelectorAll('[role="tab"]').forEach(el => {
    const p = el.parentElement;
    if (!p) return;
    const key = 'role#' + (p.className || p.tagName);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(el);
  });

  let best = null;
  groups.forEach((arr, key) => {
    if (arr.length < 2 || arr.length > 12) return;
    const live = arr.filter(el => {
      const cs = getComputedStyle(el);
      if (cs.display === 'none' || cs.visibility === 'hidden') return false;
      const r = el.getBoundingClientRect();
      return r.width >= 16 && r.height >= 10;
    });
    if (live.length < 2) return;
    const labels = live.map(el => String(el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim());
    const uniq = new Set(labels.filter(Boolean));
    if (uniq.size < live.length * 0.6) return; // 文字大量重复 → 不是导航
    if (!best || live.length > best.items.length) best = { key, items: live, labels };
  });
  if (!best) return [];

  // 点一遍，看主内容区的文字有没有变
  const sig = () => {
    const host = document.querySelector('.content, [class*="content"], main, #content') || document.body;
    return (host.innerText || '').replace(/\s+/g, '').slice(0, 400);
  };
  const out = [];
  const first = best.items.findIndex(el => /(^|\s)(active|is-active|selected|current|on)(\s|$)/.test(el.className || ''));
  for (let i = 0; i < best.items.length; i++) {
    const el = best.items[i];
    try {
      el.click();
      out.push({ i, label: best.labels[i], sig: sig() });
    } catch (e) {
      out.push({ i, label: best.labels[i], sig: '' });
    }
  }
  // 恢复初始状态
  try { best.items[first >= 0 ? first : 0].click(); } catch (e) {}

  const base = out[0] ? out[0].sig : '';
  return out.map(v => ({ i: v.i, label: v.label, distinct: v.sig !== base || v.i === 0 }));
}

function normalizeImportedTree(node, parentAbsX, parentAbsY, state) {
  if (!node) return null;
  // Collapsing pure wrapper containers with 1 child prevents deep empty nesting in RP/1 & Studio.
  let cur = node;
  while (
    cur.kind === 'box'
    && !cur.fill
    && !cur.stroke
    && !cur.borderSides
    && !cur.shadow
    && !cur.shadows
    && !cur.gradient
    && cur.radius === undefined
    && cur.opacity === undefined
    && Array.isArray(cur.children)
    && cur.children.length === 1
    && cur !== state.rootRef
  ) {
    cur = cur.children[0];
  }

  let baseId = String(cur.domId || `html_${cur.kind.replace(/[^a-z0-9_]/gi, '_')}_${++state.seq}`)
    .replace(/[^A-Za-z0-9_-]/g, '_');
  if (!/^[A-Za-z_]/.test(baseId)) baseId = `n_${baseId}`;
  let id = baseId;
  let dup = 2;
  while (state.usedIds.has(id)) id = `${baseId}_${dup++}`;
  state.usedIds.add(id);

  const relX = Math.round(cur.absX - parentAbsX);
  const relY = Math.round(cur.absY - parentAbsY);
  const out = {
    id,
    type: cur.kind === 'box' ? 'box' : cur.kind,
    x: cur === state.rootRef ? 0 : Math.max(0, relX),
    y: cur === state.rootRef ? 0 : Math.max(0, relY),
    w: Math.max(4, Math.round(cur.w)),
    h: Math.max(4, Math.round(cur.h)),
  };

  if (cur.domId && !state.nodesByDomId.has(cur.domId)) state.nodesByDomId.set(cur.domId, out);
  if (cur.nav) out.nav = cur.nav;
  if (out.type === 'box') out.layout = 'stack';
  const safeFill = sanitizeColor(cur.fill);
  if (safeFill) {
    out.fill = safeFill;
    state.bgHistogram.set(safeFill, (state.bgHistogram.get(safeFill) || 0) + 1);
  }
  if (cur.radius !== undefined) out.radius = cur.radius;
  const safeStroke = sanitizeColor(cur.stroke);
  if (safeStroke) out.stroke = safeStroke;
  if (cur.strokeWidth) out.strokeWidth = cur.strokeWidth;
  if (cur.borderSides !== undefined && cur.borderSides !== null) {
    const bs = cur.borderSides;
    if (typeof bs === 'number') out.borderSides = bs;
    else {
      const map = { top: 1, right: 2, bottom: 4, left: 8 };
      let mask = 0;
      for (const tok of String(bs).toLowerCase().split(/[\s,]+/)) {
        if (map[tok]) mask |= map[tok];
      }
      if (mask) out.borderSides = mask;
    }
  }
  // RP/1 的 shadow 属性既接受 CSS 串也接受结构化数组；优先给数组，让 Axure 用原生阴影效果（可编辑）
  // 弱阴影（极淡、几乎不动的）不值得为它把整块栅格化成位图：
  // 可编辑性的损失远大于那点视觉。只有明显阴影才保留。
  if (Array.isArray(cur.shadows) && cur.shadows.length) {
    const strong = cur.shadows.filter(sh => {
      const blur = Number(sh.blur) || 0;
      const dy = Math.abs(Number(sh.y) || 0);
      const al = sh.opacity === undefined ? 1 : Number(sh.opacity);
      const spread = Number(sh.spread) || 0;
      // 淡阴影三档判据：①贴身细影 ②大半径但极淡 ③负 spread（收缩，几乎看不见）。
      // 命中就算「不值得为它整块栅格化」——1176×319 的表格容器变成一张位图，
      // 可编辑性损失远大于那点视觉。
      if (blur <= 6 && dy <= 2 && al <= 0.12) return false;
      if (al <= 0.14 && blur <= 32 && spread <= -6) return false;
      return true;
    });
    if (strong.length) out.shadow = strong;
  }
  else if (cur.shadow) out.shadow = cur.shadow;
  if (cur.gradient) out.gradient = cur.gradient;
  if (cur.opacity !== undefined) out.opacity = cur.opacity;

  // 图表级 SVG：把精确路径挂到 out.paths，交给 native-scene 写成 Axure 自定义形状
  // （Shape:300 + ControlPoints），不 return，位置/尺寸/颜色继续走正常 box 流程
  if (cur.kind === 'vector' && Array.isArray(cur.paths) && cur.paths.length && state.vectorImporter) {
    const vbW = cur.vbW || cur.w || 1, vbH = cur.vbH || cur.h || 1;
    const subpaths = [];
    let vFill = null, vStroke = null, vSw = 0;
    for (const pth of cur.paths.slice(0, 40)) {
      let sp = [];
      try { sp = state.vectorImporter(pth.d) || []; } catch { sp = []; }
      // 弧线/贝塞尔先展平成折线点，否则圆环会退化成一个六边形
      if (state.vectorFlattener) {
        sp = sp.map(one => {
          try {
            const ring = state.vectorFlattener(one, 14) || [];
            if (ring.length >= 2) return { closed: one.closed, hole: one.hole, points: ring };
          } catch {}
          return one;
        });
      }
      for (const one of sp) {
        const pts = (one.points || []).map(pt => {
          const o = { x: Math.round((pt.x / vbW) * 10000) / 10000, y: Math.round((pt.y / vbH) * 10000) / 10000 };
          if (pt.in) o.in = { x: pt.in.x / vbW, y: pt.in.y / vbH };
          if (pt.out) o.out = { x: pt.out.x / vbW, y: pt.out.y / vbH };
          return o;
        }).filter(pt => Number.isFinite(pt.x) && Number.isFinite(pt.y));
        if (pts.length < 2) continue;
        subpaths.push({ closed: Boolean(one.closed), hole: Boolean(one.hole), points: pts });
        if (!vFill && pth.fill) vFill = pth.fill;
        if (!vStroke && pth.stroke) { vStroke = pth.stroke; vSw = pth.sw || 1; }
      }
      if (subpaths.length >= 80) break;
    }
    if (process.env.PROTO_DEBUG) console.error('[vector] built', subpaths.length, 'subpaths for', cur.name || '?');
    if (subpaths.length) {
      out.type = 'box';            // 浏览器侧给的是 kind:'vector'，这里必须落回合法组件类型
      out.layout = 'stack';
      out.paths = subpaths;
      delete out.children;          // 路径已经代表整张图，子孙节点不再单独出（否则会被 group 化吞掉 paths）
      if (vFill) { out.fill = vFill; delete out.stroke; }
      else if (vStroke) { out.stroke = vStroke; out.strokeWidth = vSw; delete out.fill; }
    }
  }
  if (cur.kind === 'image') {
    if (cur.dataUrl && state.assetsDir) {
      const m = cur.dataUrl.match(/^data:image\/(png|jpeg|jpg|webp);base64,(.+)$/i);
      if (m) {
        const buf = Buffer.from(m[2], 'base64');
        const hash = createHash('sha1').update(buf).digest('hex').slice(0, 12);
        const prefix = cur.isSvg ? 'html-svg' : 'html-img';
        const fileName = `${prefix}-${hash}.${m[1].toLowerCase() === 'jpeg' ? 'jpg' : m[1].toLowerCase()}`;
        const assetAbs = join(state.assetsDir, fileName);
        mkdirSync(state.assetsDir, { recursive: true });
        if (!existsSync(assetAbs)) writeFileSync(assetAbs, buf);
        out.src = `assets/${fileName}`;
        state.savedAssets.push(out.src);
        if (cur.isSvg) state.svgCount++;
        else state.imageCount++;
      }
    }
    if (!out.src) {
      out.type = 'box';
      out.fill = out.fill || '#E2E8F0';
    }
  } else if (cur.kind === 'divider') {
    out.color = cur.color || '#CBD5E1';
  } else if (cur.kind === 'checkbox' || cur.kind === 'radio') {
    state.formControlCount++;
    out.text = cur.text || '';
    out.checked = Boolean(cur.checked);
    if (cur.group) out.group = cur.group;
    if (cur.disabled) out.disabled = true;
    if (cur.color) out.color = cur.color;
    if (cur.fontSize) out.fontSize = cur.fontSize;
  } else if (cur.kind === 'combobox') {
    state.formControlCount++;
    out.options = cur.options;
    out.selectedIndex = cur.selectedIndex ?? 0;
    if (cur.disabled) out.disabled = true;
    if (cur.color) out.color = cur.color;
    if (cur.fontSize) out.fontSize = cur.fontSize;
  } else if (cur.kind === 'input') {
    state.formControlCount++;
    if (cur.multiline) out.multiline = true;
    if (cur.value) out.value = cur.value;
    if (cur.placeholder) out.placeholder = cur.placeholder;
    if (cur.maxLength) out.maxLength = cur.maxLength;
    if (cur.disabled) out.disabled = true;
    if (cur.color) out.color = cur.color;
    if (cur.fontSize) out.fontSize = cur.fontSize;
  } else if (cur.kind === 'button') {
    state.formControlCount++;
    out.text = cur.text || '按钮';
    if (cur.color) out.color = cur.color;
    if (cur.fontSize) out.fontSize = cur.fontSize;
    if (cur.fontWeight) out.fontWeight = cur.fontWeight;
    if (cur.fontFamily) out.fontFamily = cur.fontFamily;
    if (cur.disabled) out.disabled = true;
  } else if (cur.kind === 'label' || cur.kind === 'paragraph') {
    out.text = cur.text || '';
    if (cur.color) {
      out.color = cur.color;
      state.textHistogram.set(cur.color, (state.textHistogram.get(cur.color) || 0) + 1);
    }
    if (cur.fontSize) out.fontSize = cur.fontSize;
    if (cur.fontWeight) out.fontWeight = cur.fontWeight;
    if (cur.spans) out.spans = cur.spans;
    if (cur.textPaddingX !== undefined) out.textPaddingX = cur.textPaddingX;
    if (cur.lineHeight) out.lineHeight = cur.lineHeight;
    if (cur.textAlign) out.align = cur.textAlign;
    if (cur.fontFamily) out.fontFamily = cur.fontFamily;
  }

  if (cur.rotation !== undefined && cur.rotation !== null) out.rotation = cur.rotation;

  // 带矢量路径的节点不能再收子节点：paths 已经代表整张图，收了子节点会被容器分支吞掉
  if (Array.isArray(cur.children) && cur.children.length > 0 && out.type === 'box' && !out.paths) {
    out.children = cur.children
      .map(ch => normalizeImportedTree(ch, cur.absX, cur.absY, state))
      .filter(Boolean);
  }
  state.nodeCount++;
  if (process.env.PROTO_DEBUG && out.paths) console.error('[out.paths]', out.id, out.type, 'n=', out.paths.length);
  return out;
}

function importHtmlBehaviors(behaviors, state, originalUrl) {
  const id = String.raw`document\.getElementById\(\s*(['"])([\w:-]+)\1\s*\)`;
  const getTarget = raw => state.nodesByDomId.get(raw);
  const textAssignment = new RegExp(`^${id}\\s*\\.\\s*(?:textContent|innerText)\\s*=\\s*(.+)$`);
  const visibleAssignment = new RegExp(`^${id}\\s*\\.\\s*(style\\.display|hidden)\\s*=\\s*(.+)$`);
  const atom = /(?:document\.getElementById\(\s*(['"])([\w:-]+)\1\s*\)\.value)|("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')/y;
  const marks = { onclick: 'click', onchange: 'change', oninput: 'change', href: 'click' };
  const literal = value => {
    const token = value.replace(/;\s*$/, '').trim();
    if (token.startsWith('"')) {
      try { return JSON.parse(token); } catch { return null; }
    }
    if (/^'[^'\\]*'$/.test(token)) return token.slice(1, -1);
    return null;
  };
  const linkAction = href => {
    if (typeof href !== 'string') return null;
    if (href.startsWith('#')) {
      const target = getTarget(href.slice(1));
      return target ? { type: 'scroll-to', target: target.id } : null;
    }
    try {
      const url = new URL(href, originalUrl);
      return ['http:', 'https:', 'mailto:', 'tel:'].includes(url.protocol)
        ? { type: 'open-link', url: url.href, window: 'current' } : null;
    } catch { return null; }
  };
  const items = [];
  for (const signal of behaviors) {
    const node = getTarget(signal.nodeId);
    const code = signal.code.trim().replace(/;\s*$/, '');
    let action;
    if (node && marks[signal.trigger] && !signal.scriptListener) {
      const text = code.match(textAssignment);
      const display = code.match(visibleAssignment);
      const nav = code.match(/^(?:window\.)?location\.href\s*=\s*(.+)$/);
      if (signal.trigger === 'href') action = linkAction(code);
      else if (nav) action = linkAction(literal(nav[1]));
      else if (text && getTarget(text[2])) {
        const expression = text[3];
        const args = [];
        let offset = 0;
        while (offset < expression.length) {
          while (/\s/.test(expression[offset] || '')) offset++;
          atom.lastIndex = offset;
          const found = atom.exec(expression);
          if (!found) break;
          const referenced = found[2] ? getTarget(found[2]) : null;
          const value = found[3] ? literal(found[3]) : referenced && ['input', 'combobox'].includes(referenced.type) ? { widget: referenced.id } : null;
          if (value === null) break;
          args.push(value);
          offset = atom.lastIndex;
          while (/\s/.test(expression[offset] || '')) offset++;
          if (offset < expression.length && expression[offset++] !== '+') { offset = -1; break; }
          if (expression[offset - 1] === '+' && offset >= expression.length) { offset = -1; break; }
        }
        if (args.length && offset === expression.length) action = { type: 'set-text', target: getTarget(text[2]).id,
          text: args.length === 1 ? args[0] : { fn: 'concat', args } };
      } else if (display && getTarget(display[2])) {
        const selector = display[3] === 'hidden' ? display[4] : literal(display[4]);
        const hidden = display[3] === 'hidden' ? selector === 'true' : selector === 'none';
        if ((display[3] === 'hidden' ? ['true', 'false'] : ['none', 'block', '']).includes(selector)) {
          action = { type: hidden ? 'hide' : 'show', target: getTarget(display[2]).id };
        }
      }
    }
    if (action) {
      const event = marks[signal.trigger];
      node.on ??= {};
      (node.on[event] ??= []).push(action);
      items.push({ nodeId: node.id, trigger: signal.trigger, status: 'converted', rp1Action: action });
    } else {
      items.push({ nodeId: signal.nodeId, trigger: signal.trigger, status: 'dropped', source: code.slice(0, 160),
        reason: !node ? '没有对应的可编辑源节点。' : '超出受支持的静态 DOM 动作范围。' });
    }
  }
  const converted = items.filter(item => item.status === 'converted').length;
  return { detected: items.length, converted, dropped: items.length - converted, items };
}

export async function importHtmlToRp1Spec(input, {
  viewport = null,
  cwd = null,
  assetsDir = (() => {
    try {
      const d = join(tmpdir(), 'zee-html-assets');
      mkdirSync(d, { recursive: true });
      return d;
    } catch { return null; }
  })(),
  name = null,
  domain = null,
  timeoutMs = 15000,
  fitCanvas = 'auto',
  beforeExtract = null,
  settleMs = 120,
  runScript = false,
} = {}) {
  findChromeExecutable();
  const rawInput = String(input).trim();
  let server = null;
  let targetUrl = rawInput;
  let localHtmlPath = null;

  if (/^file:\/\//i.test(rawInput)) {
    localHtmlPath = fileURLToPath(rawInput);
  } else if (!/^https?:\/\//i.test(rawInput)) {
    const workDir = resolveWorkDir(cwd);
    localHtmlPath = isAbsolute(rawInput) ? resolve(rawInput) : resolve(workDir, rawInput);
  }

  if (localHtmlPath) {
    assertNotProtected(localHtmlPath);
    if (!existsSync(localHtmlPath)) {
      throw Object.assign(new Error(`HTML 文件不存在：${localHtmlPath}`), { code: 'E_HTML_INPUT_NOT_FOUND' });
    }
    server = startLocalHtmlServer(dirname(localHtmlPath));
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    targetUrl = pathToFileURL(localHtmlPath).href;
  }

  let effectiveDomain = domain === 'mobile' || domain === 'web'
    ? domain
    : ((viewport?.width && viewport.width <= 520) ? 'mobile' : 'web');
  const vp = {
    width: Math.min(3840, Math.max(320, Math.round(viewport?.width ?? (effectiveDomain === 'mobile' ? 402 : 1280)))),
    height: Math.min(2160, Math.max(320, Math.round(viewport?.height ?? (effectiveDomain === 'mobile' ? 874 : 900)))),
    dpr: viewport?.dpr ?? 1,
  };

  let browser = null;
  try {
    browser = await launchChrome({ headless: true, width: vp.width, height: vp.height, dpr: vp.dpr });
    const page = await browser.openPage('about:blank');
    await page.send('Emulation.setScriptExecutionDisabled', { value: !runScript });
    await page.navigate(targetUrl, timeoutMs);
    await page.send('Emulation.setScriptExecutionDisabled', { value: false });
    await page.evaluate('document.fonts ? document.fonts.ready.catch(() => {}) : Promise.resolve()');
    await new Promise(r => setTimeout(r, settleMs));
    if (beforeExtract) {
      try { await page.evaluate(beforeExtract, timeoutMs); } catch (e) { /* 预处理失败不阻断 */ }
      await new Promise(r => setTimeout(r, settleMs));
    }
    // 实验开关从 Node 环境透到页面（浏览器里没有 process）
    if (process.env.SVG_VECTOR !== '0') {
      await page.evaluate('window.__SVG_VECTOR__ = true').catch(() => {});
    }
    const extracted = await page.evaluate(`(${extractInBrowserDom.toString()})()`, { timeoutMs });
    if (process.env.ZEE_DEBUG) console.error('[dbg] canvasTotal=', extracted?.canvasTotal, 'canvasSeen=', extracted?.canvasSeen, 'nodeCount=', extracted?.root ? 'has-root' : 'no-root');
    if (!extracted || !extracted.root) {
      throw Object.assign(new Error('这个页面里没有提取到可见元素。常见原因：页面内容是脚本运行时才生成的、整个页面套在一个 iframe 里，或者文件本身几乎是空的。换一个有实际内容的 HTML 再试。'), { code: 'E_HTML_EXTRACT_EMPTY' });
    }

    // 页面级渐变/背景图 → 单独截一张纯背景垫底（先隐藏 body 子元素），视觉接近 100%
    if (assetsDir && extracted.pageBg && (extracted.pageBg.hasGradient || extracted.pageBg.hasImage)) {
      try {
        const bgPath = String((extracted.pageBg && extracted.pageBg.path) || '').replace(/'/g, "\\'");
        await page.evaluate(`(() => {
          window.__zbg = [];
          const hide = (el) => { window.__zbg.push([el, el.style.visibility]); el.style.visibility = 'hidden'; };
          let keep = null;
          if ('${bgPath}') { try { keep = document.querySelector('${bgPath}'); } catch (e) { keep = null; } }
          if (keep) {
            // 只隐藏背景容器的子孙，保留容器本身的背景
            [...keep.children].forEach(ch => { if (!/^(SCRIPT|STYLE|LINK|META)$/.test(ch.tagName)) hide(ch); });
            let cur = keep.parentElement;
            while (cur && cur !== document.body) {
              [...cur.children].forEach(ch => { if (ch !== keep && !/^(SCRIPT|STYLE|LINK|META)$/.test(ch.tagName)) hide(ch); });
              cur = cur.parentElement;
            }
            [...document.body.children].forEach(ch => {
              if (ch === keep || ch.contains(keep) || /^(SCRIPT|STYLE|LINK|META)$/.test(ch.tagName)) return;
              hide(ch);
            });
          } else {
            for (const ch of document.body.children) { if (/^(SCRIPT|STYLE|LINK|META)$/.test(ch.tagName)) continue; hide(ch); }
          }
          return 1;
        })()`, { timeoutMs: 8000 });
        await new Promise(r => setTimeout(r, 350));
        const bw = Math.max(320, Math.round(extracted.pageW || vp.width));
        const bh = Math.max(240, Math.round(extracted.pageH || vp.height));
        const shot = await page.screenshot({ clip: { x: 0, y: 0, w: bw, h: bh, scale: 1 } });
        await page.evaluate(`(() => { for (const it of (window.__zbg || [])) { try { it[0].style.visibility = it[1]; } catch (e) {} } return 1; })()`, { timeoutMs: 8000 });
        if (shot && shot.length > 2000) {
          extracted.root.children = extracted.root.children || [];
          extracted.root.children.unshift({
            kind: 'image',
            dataUrl: 'data:image/png;base64,' + shot.toString('base64'),
            alt: 'PAGE_BG',
            absX: extracted.root.absX, absY: extracted.root.absY,
            w: extracted.root.w, h: extracted.root.h,
          });
          if (process.env.ZEE_DEBUG) console.error('[dbg] page background captured', shot.length, 'B');
        }
      } catch (e) {
        if (process.env.ZEE_DEBUG) console.error('[dbg] bg capture failed:', e.message);
      }
    }

    const state = {
      rootRef: extracted.root,
      seq: 0,
      vectorImporter: (await import('../studio/vector-paths.mjs')).parseSvgPathD,
      vectorFlattener: (await import('../studio/vector-paths.mjs')).flattenSubpath,
      usedIds: new Set(['root']),
      assetsDir,
      savedAssets: [],
      nodeCount: 0,
      formControlCount: 0,
      imageCount: 0,
      svgCount: 0,
      nodesByDomId: new Map(),
      bgHistogram: new Map(),
      textHistogram: new Map(),
    };
    const bounds = extracted.contentBounds;
    const narrow = bounds && bounds.right - bounds.x <= vp.width * 0.75;
    const cropContent = bounds && (fitCanvas === 'content' || (fitCanvas === 'auto' && narrow));
    if (cropContent) {
      Object.assign(extracted.root, { absX: Math.round(bounds.x), absY: Math.round(bounds.y),
        w: Math.max(32, Math.round(bounds.right - bounds.x)), h: Math.max(32, Math.round(bounds.bottom - bounds.y)) });
      if (!domain && extracted.root.w <= 520) effectiveDomain = 'mobile';
    }
    const rootNode = normalizeImportedTree(extracted.root, 0, 0, state);
    rootNode.id = 'root';
    if (!cropContent) {
      rootNode.w = Math.max(rootNode.w, Math.min(3840, extracted.pageW || vp.width));
      rootNode.h = fitCanvas === 'auto' && bounds
        ? Math.max(320, Math.min(4800, Math.ceil(bounds.bottom)))
        : Math.max(rootNode.h, Math.min(4800, extracted.pageH || vp.height));
    }
    const behaviorReport = importHtmlBehaviors(extracted.behaviors, state, localHtmlPath ? pathToFileURL(localHtmlPath).href : extracted.url);
    rootNode.fill = rootNode.fill || extracted.bodyFill || '#FFFFFF';

    const topSolidColor = map => [...map.entries()].find(([c]) => /^#[0-9A-Fa-f]{6}$/.test(c))?.[0];
    const palette = {
      bg: rgbToHex(extracted.bodyFill) || '#F8FAFC',
      surface: '#FFFFFF',
      'surface-2': '#F1F5F9',
      border: '#CBD5E1',
      text: topSolidColor(state.textHistogram) || '#0F172A',
      muted: '#64748B',
      brand: topSolidColor(state.bgHistogram) || '#2563EB',
    };

    const pageW = rootNode.w;
    const pageH = rootNode.h;
    const spec = {
      language: 'rp/1',
      target: 9,
      name: safeName(name || extracted.title || 'HTML 导入原型'),
      domain: effectiveDomain,
      theme: effectiveDomain === 'mobile' ? 'mobile-hifi' : 'enterprise-light',
      palette,
      pages: [
        {
          id: 'page_1',
          name: safeName(extracted.title || 'Page 1', 60),
          canvas: { w: pageW, h: pageH },
          root: rootNode,
        },
      ],
    };

    const dslProc = spawnPythonSync(['-B', '-c', `
import json, sys
sys.path.insert(0, sys.argv[1])
from rp_dsl import spec_to_dsl
sys.stdout.write(spec_to_dsl(json.loads(sys.stdin.read())))
`, SCRIPTS_DIR], {
      input: JSON.stringify(spec),
      encoding: 'utf8',
      maxBuffer: 32 * 1024 * 1024,
    });
    if (dslProc.status !== 0) {
      throw Object.assign(new Error(`HTML 转 RP/1 源码失败：${dslProc.stderr || dslProc.stdout || dslProc.error?.message}`), { code: 'E_HTML_TO_RP1' });
    }

    return {
      spec,
      rp1Text: `# HTML 行为接管：发现 ${behaviorReport.detected}，转换 ${behaviorReport.converted}，未转换 ${behaviorReport.dropped}。\n${dslProc.stdout}`,
      assets: state.savedAssets,
      summary: {
        behaviorReport, fitCanvas,
        url: localHtmlPath ? basename(localHtmlPath) : targetUrl,
        title: extracted.title || null,
        pageW,
        pageH,
        nodeCount: state.nodeCount,
        formControlCount: state.formControlCount,
        imageCount: state.imageCount,
        svgCount: state.svgCount,
      },
    };
  } finally {
    try { await browser?.close(); } catch {}
    try { server?.close(); server?.closeAllConnections?.(); } catch {}
  }
}
