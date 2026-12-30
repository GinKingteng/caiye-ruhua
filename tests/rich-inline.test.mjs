// 富文本行内多 span（P0-3）回归：
// rich-inline.html 走隔离实例转换 v11 后：
// 1) 每段落只产生 1 个 Axure 文字元件（VectorShape + 多 paragraph / 多 run），不再拆成 -s1..-sN 子元件；
// 2) .rp 原生 RichTextBlock 的 Paragraphs/Inlines 保留颜色/字重/斜体/下划线/字号/字距/删除线；
// 3) line-clamp:2 → 截到 2 段、末尾 run 加省略号、被截内容不再出现；
// 4) white-space: pre-wrap → 保留前导/连续空格与显式换行（3 段）。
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
const FIXTURE = path.join(DIR, 'tests/fixtures/rich-inline.html');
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

async function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.on('error', reject);
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
  });
}

// rp 原生结构读取辅助
function parasOf(w) { return w?.raw?.RichTextBlock?.['attributed-string']?.Paragraphs || []; }
function runsOf(w) { return parasOf(w).flatMap(p => p.Inlines || []); }
function textOf(w) { return runsOf(w).map(r => String(r.Text ?? '')).join(''); }
function paraTexts(w) { return parasOf(w).map(p => (p.Inlines || []).map(r => String(r.Text ?? '')).join('')); }
function findRun(w, text) {
  const runs = runsOf(w);
  return runs.find(r => String(r.Text ?? '') === text) || runs.find(r => String(r.Text ?? '').includes(text));
}

test('rich-inline.html：多 span 段落合并为单一文字元件（多 paragraph / 多 run），clamp 与 pre-wrap 语义正确', async () => {
  const port = await freePort();
  const iso = fs.mkdtempSync(path.join(os.tmpdir(), 'caiye-rich-inline-'));
  fs.mkdirSync(path.join(iso, 'data'), { recursive: true });
  fs.writeFileSync(path.join(iso, 'data', 'config.json'), JSON.stringify({ python: PY.bin }));
  const token = 'rich-inline-tok';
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
      body: JSON.stringify({ html, name: 'rich-inline.html', rpVersion: '11' }), signal: AbortSignal.timeout(180000),
    });
    const data = await res.json();
    assert.ok(res.ok && data.ok, `转换失败：${data.error || ''}\n${errlog.slice(-1000)}`);
    assert.equal(Number(data.rpVersionUsed), 11);
    assert.ok(data.rpPath && fs.existsSync(data.rpPath), '缺少 .rp 产物');
    const outDir = path.dirname(data.rpPath);
    assert.ok(fs.readdirSync(outDir).some(f => f.endsWith('.rp1')), '缺少 .rp1 中间产物');

    const rpRead = spawnSync(NODE, [RP_READ, data.rpPath, '--json', '--full'], { encoding: 'utf8', maxBuffer: 128 * 1024 * 1024 });
    assert.equal(rpRead.status, 0, 'rp-read 失败：' + (rpRead.stderr || '').slice(0, 500));
    const rpJson = JSON.parse(rpRead.stdout);
    const widgets = rpJson.pages?.[0]?.widgets || [];
    assert.ok(widgets.length > 5, 'rp 元件数量异常');

    // ---- 1) 一段 = 1 个文字元件 ----
    const richWidgets = widgets.filter(w => runsOf(w).length > 0);
    assert.equal(richWidgets.length, 5, '5 个段落应各只产生 1 个文字元件，实际: ' + JSON.stringify(richWidgets.map(w => w.name)));
    assert.ok(widgets.every(w => !/-s\d+$/.test(String(w.name || ''))), '不应再有 -s1..-sN 的 span 拆分元件');
    // 每段对应的文字元件唯一（旧实现会有 4~13 个元件命中同一段文本）
    for (const needle of ['红色强调', '链接前段', '多行截断', '紫色片段', '基线文字']) {
      const hits = widgets.filter(w => textOf(w).includes(needle));
      assert.equal(hits.length, 1, `"${needle}" 所在的段落产生了 ${hits.length} 个文字元件（应为 1）`);
      assert.equal(hits[0].type, 'VectorShape', `"${needle}" 段落应是 Axure VectorShape 文字元件`);
    }

    // ---- 2) 混合样式段：2 个视觉行 → 2 个 paragraph，13 个 run ----
    const mixed = widgets.find(w => textOf(w).includes('红色强调'));
    assert.ok(mixed, '找不到混合样式段落');
    assert.equal(parasOf(mixed).length, 2, 'rt-mixed 应切成 2 个 paragraph（Chrome 视觉行）');
    assert.deepEqual(paraTexts(mixed), [
      '这是一段红色强调文字，接着是加粗重点和斜体注释，还有下划线链接以及大号字',
      '和宽字距，最后回到普通正文并自然换行成两行。',
    ]);
    assert.equal(runsOf(mixed).length, 13, 'rt-mixed 应保留全部 13 个 run');
    const runRed = findRun(mixed, '红色强调');
    assert.ok(runRed, '缺少红色强调 run');
    assert.equal((runRed.Color >>> 0), 0xFFC0392B, 'run 颜色（红色强调）应为 #C0392B');
    assert.equal(Number(findRun(mixed, '加粗重点').Weight), 700, 'run 字重（加粗重点）应为 700');
    assert.equal(Number(findRun(mixed, '斜体注释').Style), 2, 'run 斜体（斜体注释）Style 应为 2');
    assert.equal(Boolean(findRun(mixed, '下划线链接').Underline), true, 'run 下划线（下划线链接）应为 true');
    assert.equal(Number(findRun(mixed, '大号字').Size) * 4 / 3, 20, 'run 字号（大号字）应还原 20px（rp 存 pt）');
    assert.equal(Number(findRun(mixed, '宽字距').CharacterSpacing), 2, 'run 字距（宽字距）应为 2px');
    assert.equal(Number(parasOf(mixed)[0].LineSpacing), 26, 'paragraph LineSpacing 应为 CSS 行高 26px');
    assert.equal(Number(parasOf(mixed)[1].LineSpacing), 26, '第二段 LineSpacing 应为 26px');

    // ---- 3) 单行省略号：1 个 paragraph，nowrap + ellipsis（Wrapping=1 / Trimming=3），4 个 run ----
    const ell = widgets.find(w => textOf(w).includes('链接前段'));
    assert.equal(parasOf(ell).length, 1, 'rt-ellipsis 应为 1 个 paragraph');
    assert.equal(Number(ell.w), 300, 'rt-ellipsis 应保留源容器宽 300px（不能撑大到全文宽）');
    assert.equal(Number(parasOf(ell)[0].Wrapping), 1, 'rt-ellipsis 应写 Wrapping=1（nowrap）');
    assert.equal(Number(parasOf(ell)[0].Trimming), 3, 'rt-ellipsis 应写 Trimming=3（ellipsis）');
    assert.ok(runsOf(ell).length >= 3, 'rt-ellipsis 应保留前 3 个可见 run');
    assert.ok(String(runsOf(ell)[runsOf(ell).length - 1].Text).endsWith('…'), 'rt-ellipsis 末 run 应以省略号结尾');
    assert.ok(!textOf(ell).includes('斜体尾部'), 'rt-ellipsis 被省略号截掉的“斜体尾部”不应出现在文本里');
    assert.equal((findRun(ell, '链接前段').Color >>> 0), 0xFF1D4ED8, '链接前段颜色应为 #1D4ED8');
    assert.equal(Number(findRun(ell, '加粗中段').Weight), 700, '加粗中段 Weight 应为 700');

    // ---- 4) line-clamp: 2 → 2 个 paragraph、末 run 以省略号结尾、被截断的尾部不再出现 ----
    const clamp = widgets.find(w => textOf(w).includes('多行截断'));
    assert.equal(parasOf(clamp).length, 2, 'rt-clamp 应只有 2 个 paragraph');
    assert.deepEqual(paraTexts(clamp), [
      '多行截断段落带加粗片段，文本需要足够长才能在四百二十像素',
      '宽的两行里放不下，从而触发两行截断并显示省略号，结尾的…',
    ], 'rt-clamp 两行文本应与源页两条视觉行一致（真度量折行）');
    const clampRuns = runsOf(clamp);
    assert.ok(String(clampRuns[clampRuns.length - 1].Text).endsWith('…'), 'rt-clamp 最后一个 run 应以省略号结尾');
    assert.ok(!textOf(clamp).includes('删除线'), 'rt-clamp 被截断的“删除线尾部”不应出现');
    assert.equal(Number(findRun(clamp, '带加粗片段').Weight), 700, 'rt-clamp 的加粗 run 应保留');

    // ---- 5) pre-wrap → 3 个 paragraph，前导/连续空格与换行保留 ----
    const pre = widgets.find(w => textOf(w).includes('紫色片段'));
    assert.equal(parasOf(pre).length, 3, 'rt-prewrap 应保留 3 个显式行（paragraph）');
    assert.deepEqual(paraTexts(pre), [
      '第一行紫色片段保留前导空格',
      '    第二行  连续三个空格加粗后继续',
      '第三行 tail with  two spaces',
    ], 'rt-prewrap 应保留 4 空格缩进 / 双空格 / 双空格 tail');
    assert.equal((findRun(pre, '紫色片段').Color >>> 0), 0xFF9333EA, '紫色片段颜色应为 #9333EA');
    assert.equal(Number(findRun(pre, '加粗').Weight), 700, 'pre-wrap 内加粗 run 应保留');
    assert.equal(Number(parasOf(pre)[0].Wrapping), 1, 'pre-wrap 应写 Wrapping=1（显式行不再二次折行）');

    // ---- 6) vertical-align 混排段：仍是 1 个元件 1 个 paragraph 多 run（上标/下标暂按同字号 run 写入） ----
    const va = widgets.find(w => textOf(w).includes('上标'));
    assert.equal(parasOf(va).length, 1, 'rt-va 应为 1 个 paragraph');
    assert.ok(runsOf(va).length >= 5, 'rt-va 应保留多 run');
    assert.equal(Number(findRun(va, '上标').Size) * 4 / 3, 11, '上标 run 字号应为 11px');
    assert.equal(Number(findRun(va, '基线文字').Size) * 4 / 3, 15, '基线文字字号应为 15px');

    console.log(`[rich-inline] total widgets=${widgets.length} text widgets=${richWidgets.length} ` +
      `mixed paras/runs=${parasOf(mixed).length}/${runsOf(mixed).length} ` +
      `clamp paras=${parasOf(clamp).length} prewrap paras=${parasOf(pre).length}`);
  } finally {
    stop();
  }
});
