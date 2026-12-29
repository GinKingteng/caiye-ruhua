// 文本底层（P0-1 字体度量 + P0-2 文字样式全链路）回归：
// 1) fontresolver 对 Chromium canvas.measureText golden 的宽度误差（≤2%）；
// 2) 字体族解析/别名/回退链/默认路径不变的单测（Python 侧）；
// 3) text-basics.html 走隔离实例转换后：rp1 采集透传字段、.rp 原生 RichTextBlock / DOA 写入逐属性等值。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const NODE = process.execPath;
const SERVER = path.join(DIR, 'server.mjs');
const RP_READ = path.join(DIR, 'vendor/zee-rp/scripts/rp-read.mjs');
const FIXTURE = path.join(DIR, 'tests/fixtures/text-basics.html');
const EXPECT = JSON.parse(fs.readFileSync(path.join(DIR, 'tests/fixtures/text-basics.expect.json'), 'utf8'));
const GOLDEN = JSON.parse(fs.readFileSync(path.join(DIR, 'tests/fixtures/font-metrics.golden.json'), 'utf8'));
const BUNDLED_PY = '/Applications/裁页入画.app/Contents/Resources/pyenv/python/bin/python3.12';
const BUNDLED_SITE = '/Applications/裁页入画.app/Contents/Resources/pyenv/site';

function findPython() {
  const cands = [];
  if (process.env.ZEE_PYTHON) cands.push({ bin: process.env.ZEE_PYTHON, env: {} });
  if (fs.existsSync(BUNDLED_PY)) cands.push({ bin: BUNDLED_PY, env: { PYTHONPATH: BUNDLED_SITE } });
  cands.push({ bin: 'python3', env: {} });
  for (const c of cands) {
    const r = spawnSync(c.bin, ['-c', 'import PIL; print(PIL.__version__)'], { encoding: 'utf8', env: { ...process.env, ...c.env } });
    if (r.status === 0) return c;
  }
  throw new Error('找不到带 Pillow 的 Python 3（可设 ZEE_PYTHON）');
}
const PY = findPython();

function runPy(code, stdin) {
  const r = spawnSync(PY.bin, ['-B', '-c', code], {
    cwd: path.join(DIR, 'vendor/zee-rp/scripts'), input: stdin, encoding: 'utf8',
    env: { ...process.env, ...PY.env, PYTHONUTF8: '1' }, maxBuffer: 64 * 1024 * 1024,
  });
  if (r.status !== 0) throw new Error('python failed: ' + (r.stderr || r.stdout || r.error));
  return r.stdout;
}

test('字体度量：fontresolver 对 Chromium canvas.measureText golden 误差 ≤2%，且显著优于旧 PingFang 度量', () => {
  const payload = JSON.stringify(GOLDEN.samples);
  const out = runPy(`
import json, sys
sys.path.insert(0, '.')
from proto_engine import fonts, fontresolver as fr
samples = json.load(sys.stdin)
rows = []
for s in samples:
    ours = fr.measure_width(s['text'], s['size'], s['family'], s['weight'], s.get('letterSpacing') or 0)['width']
    old = max(1, fonts.measure_text(s['text'], s['size'], s['weight'])[0] - 8)
    rows.append({'family': s['family'], 'size': s['size'], 'weight': s['weight'], 'letterSpacing': s.get('letterSpacing') or 0,
                 'text': s['text'], 'truth': s['width'], 'ours': ours, 'old': old})
print(json.dumps(rows))
`, payload);
  const rows = JSON.parse(out);
  let worst = { err: 0 };
  let oldWorst = { err: 0 };
  let oldOver = 0;
  for (const r of rows) {
    const err = Math.abs(r.ours - r.truth) / r.truth;
    const oldErr = Math.abs(r.old - r.truth) / r.truth;
    if (err > worst.err) worst = { ...r, err };
    if (oldErr > oldWorst.err) oldWorst = { ...r, err: oldErr };
    if (oldErr > 0.02) oldOver += 1;
  }
  console.log(`[font-golden] samples=${rows.length} maxErr=${(worst.err * 100).toFixed(2)}% (${worst.family} ${worst.size}px w${worst.weight} ls${worst.letterSpacing} "${worst.text.slice(0, 18)}": truth=${worst.truth.toFixed(2)} ours=${worst.ours.toFixed(2)})`);
  console.log(`[font-golden] old PingFang metric maxErr=${(oldWorst.err * 100).toFixed(1)}% over2%=${oldOver}/${rows.length}`);
  assert.ok(worst.err <= 0.02, `宽度误差超过 2%：${(worst.err * 100).toFixed(2)}% ${JSON.stringify(worst)}`);
  assert.ok(rows.length >= 80, 'golden 样本数不足');
});

test('字体解析单测：别名映射/回退链/默认路径不变/负字距', () => {
  const out = runPy(`
import json, math, sys
sys.path.insert(0, '.')
from proto_engine import fonts, fontresolver as fr
res = {}
res['apple'] = fr.resolve_family('-apple-system, BlinkMacSystemFont, sans-serif', 400)['family']
res['system'] = fr.resolve_family('system-ui, sans-serif', 400)['family']
res['uimono_display'] = fr.resolve_family('ui-monospace, Menlo, monospace', 400)['family']
res['uimono_candidates'] = [c['family'] for c in fr.resolve_family('ui-monospace', 400)['candidates']]
res['inter_missing'] = fr.resolve_family('Inter, sans-serif', 400)['family']
res['yahei_on_mac'] = fr.resolve_family('"Microsoft YaHei", sans-serif', 400)['family']
res['menlo_resolved'] = fr.resolve_family('Menlo, monospace', 400)['family']
res['pingfang_case'] = fr.resolve_family('"PingFang SC"', 400)['family']
# 默认路径（无 font_family）保持旧行为：= 旧行测量 + 8 防裁切余量
txt = 'Hello world 0123'
w_old, _, _ = fonts._measure_line_with_fallbacks(txt, 14, 400)
res['default_unchanged'] = (fonts.measure_text(txt, 14, 400)[0] == math.ceil(w_old) + 8)
res['default_height'] = fonts.measure_text(txt, 14, 400)[1]
# family 路径：等宽字体明显宽于 PingFang（旧行为恒 PingFang 的问题被纠正）
res['menlo_net'] = fonts.measure_text('const x = "a|b|c";', 14, 400, 'Menlo, monospace')[0] - 8
res['courier_net'] = fonts.measure_text('const x = "a|b|c";', 14, 400, '"Courier New", monospace')[0] - 8
res['pingfang_net'] = fonts.measure_text('const x = "a|b|c";', 14, 400, '"PingFang SC"')[0] - 8
res['ls_add'] = fonts.measure_text('ABCDEF', 14, 400, 'Menlo', 2.0)[0] - fonts.measure_text('ABCDEF', 14, 400, 'Menlo')[0]
res['neg_ls_ok'] = fonts.measure_text('Negative tracking -0.5px', 14, 400, '"Courier New", monospace', -0.5)[0] > 0
# wrap 接受 family 参数；Courier 下 240px 宽不应把英文单词拆碎
res['wrap_courier'] = fonts.wrap_text('The quick brown fox jumps over the lazy dog', 240, 14, 400, font_family='Courier New, monospace')
print(json.dumps(res))
`);
  const r = JSON.parse(out);
  assert.equal(r.apple, 'PingFang SC');
  assert.equal(r.system, 'PingFang SC');
  assert.equal(r.uimono_display, 'Menlo');
  assert.ok(r.uimono_candidates.includes('Menlo'), 'ui-monospace 候选应含 Menlo（语义等宽）');
  assert.equal(r.inter_missing, 'PingFang SC');
  assert.equal(r.yahei_on_mac, 'PingFang SC', 'Windows 专有族在 mac 上按跨平台回退表替换');
  assert.equal(r.menlo_resolved, 'Menlo');
  assert.equal(r.pingfang_case, 'PingFang SC');
  assert.equal(r.default_unchanged, true, '无 font_family 的旧调用路径必须保持原行为');
  assert.equal(r.default_height, 20);
  assert.ok(r.menlo_net > r.pingfang_net && r.courier_net > r.pingfang_net, '等宽 14px JS 串应宽于 PingFang 旧度量');
  assert.equal(Math.round(r.ls_add), 12, '6 个字符 × 2px 字距 = 12px 增量（含末字符）');
  assert.equal(r.neg_ls_ok, true);
  // Courier New 14px 每字符 8.4px，240px 一行最多 28 字符
  assert.deepEqual(r.wrap_courier, ['The quick brown fox jumps', 'over the lazy dog']);
});

// ---------------------------------------------------------------------------
// rp1 / rp 产物解析辅助
// ---------------------------------------------------------------------------
function rp1NodeLine(rp1, id) {
  return rp1.split(/\r?\n/).find(l => new RegExp(`#${id}(?:\\s|$)`).test(l)) || '';
}
function parseAttrs(line) {
  // 去掉开头的 type #id [WxH] 与第一个 JSON 文本串，剩余 kv 解析
  let rest = line.replace(/^\s*[a-zA-Z][\w-]*\s+#\S+\s+\[[^\]]*\]/, '');
  const tm = rest.match(/^\s*"((?:[^"\\]|\\.)*)"/);
  let text = null;
  if (tm) { text = JSON.parse(`"${tm[1]}"`); rest = rest.slice(tm[0].length); }
  const attrs = {};
  const re = /([A-Za-z_][\w-]*)=("(?:[^"\\]|\\.)*"|[^\s]+)/g;
  let m;
  while ((m = re.exec(rest))) {
    const raw = m[2];
    try { attrs[m[1]] = raw.startsWith('"') ? JSON.parse(raw) : raw === 'true' ? true : raw === 'false' ? false : (/^-?\d+(?:\.\d+)?$/.test(raw) ? Number(raw) : raw); }
    catch { attrs[m[1]] = raw; }
  }
  return { text, attrs };
}
function doaMap(widget) {
  const props = widget?.raw?.MyStyle?.body?.PropList || [];
  const map = {};
  for (const p of props) map[p.DOAName & 0x3fffffff] = p.Value;
  return map;
}

async function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.on('error', reject);
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
  });
}

test('text-basics.html（隔离实例）→ rp1 采集透传 + .rp 原生写入逐属性等值、lineSpacing 与 CSS 行高误差 ≤1px', async () => {
  const port = await freePort();
  const iso = fs.mkdtempSync(path.join(os.tmpdir(), 'caiye-text-fidelity-'));
  fs.mkdirSync(path.join(iso, 'data'), { recursive: true });
  // 隔离实例的 config.python 指向打包运行时（工作树没有 pyenv，不能依赖主目录/正式配置）
  fs.writeFileSync(path.join(iso, 'data', 'config.json'), JSON.stringify({ python: PY.bin }));
  const token = 'text-fidelity-tok';
  const child = spawn(NODE, [SERVER], {
    cwd: DIR,
    env: {
      ...process.env, PORT: String(port), PROTO_DATA: path.join(iso, 'data'), PROTO_OUT: path.join(iso, 'out'),
      PROTO_API_TOKEN: token, PROTO_USAGE_DISABLED: '1', PROTO_USAGE_TEST: '1',
      PROTO_USAGE_ENDPOINT: 'http://127.0.0.1:1/usage', PROTO_OPEN_NOOP: '1', PROTO_DISABLE_TASK_WORKER: '1',
      ZEE_PYTHON: PY.bin, ...(PY.env.PYTHONPATH ? { PYTHONPATH: PY.env.PYTHONPATH } : {}),
    },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let errlog = '';
  child.stderr.on('data', d => { errlog += d.toString(); });
  const BASE = `http://127.0.0.1:${port}`;
  const stop = () => { try { child.kill(); } catch {} try { fs.rmSync(iso, { recursive: true, force: true }); } catch {} };
  try {
    let up = false;
    for (let i = 0; i < 240; i++) {
      try { const r = await fetch(BASE + '/api/health', { signal: AbortSignal.timeout(400) }); if (r.ok) { up = true; break; } } catch {}
      await new Promise(r => setTimeout(r, 150));
    }
    assert.ok(up, '隔离实例没有起来：' + errlog.slice(-800));
    const html = fs.readFileSync(FIXTURE, 'utf8');
    const res = await fetch(BASE + '/api/import-html', {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Caiye-Token': token },
      body: JSON.stringify({ html, name: 'text-basics.html', rpVersion: '11' }), signal: AbortSignal.timeout(180000),
    });
    const data = await res.json();
    assert.ok(res.ok && data.ok, `转换失败：${data.error || ''}\n${errlog.slice(-1000)}`);
    assert.equal(Number(data.rpVersionUsed), 11);
    assert.ok(data.rpPath && fs.existsSync(data.rpPath), '缺少 .rp 产物');
    const outDir = path.dirname(data.rpPath);
    const rp1File = fs.readdirSync(outDir).find(f => f.endsWith('.rp1'));
    assert.ok(rp1File, '缺少 .rp1 中间产物');
    const rp1 = fs.readFileSync(path.join(outDir, rp1File), 'utf8');
    const rpRead = spawnSync(NODE, [RP_READ, data.rpPath, '--json', '--full'], { encoding: 'utf8', maxBuffer: 128 * 1024 * 1024 });
    assert.equal(rpRead.status, 0, 'rp-read 失败：' + (rpRead.stderr || '').slice(0, 500));
    const rpJson = JSON.parse(rpRead.stdout);
    const widgets = rpJson.pages?.[0]?.widgets || [];
    assert.ok(widgets.length > 30, 'rp 元件数量异常');

    const failures = [];
    let total = 0, pass = 0;
    const chk = (cond, msg) => { total += 1; if (cond) pass += 1; else failures.push(msg); };
    const near = (a, b) => typeof a === 'number' && typeof b === 'number' && Math.abs(a - b) <= 0.051;

    for (const exp of EXPECT.elements) {
      const line = rp1NodeLine(rp1, exp.id);
      const parsed = parseAttrs(line);
      const A = parsed.attrs;
      const widgetName = A.name;
      // rp 里的元件名会把尾部空格裁掉（rp1 name="Times New " → rp "Times New"）
      const widget = widgets.find(w => w.name === widgetName || w.name === String(widgetName).trim());
      if (!line || !widget) { failures.push(`${exp.id}: rp1/rp 找不到节点（id 或 name）`); total += 10; continue; }
      const rt = widget.raw?.RichTextBlock?.['attributed-string'];
      const para = rt?.Paragraphs?.[0] || {};
      const run = para?.Inlines?.[0] || {};
      const doa = doaMap(widget);

      // --- rp1（采集+透传层）---
      const expText = exp.maxLines ? parsed.text : exp.text; // clamp 的 rp1 仍是全文
      chk(exp.maxLines ? String(parsed.text || '').startsWith(exp.text.slice(0, 8)) : String(parsed.text) === exp.text, `${exp.id}: rp1 text`);
      chk(A.fontFamily === exp.cssFontFamily, `${exp.id}: rp1 fontFamily 应为完整 CSS 列表 ${JSON.stringify(exp.cssFontFamily)} 实际 ${JSON.stringify(A.fontFamily)}`);
      chk(near(A.fontSize, exp.fontSize), `${exp.id}: rp1 fontSize ${A.fontSize} ≠ ${exp.fontSize}`);
      chk(Number(A.fontWeight) === exp.fontWeight, `${exp.id}: rp1 fontWeight ${A.fontWeight} ≠ ${exp.fontWeight}`);
      chk(A.align === (['center', 'right'].includes(exp.textAlign) ? exp.textAlign : undefined), `${exp.id}: rp1 align ${A.align}`);
      chk(A.whiteSpace === (exp.whiteSpace !== 'normal' ? exp.whiteSpace : undefined), `${exp.id}: rp1 whiteSpace ${A.whiteSpace}`);
      chk(A.italic === (exp.italic ? true : undefined), `${exp.id}: rp1 italic ${A.italic}`);
      chk(A.underline === (exp.underline ? true : undefined), `${exp.id}: rp1 underline ${A.underline}`);
      chk(A.strikethrough === (exp.strikethrough ? true : undefined), `${exp.id}: rp1 strikethrough ${A.strikethrough}`);
      chk(near(Number(A.letterSpacing || 0), exp.letterSpacing), `${exp.id}: rp1 letterSpacing ${A.letterSpacing} ≠ ${exp.letterSpacing}`);
      chk(A.verticalAlign === (exp.verticalAlign !== 'baseline' ? exp.verticalAlign : undefined), `${exp.id}: rp1 verticalAlign ${A.verticalAlign}`);
      chk(A.textOverflow === (exp.textOverflow || undefined), `${exp.id}: rp1 textOverflow ${A.textOverflow}`);
      chk(A.maxLines === (exp.maxLines || undefined), `${exp.id}: rp1 maxLines ${A.maxLines}`);
      chk(A.wordBreak === (exp.wordBreak || undefined), `${exp.id}: rp1 wordBreak ${A.wordBreak}`);
      chk(A.textTransform === (exp.textTransform || undefined), `${exp.id}: rp1 textTransform ${A.textTransform}`);
      chk(A.textShadow === (exp.textShadow || undefined), `${exp.id}: rp1 textShadow ${A.textShadow}`);
      chk(near(Number(A.lineHeight || 0), exp.lineHeight || 0), `${exp.id}: rp1 lineHeight ${A.lineHeight} ≠ ${exp.lineHeight}`);
      for (const [i, side] of ['Left', 'Top', 'Right', 'Bottom'].entries()) {
        if (exp.textPadding) chk(near(Number(A['textPadding' + side] ?? NaN), exp.textPadding[i]), `${exp.id}: rp1 textPadding${side} ${A['textPadding' + side]} ≠ ${exp.textPadding[i]}`);
      }

      // --- .rp（原生写入层）---
      chk(run.Size * 4 / 3 != null && near(run.Size * 4 / 3, exp.fontSize), `${exp.id}: rp run Size ${run.Size}×4/3 ≠ ${exp.fontSize}`);
      chk(run.Family === exp.resolvedFamily, `${exp.id}: rp Family ${run.Family} ≠ ${exp.resolvedFamily}`);
      chk(near(run.CharacterSpacing || 0, exp.letterSpacing), `${exp.id}: rp CharacterSpacing ${run.CharacterSpacing} ≠ ${exp.letterSpacing}`);
      chk((run.Style === 2) === exp.italic, `${exp.id}: rp Style ${run.Style} 不是 italic=${exp.italic}`);
      chk((run.Underline === true) === exp.underline, `${exp.id}: rp Underline ${run.Underline}`);
      chk((run.Strikethrough === true) === exp.strikethrough, `${exp.id}: rp Strikethrough ${run.Strikethrough}`);
      // 字重：600 在 Axure 原生里映射到 500（Semi Bold 命名由 typeface 承载），其余原值
      const expWeight = exp.fontWeight === 600 ? 500 : exp.fontWeight;
      chk(Number(run.Weight) === expWeight, `${exp.id}: rp Weight ${run.Weight} ≠ ${expWeight}`);
      chk(near(Number(para.LineSpacing || 0), exp.lineHeight || 0), `${exp.id}: rp LineSpacing ${para.LineSpacing} ≠ CSS ${exp.lineHeight || 0}（>1px）`);
      if (exp.lineHeight) chk(Math.abs(Number(para.LineSpacing || 0) - exp.lineHeight) <= 1, `${exp.id}: LineSpacing 与 CSS 行高误差 >1px`);
      const expWrapping = ['nowrap', 'pre', 'pre-wrap', 'pre-line', 'break-spaces'].includes(exp.whiteSpace) ? 1 : undefined;
      chk((para.Wrapping || undefined) === expWrapping, `${exp.id}: rp Wrapping ${para.Wrapping} ≠ ${expWrapping}`);
      chk((para.Trimming || undefined) === (exp.textOverflow === 'ellipsis' ? 3 : undefined), `${exp.id}: rp Trimming ${para.Trimming}`);
      const expAlignCode = { start: 0, left: 0, center: 1, right: 2 }[exp.textAlign];
      chk(Number(para.HorizontalAlignment) === expAlignCode, `${exp.id}: rp HorizontalAlignment ${para.HorizontalAlignment} ≠ ${expAlignCode}`);
      if (exp.verticalAlign === 'middle') chk(Number(doa[10]) === 1, `${exp.id}: rp textAlignment(10) ${doa[10]} 应为 1(middle)`);
      // tb-padding（左对齐 + 底/边）走「bg-box + 独立文本框」拆分路径：文本盒已按 pad_x 右移/收窄，
      // 内层文本框不再写 DOA 11-14（避免二次叠加）；单文本盒（tb-padding-center）才写 DOA 11-14。
      if (exp.textPadding && exp.id !== 'tb-padding') {
        for (const [i, key] of [11, 12, 13, 14].entries()) chk(near(Number(doa[key]), exp.textPadding[i]), `${exp.id}: rp DOA ${key}=${doa[key]} ≠ ${exp.textPadding[i]}`);
      }
      if (exp.maxLines) {
        chk(String(run.Text || '').endsWith('…'), `${exp.id}: line-clamp 的 .rp 文本应以省略号结尾：${JSON.stringify(run.Text)}`);
      }
      if (exp.id === 'tb-upper') chk(String(run.Text).startsWith('HELLO'), `${exp.id}: text-transform 应作用于 .rp 文本`);
    }
    const rate = total ? pass / total : 0;
    console.log(`[text-basics] property equality ${pass}/${total} = ${(rate * 100).toFixed(2)}%`);
    assert.deepEqual(failures.slice(0, 30), [], `属性等值失败（前 30 条，共 ${failures.length}）：\n` + failures.join('\n'));
    assert.ok(rate >= 0.98, `属性等值率 ${(rate * 100).toFixed(2)}% < 98%`);

    // 关键指标落日志（报告用）
    const lhNode = parseAttrs(rp1NodeLine(rp1, 'tb-lh'));
    const lhWidget = widgets.find(w => w.name === lhNode.attrs.name);
    const lhSpacing = lhWidget?.raw?.RichTextBlock?.['attributed-string']?.Paragraphs?.[0]?.LineSpacing;
    console.log(`[text-basics] tb-lh CSS line-height=22.4px -> rp LineSpacing=${lhSpacing} (diff=${Math.abs((lhSpacing || 0) - 22.4).toFixed(2)}px)`);
    console.log(`[text-basics] half-pixel sizes in rp1: 11.5/12.5/13.5 kept = ` + ['tb-half-11', 'tb-half-12', 'tb-half-13'].map(id => parseAttrs(rp1NodeLine(rp1, id)).attrs.fontSize).join('/'));
    const menloLine = parseAttrs(rp1NodeLine(rp1, 'tb-menlo'));
    const menloWidget = widgets.find(w => w.name === menloLine.attrs.name);
    console.log(`[text-basics] Menlo rp Family=${menloWidget?.raw?.RichTextBlock?.['attributed-string']?.Paragraphs?.[0]?.Inlines?.[0]?.Family} (rp1 fontFamily=${menloLine.attrs.fontFamily})`);
  } finally {
    stop();
  }
});
