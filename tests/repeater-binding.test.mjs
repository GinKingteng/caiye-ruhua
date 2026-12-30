// 中继器表格行文本绑定：native-repeater-table 不能只把 [[Item.列名]] 写成 RichTextBlock 字面文本，
// 必须产出 Repeater 的 OnBeforeItemLoad（event-type 291）→ SetWidgetRichText 表达式动作。
// 本测试用隔离实例把 baseline-full.html 转成 v11 .rp 后：① 断言 rp 结构里确实有表达式节点、
// 列变量 GUID 对齐、DataSet 列名是 STO 可接受的 ASCII 标识符，行模板不含字面量；
// ② 本机有 Axure 11 + dotnet + Chrome 时再跑官方 HTML 导出，断言导出模板无 [[Item. 字面量、
// data.js 里 STO 编译成功（sto:"item"，无 sto:"error"），并用无头 Chrome 断言渲染后的 DOM
// 出现 SO-20240618 等数据。缺环境只跳过 ②，并明确标注。
import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn, spawnSync } from 'node:child_process';
import { pathToFileURL, fileURLToPath } from 'node:url';

const DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SERVER = path.join(DIR, 'server.mjs');
const FIXTURE = path.join(DIR, 'tests/fixtures/baseline-full.html');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const freePort = () => new Promise((resolve, reject) => {
  const s = net.createServer(); s.once('error', reject);
  s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
});

const loadPageData = async (file) => {
  const vm = await import('node:vm');
  let captured = null;
  const sandbox = { $axure: { loadCurrentPage: (d) => { captured = d; } } };
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(file, 'utf8'), sandbox);
  return captured;
};
// 测试自起的 HTTP server 与 Chrome 在同一个进程里跑：必须异步 spawn，spawnSync 会阻塞事件循环，
// 导致 Chrome 请求无人应答、挂到超时被杀（exit 143）。
const runChrome = (bin, args, timeoutMs = 60000) => new Promise((resolve, reject) => {
  const p = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '', err = '';
  p.stdout.on('data', (b) => { out += b; });
  p.stderr.on('data', (b) => { err += b; });
  const timer = setTimeout(() => { try { p.kill('SIGTERM'); } catch {} reject(new Error('Chrome 超时：' + err.slice(-500))); }, timeoutMs);
  p.on('error', (e) => { clearTimeout(timer); reject(e); });
  p.on('close', (code) => { clearTimeout(timer); resolve({ status: code, stdout: out, stderr: err }); });
});
const fieldOf = (node, key) => node?.entries?.find(([k]) => k.text === key)?.[1];
const listOf = (node) => node?.items ?? [];
const collectRefsDeep = (graph, id, out = new Set()) => {
  if (!id || out.has(id) || !graph.objects.has(id)) return out;
  out.add(id);
  const walk = (n) => {
    if (!n || typeof n !== 'object') return;
    if (n.tag === 3) { collectRefsDeep(graph, n.value, out); return; }
    if (n.tag === 1 && n.entries) for (const [k, v] of n.entries) { walk(k); walk(v); }
    else if (n.tag === 2 && n.items) n.items.forEach(walk);
  };
  walk(graph.objects.get(id).body);
  return out;
};
const shapeText = (graph, shape) => {
  const rich = fieldOf(shape.body, 'RichTextBlock');
  if (!rich) return '';
  const paras = listOf(fieldOf(fieldOf(rich, 'attributed-string'), 'Paragraphs'));
  return paras.map(p => listOf(fieldOf(p, 'Inlines')).map(r => fieldOf(r, 'Text')?.text ?? '').join('')).join('');
};

test('中继器行文本绑定：rp 有 OnBeforeItemLoad 表达式，官方渲染显示每行数据', { timeout: 300000 }, async (t) => {
  const iso = fs.mkdtempSync(path.join(os.tmpdir(), 'caiye-repeater-binding-'));
  const port = await freePort();
  const TOKEN = 'repeater-binding-token';
  const child = spawn(process.execPath, [SERVER], {
    cwd: DIR,
    env: {
      ...process.env, PORT: String(port), PROTO_DATA: path.join(iso, 'data'), PROTO_OUT: path.join(iso, 'out'), PROTO_API_TOKEN: TOKEN,
      PROTO_USAGE_DISABLED: '1', PROTO_USAGE_TEST: '1', PROTO_USAGE_ENDPOINT: 'http://127.0.0.1:1/usage', PROTO_OPEN_NOOP: '1',
    },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let err = '';
  child.stderr.on('data', (b) => { err += String(b); });
  const base = `http://127.0.0.1:${port}`;
  const H = { 'Content-Type': 'application/json', 'X-Caiye-Token': TOKEN };
  try {
    let up = false;
    for (let i = 0; i < 200; i++) {
      if (child.exitCode !== null) break;
      try { if ((await fetch(base + '/api/health')).ok) { up = true; break; } } catch {}
      await sleep(150);
    }
    assert.ok(up, '隔离 server 未启动\n' + err.slice(-1200));
    const jobId = 'repbind' + Date.now().toString(36);
    const resp = await fetch(base + '/api/import-html', {
      method: 'POST', headers: H,
      body: JSON.stringify({ html: fs.readFileSync(FIXTURE, 'utf8'), name: 'baseline-full.html', rpVersion: 11, jobId }),
    });
    const j = await resp.json();
    assert.equal(resp.status, 200, JSON.stringify(j).slice(0, 400) + ' / ' + err.slice(-600));
    assert.equal(j.ok, true, 'baseline-full v11 转换应成功: ' + JSON.stringify(j).slice(0, 400));
    assert.ok(Array.isArray(j.nativeRepeaters) && j.nativeRepeaters.length >= 2, 'baseline-full 应物化出多个中继器: ' + JSON.stringify(j.nativeRepeaters).slice(0, 300));
    assert.ok(j.nativeRepeaters.every(r => r.ok === true), '所有中继器报告应 ok: ' + JSON.stringify(j.nativeRepeaters).slice(0, 400));
    assert.ok(j.rpPath && fs.existsSync(j.rpPath), '响应应给出 rpPath');
    const rpPath = j.rpPath;

    // ---- 结构断言：解析生成的 .rp，检查 Repeater 行模板与 InteractionMap ----
    const { readRecords } = await import(pathToFileURL(path.join(DIR, 'vendor/zee-rp/scripts/rp-records.mjs')).href);
    const { parsePayload } = await import(pathToFileURL(path.join(DIR, 'vendor/zee-rp/scripts/parse-payload.mjs')).href);
    const pageRecs = readRecords(fs.readFileSync(rpPath)).filter(r => r.className === 'Axure:Page');
    let checkedRepeaters = 0, checkedColumns = 0;
    for (const rec of pageRecs) {
      const graph = parsePayload(rec);
      const repeaters = [...graph.objects.values()].filter(o => o.className === 'Axure:DiagramObject:Repeater');
      for (const repeater of repeaters) {
        checkedRepeaters++;
        const dataSet = graph.objects.get(fieldOf(repeater.body, 'Data').value);
        assert.ok(dataSet, '中继器应有 DataSet');
        const columns = listOf(fieldOf(dataSet.body, 'columns'));
        assert.ok(columns.length > 0, 'DataSet 应有列');
        const propByVarId = new Map();
        for (const item of columns) {
          const prop = graph.objects.get(item.value);
          const name = fieldOf(prop.body, 'name').text;
          // Axure STO 编译器的标识符只接受 ASCII：中文列名会让 [[Item.订单名]] 编译成 sto:"error"
          assert.match(name, /^[A-Za-z_][A-Za-z0-9_]*$/, `DataSet 列名必须是 STO 可接受的 ASCII 标识符，实际 "${name}"`);
          propByVarId.set(fieldOf(prop.body, 'variable-id').value, name);
        }
        for (const item of listOf(fieldOf(dataSet.body, 'rows'))) {
          const row = graph.objects.get(item.value);
          for (const el of listOf(fieldOf(row.body, 'elements'))) {
            const element = graph.objects.get(el.value);
            assert.ok(propByVarId.has(fieldOf(element.body, 'column-id').value), 'DataSet:Element.column-id 应等于某列的 variable-id GUID');
          }
        }
        const ixRef = fieldOf(repeater.body, 'InteractionMap');
        assert.ok(ixRef, '中继器应有 InteractionMap（行文本绑定）');
        const ids = collectRefsDeep(graph, ixRef.value);
        const objects = [...ids].map(id => graph.objects.get(id)).filter(Boolean);
        const events = objects.filter(o => o.className === 'Axure:InteractionEvent');
        assert.ok(events.some(o => fieldOf(o.body, 'event-type')?.value === 291), '应有 OnBeforeItemLoad（event-type 291）事件');
        const literals = objects.filter(o => o.className === 'Axure:Expr:StringLiteral' && (fieldOf(o.body, 'value')?.text ?? '').startsWith('[[Item.'));
        assert.ok(literals.length >= columns.length, `每列应有一条 Item 表达式 StringLiteral：${literals.length} vs ${columns.length}`);
        for (const literal of literals) {
          const value = fieldOf(literal.body, 'value').text;
          const m = /^\[\[Item\.([A-Za-z_][A-Za-z0-9_]*)\]\]$/.exec(value);
          assert.ok(m, `表达式应是 STO 可编译的 ASCII 列引用，实际 ${value}`);
          assert.equal(fieldOf(literal.body, 'repeater-scope').value, dataSet.id, 'StringLiteral.repeater-scope 应指向该中继器的 DataSet');
          const identifiers = listOf(fieldOf(literal.body, 'variable-identifiers'));
          assert.ok(identifiers.length >= 1, 'StringLiteral 应挂 TextVariableIdentifier');
          const ident = graph.objects.get(identifiers[0].value);
          assert.equal(ident.className, 'Axure:Expr:TextVariableIdentifier');
          const varId = fieldOf(ident.body, 'Id').value;
          assert.equal(propByVarId.get(varId), m[1], 'TextVariableIdentifier.Id 应指向同名 DataSet 列的 variable-id GUID');
          assert.equal(fieldOf(ident.body, 'Name').text, `Item.${m[1]}`, 'TextVariableIdentifier.Name 应与表达式一致');
          checkedColumns++;
        }
        const calls = objects.filter(o => o.className === 'Axure:Expr:FCall');
        assert.ok(calls.filter(c => fieldOf(c.body, 'function-name')?.text === 'SetWidgetRichText').length >= columns.length, '每列应有 SetWidgetRichText 动作');
        const baseDiagram = graph.objects.get(fieldOf(repeater.body, 'BaseDiagram').value);
        const shapes = listOf(fieldOf(baseDiagram.body, 'diagram-objects')).map(it => graph.objects.get(it.value)).filter(Boolean);
        assert.ok(shapes.length > 0, '行模板应有形状');
        for (const shape of shapes) {
          assert.ok(!shapeText(graph, shape).includes('[[Item.'), '行模板形状的 RichTextBlock 不应残留 [[Item. 字面量：' + shapeText(graph, shape));
        }
      }
    }
    assert.ok(checkedRepeaters >= 2, '应检查到至少 2 个中继器实例，实际 ' + checkedRepeaters);
    assert.ok(checkedColumns >= 10, '应检查到两页中继器的多列绑定，实际 ' + checkedColumns);

    // ---- 官方渲染断言：缺 Axure 11 环境时 skip 并标注 ----
    const runtime = JSON.parse(spawnSync(process.execPath, [path.join(DIR, 'scripts/fidelity/detect-axure-runtime.mjs')], { encoding: 'utf8', timeout: 60000 }).stdout || '{}');
    if (!runtime.usable?.[11] || !runtime.chrome?.path) {
      t.skip('本机缺 Axure 11 官方导出依赖（dotnet/Axure 11/Chrome），已跳过官方 HTML 渲染断言；结构断言已通过');
      return;
    }
    const previewOut = path.join(iso, 'preview');
    const exported = spawnSync(process.execPath, [path.join(DIR, 'scripts/fidelity/axure-official-preview.mjs'), '--rp', rpPath, '--out', previewOut, '--version', '11'], { encoding: 'utf8', timeout: 240000, maxBuffer: 16 * 1024 * 1024 });
    assert.equal(exported.status, 0, '官方 HTML 导出应成功（exit 0）：' + String(exported.stderr || exported.stdout).slice(-800));
    const htmlDir = path.join(previewOut, 'html');
    for (const page of ['概览', '报表']) {
      const templateHtml = fs.readFileSync(path.join(htmlDir, page + '.html'), 'utf8');
      assert.ok(!templateHtml.includes('[[Item.'), `官方导出的 ${page}.html 模板不应有 [[Item. 字面量`);
      // data.js 把 "sto"/"item" 都压成短变量名（如 qu="sto",qv="item"），必须加载后看结构，不能 grep 原文。
      const pageData = await loadPageData(path.join(htmlDir, 'files', page, 'data.js'));
      const itemLiterals = [];
      const walk = (o) => {
        if (!o || typeof o !== 'object') return;
        if (Array.isArray(o)) { o.forEach(walk); return; }
        if (o.exprType === 'stringLiteral' && /^\[\[Item\./.test(o.value ?? '')) itemLiterals.push(o);
        for (const k of Object.keys(o)) walk(o[k]);
      };
      walk(pageData);
      assert.ok(itemLiterals.length >= 1, `${page} 的 data.js 应有 [[Item. 表达式节点`);
      for (const lit of itemLiterals) {
        assert.ok(Array.isArray(lit.stos) && lit.stos.some(s => s && s.sto === 'item'), `${page} 的 Item 表达式 STO 应编译为 item：${JSON.stringify(lit.stos)}`);
        assert.ok(lit.stos.every(s => s && s.sto !== 'error'), `${page} 的 data.js 不应有编译失败的 STO（sto:"error"）`);
      }
    }
    // 无头 Chrome 读渲染后的 DOM：必须出现真实订单数据，且无 [[Item. 残留
    const mime = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.png': 'image/png', '.svg': 'image/svg+xml', '.json': 'application/json' };
    const server = http.createServer((req, res) => {
      try {
        const p = decodeURIComponent(new URL(req.url, 'http://x').pathname);
        const fp = path.normalize(path.join(htmlDir, p));
        if (!fp.startsWith(htmlDir) || !fs.existsSync(fp) || !fs.statSync(fp).isFile()) { res.writeHead(404); res.end(); return; }
        res.writeHead(200, { 'Content-Type': mime[path.extname(fp)] || 'application/octet-stream' });
        fs.createReadStream(fp).pipe(res);
      } catch { res.writeHead(500); res.end(); }
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const httpPort = server.address().port;
    try {
      // baseline-full 实际物化出中继器的是 概览（5 列）与 报表（6 列）两页。
      const expectations = { '概览': ['SO-20240618', '杭州青藤科技有限公司'], '报表': ['06-01', '华东一组'] };
      for (const [page, needles] of Object.entries(expectations)) {
        const dump = await runChrome(runtime.chrome.path, ['--disable-gpu', '--no-sandbox', '--virtual-time-budget=12000', '--dump-dom', `http://127.0.0.1:${httpPort}/${encodeURIComponent(page + '.html')}`]);
        assert.equal(dump.status, 0, `Chrome 读取 ${page} 渲染 DOM 失败：` + String(dump.stderr).slice(-500));
        const dom = String(dump.stdout || '');
        for (const needle of needles) assert.ok(dom.includes(needle), `${page} 渲染后的 DOM 应出现 ${needle}`);
        assert.ok(!dom.includes('[[Item.'), `${page} 渲染后的 DOM 不应残留 [[Item. 字面量`);
      }
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  } finally {
    try { child.kill('SIGTERM'); } catch {}
    await sleep(300);
    try { fs.rmSync(iso, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch {}
  }
});
