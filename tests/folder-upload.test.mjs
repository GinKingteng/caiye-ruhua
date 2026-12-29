// 裁页入画 · 文件夹整包上传测试（node --test，无第三方依赖）
// 覆盖：纯逻辑（路径规范化/入口选择/限制/HTML 重写）+ 隔离实例（随机端口、临时 PROTO_DATA/PROTO_OUT）
//   目录上传 → 任务创建 → /src 源预览（HTML + css/js/图片/字体等相对资源，无 token）→ 转换 done 且产物存在
//   → 重转（新版本复制资源树）→ 重启/换端口后再转 → open-html → 单文件上传不回归
//   路径穿越 / 绝对路径 / 反斜杠 / NUL / 符号链接 / 同名覆盖 → 全部拒绝；数量/单文件/总大小/深度上限可测。
import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  classifyFolderEntries, normalizeFolderPath, pickEntryHtml, rewriteFolderHtml,
  folderServiceBase, folderLimits, FOLDER_LIMITS_DEFAULTS,
} from '../lib/folder-site.mjs';

const DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SERVER = path.join(DIR, 'server.mjs');
const FIX = path.join(DIR, 'tests', 'fixtures', 'folder-site');
const TOKEN = 'folder-upload-test-token';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const freePort = () => new Promise((resolve) => {
  const s = net.createServer();
  s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
});

function listFixture(root) {
  const out = [];
  const walk = (d, rel) => {
    for (const name of fs.readdirSync(d).sort()) {
      const abs = path.join(d, name);
      const r = rel ? rel + '/' + name : name;
      const st = fs.statSync(abs);
      if (st.isDirectory()) walk(abs, r);
      else out.push({ path: r, size: st.size, abs });
    }
  };
  walk(root, '');
  return out;
}
function pngMagic(buf) { return buf.length > 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4E && buf[3] === 0x47; }

test('folder-site 纯逻辑：路径规范化 / 入口选择 / 上限 / HTML 重写', () => {
  /* ---- 路径规范化 ---- */
  for (const bad of ['', '/etc/passwd', 'C:/x.html', 'a\\b.html', 'a/../b.html', 'a/./b.html', './a.html', 'a//b.html', 'a/', '../x.html', 'a\0b.html', 'a#b.html', 'a b.html/']) {
    assert.equal(normalizeFolderPath(bad), null, '应拒绝：' + JSON.stringify(bad));
  }
  assert.equal(normalizeFolderPath('sub/中文 目录/a.png'), 'sub/中文 目录/a.png');
  assert.equal(normalizeFolderPath('sub/page.html'), 'sub/page.html');

  /* ---- 入口选择 ---- */
  assert.equal(pickEntryHtml(['a.html', 'index.htm', 'sub/x.html']), 'index.htm', '根 index.htm 优先于普通根 html');
  assert.equal(pickEntryHtml(['index.htm', 'index.html']), 'index.html', 'index.html 优先于 index.htm');
  assert.equal(pickEntryHtml(['sub/b.html', 'z.html', 'a.html']), 'a.html', '无 index 时取根目录第一个 html');
  assert.equal(pickEntryHtml(['sub/z.html', 'sub/a.htm']), 'sub/a.htm', '根目录没有 html 时取任意位置第一个（子目录按路径排序）');
  assert.equal(pickEntryHtml(['index.html', 'sub/page.html'], 'sub/page.html'), 'sub/page.html', '显式入口生效');
  assert.equal(pickEntryHtml(['css/a.css']), null);
  assert.equal(pickEntryHtml([], null), null);
  assert.throws(() => pickEntryHtml(['index.html'], '../index.html'), (e) => e.code === 'E_FOLDER_BAD_ENTRY');
  assert.throws(() => pickEntryHtml(['index.html'], 'css/a.css'), (e) => e.code === 'E_FOLDER_BAD_ENTRY');

  /* ---- 清单分类：隐藏 / 不支持 / 空 / 过深 → 跳过；重复 / 非法 / 超限 → 报错 ---- */
  const limits = { ...FOLDER_LIMITS_DEFAULTS };
  assert.deepEqual({ ...limits }, { maxFiles: 500, maxFileBytes: 8388608, maxTotalBytes: 41943040, maxDepth: 12, sessionTtlMs: 3600000 });
  const cls = classifyFolderEntries([
    { path: 'index.html', size: 10 }, { path: 'img/a.png', size: 2 },
    { path: '.git/config', size: 5 }, { path: '.env', size: 5 }, { path: 'Thumbs.db', size: 5 }, { path: '__MACOSX/x.js', size: 5 }, { path: 'node_modules/pkg/index.js', size: 5 },
    { path: 'notes.xyz', size: 5 }, { path: 'empty.css', size: 0 },
    { path: 'a/b/c/d/e/f/g/h/i/j/k/l/deep.js', size: 1 },
  ], limits);
  assert.deepEqual(cls.accepted.map((f) => f.path), ['index.html', 'img/a.png']);
  assert.equal(cls.skipped.filter((s) => s.reason === 'hidden').length, 5);
  assert.equal(cls.skipped.filter((s) => s.reason === 'unsupported').length, 1);
  assert.equal(cls.skipped.filter((s) => s.reason === 'empty').length, 1);
  assert.equal(cls.skipped.filter((s) => s.reason === 'too-deep').length, 1);
  assert.equal(cls.totalBytes, 12);

  assert.throws(() => classifyFolderEntries([], limits), (e) => e.code === 'E_FOLDER_EMPTY' && e.status === 400);
  assert.throws(() => classifyFolderEntries([{ path: 'css/a.css', size: 1 }], limits), (e) => e.code === 'E_FOLDER_NO_HTML' && e.status === 400);
  assert.throws(() => classifyFolderEntries([{ path: 'index.html', size: 1 }, { path: '../evil.html', size: 1 }], limits), (e) => e.code === 'E_FOLDER_BAD_PATH' && e.status === 400);
  assert.throws(() => classifyFolderEntries([{ path: 'index.html', size: 1 }, { path: '/abs.html', size: 1 }], limits), (e) => e.code === 'E_FOLDER_BAD_PATH');
  assert.throws(() => classifyFolderEntries([{ path: 'index.html', size: 1 }, { path: 'a\\b.png', size: 1 }], limits), (e) => e.code === 'E_FOLDER_BAD_PATH');
  assert.throws(() => classifyFolderEntries([{ path: 'index.html', size: 1 }, { path: '../x', size: 1 }], limits), (e) => e.code === 'E_FOLDER_BAD_PATH');
  assert.throws(() => classifyFolderEntries([{ path: 'img/A.png', size: 1 }, { path: 'img/a.png', size: 1 }, { path: 'index.html', size: 1 }], limits), (e) => e.code === 'E_FOLDER_DUPLICATE_PATH' && e.status === 400);
  // 单文件 > 8MB
  assert.throws(() => classifyFolderEntries([{ path: 'index.html', size: limits.maxFileBytes + 1 }], limits), (e) => e.code === 'E_FOLDER_FILE_TOO_LARGE' && e.status === 413);
  // 总大小 > 40MB（每个都不超 8MB）
  const big = [{ path: 'index.html', size: 8 * 1024 * 1024 }];
  for (let i = 0; i < 5; i++) big.push({ path: `f${i}.js`, size: 8 * 1024 * 1024 });
  assert.throws(() => classifyFolderEntries(big, limits), (e) => e.code === 'E_FOLDER_TOO_LARGE' && e.status === 413);
  // 文件数 > 500
  const many = [{ path: 'index.html', size: 1 }];
  for (let i = 0; i < 500; i++) many.push({ path: `f${i}.js`, size: 1 });
  assert.throws(() => classifyFolderEntries(many, limits), (e) => e.code === 'E_FOLDER_TOO_MANY_FILES' && e.status === 413);
  // 过深的 html（没有其它 html）→ E_FOLDER_TOO_DEEP
  assert.throws(() => classifyFolderEntries([{ path: 'a/b/c/d/e/f/g/h/i/j/k/l/m/index.html', size: 1 }], limits), (e) => e.code === 'E_FOLDER_TOO_DEEP' && e.status === 413);

  /* ---- HTML 重写（转换引擎只拿一个字符串；资源引用改为服务端绝对 URL + base） ---- */
  const origin = 'http://127.0.0.1:45678';
  const pk = 'abcdef0123456789abcdef01234567';
  const base = folderServiceBase(origin, pk, 'index.html');
  assert.equal(base, `http://127.0.0.1:45678/src/${pk}/`);
  assert.equal(folderServiceBase(origin, pk, 'sub/page.html'), `http://127.0.0.1:45678/src/${pk}/sub/`);

  const idx = rewriteFolderHtml(fs.readFileSync(path.join(FIX, 'index.html'), 'utf8'), { origin, previewKey: pk, entry: 'index.html' });
  assert.ok(idx.includes(`<base href="${base}">`), '注入对应入口目录的 base');
  assert.ok(idx.includes(`${base}css/site.css`), 'link href 重写');
  assert.ok(idx.includes(`${base}js/app.js`), 'script src 重写');
  assert.ok(idx.includes(`${base}img/logo.png`), 'img src 与 srcset 重写');
  assert.ok(idx.includes(`${base}img/logo@2x.png`), 'srcset 第二项重写');
  assert.ok(idx.includes(`${base}img/bg.png`), '内联 style/url() 重写');
  assert.ok(idx.includes(`${base}css/base.css`), '@import "..." 重写');
  assert.ok(idx.includes(`${base}about.html`), '<a href> 重写为服务端页面地址');

  const bt = rewriteFolderHtml(fs.readFileSync(path.join(FIX, 'base-test.html'), 'utf8'), { origin, previewKey: pk, entry: 'base-test.html' });
  assert.ok(!bt.includes('<base href="./sub/">'), '原 base 标签被移除');
  assert.ok(bt.includes(`<base href="${base}">`), '统一注入服务端 base');
  assert.ok(bt.includes(`${base}css/site.css`), '../css/site.css 在 base=./sub/ 下解析为站点根 css/site.css');
  assert.ok(bt.includes(`${base}img/logo.png`), '../img/logo.png 在 base=./sub/ 下解析为站点根 img/logo.png');
  const zhUrl = new URL(base + 'img/中文 logo.png').href;
  assert.ok(bt.includes(zhUrl), '中文/空格文件名按 URL 编码重写');
  assert.ok(zhUrl.includes('%E4%B8%AD%E6%96%87%20logo.png'));

  const abs = rewriteFolderHtml(fs.readFileSync(path.join(FIX, 'abs-root.html'), 'utf8'), { origin, previewKey: pk, entry: 'abs-root.html' });
  assert.ok(abs.includes(`${base}css/abs.css`), '根绝对 /css/abs.css 重写（不会指向 file:// 根）');
  assert.ok(abs.includes(`${base}img/logo.png`), '根绝对 /img/logo.png 重写');

  const sub = rewriteFolderHtml(fs.readFileSync(path.join(FIX, 'sub/page2.html'), 'utf8'), { origin, previewKey: pk, entry: 'sub/page2.html' });
  const subBase = `http://127.0.0.1:45678/src/${pk}/sub/`;
  assert.ok(sub.includes(`<base href="${subBase}">`), '入口在子目录时 base 为该子目录');
  assert.ok(sub.includes(`${base}css/site.css`), '../css/site.css 重写为站点根 css/site.css');
  assert.ok(sub.includes(`${base}img/logo.png`), '../img/logo.png 重写');
  assert.ok(sub.includes(`${base}img/bg.png`), 'style 属性里的 url() 重写');

  // CSP meta 移除（否则 file:// 转换页里 default-src 'self' 会拦掉服务端绝对 URL 资源）；外站/data/# 保持不变；script 文本内容不改
  const tricky = '<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="default-src \'self\'"><link rel="stylesheet" href="a.css"></head><body>'
    + '<img src="https://example.com/x.png"><img src="//cdn.example.com/y.png"><img src="data:image/png;base64,AAAA"><a href="#top">top</a>'
    + '<script>var t = \'<img src="inner.png">\';</script></body></html>';
  const out = rewriteFolderHtml(tricky, { origin, previewKey: pk, entry: 'index.html' });
  assert.ok(!/content-security-policy/i.test(out), '转换用 HTML 移除 CSP meta');
  assert.ok(out.includes('src="https://example.com/x.png"'), '外站绝对 URL 不变');
  assert.ok(out.includes('src="//cdn.example.com/y.png"'), '协议相对 URL 不变');
  assert.ok(out.includes('src="data:image/png;base64,AAAA"'), 'data: URI 不变');
  assert.ok(out.includes('href="#top"'), '锚点不变');
  assert.ok(out.includes('var t = \'<img src="inner.png">\';'), 'script 文本内容原样保留');
  assert.ok(out.includes(`${base}a.css`), '同页 stylesheet 仍被重写');
  // srcset 里 data: URI 自带逗号，不能被当成分隔符改坏；普通项仍重写
  const ds = rewriteFolderHtml('<html><body><img srcset="data:image/png;base64,AAAA 1x, img/a.png 2x"></body></html>', { origin, previewKey: pk, entry: 'index.html' });
  assert.ok(ds.includes(`srcset="data:image/png;base64,AAAA 1x, ${base}img/a.png 2x"`), ds);

  assert.deepEqual({ ...folderLimits({}) }, { ...FOLDER_LIMITS_DEFAULTS });
  assert.equal(folderLimits({ PROTO_FOLDER_MAX_FILES: '7' }).maxFiles, 7);
});

async function startServer({ port, dataDir, outDir }) {
  const child = spawn(process.execPath, [SERVER], {
    cwd: DIR,
    env: {
      ...process.env, PORT: String(port), PROTO_DATA: dataDir, PROTO_OUT: outDir, PROTO_API_TOKEN: TOKEN,
      PROTO_USAGE_DISABLED: '1', PROTO_USAGE_TEST: '1', PROTO_USAGE_ENDPOINT: 'http://127.0.0.1:1/usage',
      PROTO_OPEN_NOOP: '1', // 测试不真的弹系统浏览器
    },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let err = '';
  child.stderr.on('data', (b) => { err += String(b); });
  const base = `http://127.0.0.1:${port}`;
  let up = false;
  for (let i = 0; i < 200; i++) {
    if (child.exitCode !== null) break;
    try { if ((await fetch(base + '/api/health')).ok) { up = true; break; } } catch { /* retry */ }
    await sleep(150);
  }
  assert.ok(up, '隔离 server 未启动\n' + err.slice(-1500));
  return {
    base, child,
    kill: async () => { try { child.kill('SIGKILL'); } catch { /* ignore */ } for (let i = 0; i < 40 && child.exitCode === null; i++) await sleep(50); },
    err: () => err,
  };
}

test('隔离实例：文件夹整包上传 / 源预览 / 转换 / 重转 / 重启 / 单文件回归', { timeout: 300000 }, async (t) => {
  const iso = fs.mkdtempSync(path.join(os.tmpdir(), 'caiye-folder-upload-'));
  const dataDir = path.join(iso, 'data');
  const outDir = path.join(iso, 'out');
  const port = await freePort();
  let srv = await startServer({ port, dataDir, outDir });
  let base = srv.base;
  const H = { 'Content-Type': 'application/json', 'X-Caiye-Token': TOKEN };
  const api = async (method, p, body) => {
    const r = await fetch(base + p, { method, headers: H, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await r.text();
    let json = null; try { json = JSON.parse(text); } catch { /* 非 JSON */ }
    return { status: r.status, json, text, headers: r.headers };
  };
  // 源预览必须不需要 token/cookie（沙箱 iframe 是不透明源，子资源带不上 cookie）
  const raw = async (p, asBuf = false) => {
    const r = await fetch(base + p); // 不带 X-Caiye-Token、不带 Cookie
    const buf = Buffer.from(await r.arrayBuffer());
    return { status: r.status, headers: r.headers, buf, text: asBuf ? '' : buf.toString('utf8') };
  };
  const fixture = listFixture(FIX);
  const createSession = async (files, extra = {}) => api('POST', '/api/folders', { name: 'folder-site', files: files.map((f) => ({ path: f.path, size: f.size })), ...extra });
  const uploadAll = async (folderId, files) => {
    for (const f of files) {
      const r = await api('POST', '/api/folders/' + folderId + '/files', { path: f.path, base64: fs.readFileSync(f.abs).toString('base64') });
      assert.equal(r.status, 200, '上传 ' + f.path + ' 失败：' + r.text.slice(0, 200));
    }
  };
  const waitArtifact = async (taskId, aid, ms = 180000) => {
    const t0 = Date.now();
    for (;;) {
      const d = await api('GET', '/api/tasks/' + taskId);
      const a = (d.json.artifacts || []).find((x) => x.id === aid);
      if (a && ['done', 'failed', 'canceled', 'interrupted'].includes(a.status)) return a;
      if (Date.now() - t0 > ms) throw new Error('等待产物超时：' + aid);
      await sleep(400);
    }
  };
  try {
    /* ---- 1. 上传会话：入口选择、错误清单、上限（不启动转换） ---- */
    await t.test('入口选择与错误清单/上限', async () => {
      const mk = (arr) => arr.map((p) => ({ path: p, size: 8 }));
      // 入口优先级
      let r = await createSession([{ path: 'a.html', size: 8 }, { path: 'index.htm', size: 8 }, { path: 'sub/x.html', size: 8 }]);
      assert.equal(r.status, 200, r.text);
      assert.equal(r.json.entry, 'index.htm');
      assert.equal(r.json.files.length, 3);
      await api('DELETE', '/api/folders/' + r.json.folderId);

      r = await createSession([{ path: 'index.htm', size: 8 }, { path: 'index.html', size: 8 }]);
      assert.equal(r.json.entry, 'index.html');
      await api('DELETE', '/api/folders/' + r.json.folderId);

      r = await createSession([{ path: 'sub/b.html', size: 8 }, { path: 'z.html', size: 8 }, { path: 'a.html', size: 8 }]);
      assert.equal(r.json.entry, 'a.html', '无 index 时根目录第一个 html');
      await api('DELETE', '/api/folders/' + r.json.folderId);

      r = await createSession([{ path: 'index.html', size: 8 }, { path: 'sub/page.html', size: 8 }], { entry: 'sub/page.html' });
      assert.equal(r.status, 200, r.text);
      assert.equal(r.json.entry, 'sub/page.html', '显式入口生效');
      await api('DELETE', '/api/folders/' + r.json.folderId);

      // 跳过隐藏/不支持/空/过深，不计入 fileCount 与 totalBytes
      r = await createSession([
        { path: 'index.html', size: 8 }, { path: 'img/a.png', size: 3 },
        { path: '.git/config', size: 5 }, { path: '.env', size: 5 }, { path: 'Thumbs.db', size: 5 }, { path: '__MACOSX/x.js', size: 5 },
        { path: 'notes.xyz', size: 5 }, { path: 'empty.css', size: 0 },
        { path: 'a/b/c/d/e/f/g/h/i/j/k/l/deep.js', size: 1 },
      ]);
      assert.equal(r.status, 200, r.text);
      assert.equal(r.json.fileCount, 2);
      assert.equal(r.json.totalBytes, 11);
      assert.equal(r.json.skipped.filter((s) => s.reason === 'hidden').length, 4);
      assert.ok(r.json.skipped.some((s) => s.reason === 'unsupported'));
      assert.ok(r.json.skipped.some((s) => s.reason === 'empty'));
      assert.ok(r.json.skipped.some((s) => s.reason === 'too-deep'));
      assert.deepEqual(r.json.limits, { maxFiles: 500, maxFileBytes: 8388608, maxTotalBytes: 41943040, maxDepth: 12, sessionTtlMs: 3600000 });
      await api('DELETE', '/api/folders/' + r.json.folderId);

      // 空 / 无 HTML
      r = await api('POST', '/api/folders', { name: 'empty', files: [] });
      assert.equal(r.status, 400); assert.equal(r.json.code, 'E_FOLDER_EMPTY');
      r = await createSession([{ path: 'css/a.css', size: 1 }]);
      assert.equal(r.status, 400); assert.equal(r.json.code, 'E_FOLDER_NO_HTML');
      r = await createSession([{ path: 'index.html', size: 8 }], { entry: 'nope.html' });
      assert.equal(r.status, 400); assert.equal(r.json.code, 'E_FOLDER_BAD_ENTRY');
      // 路径穿越 / 绝对路径 / 反斜杠 / NUL / 非法字符 → 400 E_FOLDER_BAD_PATH（不是静默跳过）
      for (const badPath of ['../evil.html', '/etc/passwd.html', 'a\\b.html', 'dir/\0.html', 'C:/x.html', 'a/../b.html', '//cdn/x.html']) {
        r = await createSession([{ path: 'index.html', size: 8 }, { path: badPath, size: 1 }]);
        assert.equal(r.status, 400, badPath + ' → ' + r.text);
        assert.equal(r.json.code, 'E_FOLDER_BAD_PATH', badPath + ' → ' + r.text);
      }
      // 同名覆盖（大小写不敏感）→ 拒绝
      r = await createSession([{ path: 'img/A.png', size: 1 }, { path: 'img/a.png', size: 1 }, { path: 'index.html', size: 1 }]);
      assert.equal(r.status, 400); assert.equal(r.json.code, 'E_FOLDER_DUPLICATE_PATH');
      // 单文件超 8MB
      r = await createSession([{ path: 'index.html', size: 8 * 1024 * 1024 + 1 }]);
      assert.equal(r.status, 413); assert.equal(r.json.code, 'E_FOLDER_FILE_TOO_LARGE');
      // 总量超 40MB
      const six = [{ path: 'index.html', size: 8 * 1024 * 1024 }];
      for (let i = 0; i < 5; i++) six.push({ path: `f${i}.js`, size: 8 * 1024 * 1024 });
      r = await createSession(six);
      assert.equal(r.status, 413); assert.equal(r.json.code, 'E_FOLDER_TOO_LARGE');
      // 数量超 500
      const many = [{ path: 'index.html', size: 1 }];
      for (let i = 0; i < 500; i++) many.push({ path: `f${i}.js`, size: 1 });
      r = await createSession(many);
      assert.equal(r.status, 413); assert.equal(r.json.code, 'E_FOLDER_TOO_MANY_FILES');
      // 只有过深 html
      r = await createSession([{ path: 'a/b/c/d/e/f/g/h/i/j/k/l/m/index.html', size: 1 }]);
      assert.equal(r.status, 413); assert.equal(r.json.code, 'E_FOLDER_TOO_DEEP');
      assert.ok(mk(['a']).length === 1);
    });

    await t.test('会话上传安全：未登记/重复/大小不符/未完成/过期清理/base64 非法', async () => {
      const idxBuf = Buffer.from('<!doctype html><html><body><h1>s</h1></body></html>');
      const cssBuf = Buffer.from('body{color:red}');
      const r = await api('POST', '/api/folders', {
        name: 'sec', files: [{ path: 'index.html', size: idxBuf.length }, { path: 'css/a.css', size: cssBuf.length }],
      });
      assert.equal(r.status, 200, r.text);
      const fid = r.json.folderId;
      const sessDir = path.join(outDir, '.folder-uploads', fid);
      assert.ok(fs.existsSync(sessDir), '会话只在 PROTO_OUT 下');
      assert.ok(!fs.existsSync(path.join(DIR, '.folder-uploads')), '不得写进仓库');
      // 未登录 → 401（/api/folders 仍需鉴权）
      const unauth = await fetch(base + '/api/folders/' + fid);
      assert.equal(unauth.status, 401);
      // 未登记文件
      let u = await api('POST', '/api/folders/' + fid + '/files', { path: 'css/b.css', base64: Buffer.from('x').toString('base64') });
      assert.equal(u.status, 400); assert.equal(u.json.code, 'E_FOLDER_NOT_REGISTERED');
      // 路径穿越
      u = await api('POST', '/api/folders/' + fid + '/files', { path: '../escape.html', base64: idxBuf.toString('base64') });
      assert.equal(u.status, 400); assert.equal(u.json.code, 'E_FOLDER_BAD_PATH');
      // 非法 base64
      u = await api('POST', '/api/folders/' + fid + '/files', { path: 'index.html', base64: '@@@@' });
      assert.equal(u.status, 400); assert.equal(u.json.code, 'E_FOLDER_BAD_ARG');
      // 大小与登记不符
      u = await api('POST', '/api/folders/' + fid + '/files', { path: 'index.html', base64: Buffer.from('short').toString('base64') });
      assert.equal(u.status, 400); assert.equal(u.json.code, 'E_FOLDER_SIZE_MISMATCH');
      // 正常上传
      u = await api('POST', '/api/folders/' + fid + '/files', { path: 'index.html', base64: idxBuf.toString('base64') });
      assert.equal(u.status, 200, u.text);
      assert.equal(u.json.complete, false);
      // 重复上传同一个（防覆盖）
      u = await api('POST', '/api/folders/' + fid + '/files', { path: 'index.html', base64: idxBuf.toString('base64') });
      assert.equal(u.status, 409); assert.equal(u.json.code, 'E_FOLDER_DUPLICATE_FILE');
      // 还没传完就提交 → 400 E_FOLDER_INCOMPLETE
      let c = await api('POST', '/api/tasks/convert', { folderId: fid, method: 'standard', name: 'sec' });
      assert.equal(c.status, 400); assert.equal(c.json.code, 'E_FOLDER_INCOMPLETE');
      // 把剩下的传完，再 DELETE 会话（模拟用户取消）
      u = await api('POST', '/api/folders/' + fid + '/files', { path: 'css/a.css', base64: cssBuf.toString('base64') });
      assert.equal(u.status, 200); assert.equal(u.json.complete, true);
      const del = await api('DELETE', '/api/folders/' + fid);
      assert.equal(del.status, 200);
      assert.ok(!fs.existsSync(sessDir), 'DELETE 后会话目录被清掉');
      c = await api('POST', '/api/tasks/convert', { folderId: fid, method: 'standard', name: 'sec' });
      assert.equal(c.status, 404); assert.equal(c.json.code, 'E_FOLDER_NOT_FOUND');
      c = await api('GET', '/api/folders/' + fid);
      assert.equal(c.status, 404);
      // folderId 与 htmlBase64 二选一
      c = await api('POST', '/api/tasks/convert', { folderId: fid, htmlBase64: idxBuf.toString('base64'), method: 'standard' });
      assert.equal(c.status, 400); assert.equal(c.json.code, 'E_FOLDER_CONFLICT');
    });

    /* ---- 2. 完整流程：上传 fixture → 预览（无 token 资源）→ 转换 done → 产物 ---- */
    const ses = await createSession(fixture, { name: 'folder-site', entry: 'index.html' });
    assert.equal(ses.status, 200, ses.text);
    const folderId = ses.json.folderId;
    assert.equal(ses.json.entry, 'index.html');
    assert.equal(ses.json.fileCount, fixture.length);
    await uploadAll(folderId, fixture);
    const det = await api('GET', '/api/folders/' + folderId);
    assert.equal(det.json.complete, true);
    assert.deepEqual(det.json.missing, []);
    const conv = await api('POST', '/api/tasks/convert', { folderId, method: 'standard', rpVersionRequested: 11, name: 'folder-site' });
    assert.equal(conv.status, 200, conv.text);
    const tid = conv.json.taskId;
    const aid = conv.json.artifactIds[0];
    assert.ok(tid && aid);
    assert.ok(!fs.existsSync(path.join(outDir, '.folder-uploads', folderId)), '提交后会话目录已清理');
    const art = await waitArtifact(tid, aid);
    assert.equal(art.status, 'done', JSON.stringify(art.error || null));
    assert.ok(art.rpName && fs.existsSync(path.join(outDir, art.rpName)), '.rp 产物存在');
    assert.ok((art.pageCount || 0) >= 1, '至少有 1 页');
    assert.ok(art.pages && art.pages[0] && art.pages[0].shotUrl, '有页面预览索引');
    const detail = await api('GET', '/api/tasks/' + tid);
    const ver = detail.json.versions.find((v) => v.id === 'v1');
    const src = ver.source;
    assert.equal(src.folder, true);
    assert.equal(src.entry, 'index.html');
    assert.equal(src.siteDir, `${tid}/v1/site`);
    assert.equal(src.fileCount, fixture.length);
    assert.equal(src.totalBytes, fixture.reduce((s, f) => s + f.size, 0));
    const pk = src.previewKey;
    assert.ok(/^[a-f0-9]{32}$/.test(pk));
    // 落盘结构：版本目录保留原始资源树 + 重写后的入口 source；预览目录是原始树
    assert.ok(fs.existsSync(path.join(outDir, tid, 'v1', 'site', 'index.html')));
    assert.ok(fs.readFileSync(path.join(outDir, tid, 'v1', 'site', 'index.html'), 'utf8').includes('href="css/site.css"'), '版本 site 树里的入口保持原样');
    assert.ok(fs.existsSync(path.join(outDir, tid, 'v1', 'site', 'sub', 'page2.html')));
    assert.ok(fs.existsSync(path.join(outDir, pk, 'web', 'css', 'site.css')));
    assert.ok(fs.existsSync(path.join(outDir, pk, 'web', 'img', '中文 logo.png')) || fs.readdirSync(path.join(outDir, pk, 'web', 'img')).some((n) => n.normalize('NFC') === '中文 logo.png'));
    const savedHtml = fs.readFileSync(path.join(outDir, tid, 'v1', 'source.html'), 'utf8');
    assert.ok(savedHtml.includes(`<base href="http://127.0.0.1:${port}/src/${pk}/">`), 'source.html 注入当前服务地址 base');
    assert.ok(savedHtml.includes(`http://127.0.0.1:${port}/src/${pk}/css/site.css`));
    assert.ok(savedHtml.includes(`http://127.0.0.1:${port}/src/${pk}/js/app.js`));
    assert.ok(savedHtml.includes(`http://127.0.0.1:${port}/src/${pk}/img/logo@2x.png`), 'srcset 重写');
    assert.ok(savedHtml.includes(`http://127.0.0.1:${port}/src/${pk}/img/bg.png`), '内联 style 背景图重写');
    assert.ok(savedHtml.includes(`http://127.0.0.1:${port}/src/${pk}/css/base.css`), '@import 重写');
    assert.ok(!/content-security-policy/i.test(savedHtml));
    // 任务 JSON 只存清单与路径统计，不把文件内容塞进去
    const taskJson = fs.readFileSync(path.join(dataDir, 'tasks', tid, 'task.json'), 'utf8');
    assert.ok(!taskJson.includes('脚本已运行'));
    const taskObj = JSON.parse(taskJson);
    const v1Source = taskObj.versions.find((v) => v.id === 'v1').source;
    assert.equal(v1Source.folder, true);
    assert.equal(v1Source.siteDir, `${tid}/v1/site`);
    assert.equal(v1Source.entry, 'index.html');

    await t.test('源预览 /src：无 token 加载 HTML + css/js/图片/字体/中文空格 + 沙箱 CSP + 安全拒绝', async () => {
      const p = (rel) => '/src/' + pk + '/' + rel;
      // HTML：200、text/html、sandbox CSP 不含 allow-same-origin、注入探针
      let r = await raw(p('index.html'));
      assert.equal(r.status, 200);
      assert.match(r.headers.get('content-type'), /^text\/html/);
      assert.match(r.headers.get('content-security-policy'), /sandbox/);
      assert.ok(!/allow-same-origin/.test(r.headers.get('content-security-policy')), '预览 iframe 不得放开 allow-same-origin');
      assert.ok(r.text.includes('__caiyeFrame'), 'HTML 注入探针');
      assert.ok(r.text.includes('href="css/site.css"'), '预览目录提供原始相对引用（由 /src 路由解析）');
      // 子资源：200 且字节与 fixture 一致（MIME 正确）
      const cssBuf = fs.readFileSync(path.join(FIX, 'css', 'site.css'));
      r = await raw(p('css/site.css'), true);
      assert.equal(r.status, 200); assert.match(r.headers.get('content-type'), /^text\/css/);
      assert.ok(r.buf.equals(cssBuf), 'css 字节一致');
      assert.equal(r.headers.get('access-control-allow-origin'), '*', '供 file:// 转换页跨源加载字体等资源');
      r = await raw(p('js/app.js'), true);
      assert.equal(r.status, 200); assert.match(r.headers.get('content-type'), /^text\/javascript/);
      assert.ok(r.buf.equals(fs.readFileSync(path.join(FIX, 'js', 'app.js'))));
      r = await raw(p('img/logo.png'), true);
      assert.equal(r.status, 200); assert.equal(r.headers.get('content-type'), 'image/png');
      assert.ok(pngMagic(r.buf));
      r = await raw(p('img/icon.svg'), true);
      assert.equal(r.status, 200); assert.equal(r.headers.get('content-type'), 'image/svg+xml');
      r = await raw(p('data/info.json'));
      assert.equal(r.status, 200); assert.match(r.headers.get('content-type'), /^application\/json/);
      assert.ok(r.text.includes('"folder-site"'));
      // 编码与 NFC/NFD：中文+空格文件名
      const nfc = p('img/' + encodeURIComponent('中文 logo.png'.normalize('NFC')));
      const nfd = p('img/' + encodeURIComponent('中文 logo.png'.normalize('NFD')));
      assert.equal((await raw(nfc)).status, 200, 'NFC 编码请求可读');
      assert.equal((await raw(nfd)).status, 200, 'NFD 编码请求可读（macOS 落盘常是 NFD）');
      // 子目录页面与多级相对解析
      assert.equal((await raw(p('sub/page2.html'))).status, 200);
      assert.equal((await raw(p('about.html'))).status, 200);
      assert.equal((await raw(p('base-test.html'))).status, 200);
      assert.equal((await raw(p('abs-root.html'))).status, 200);
      // 二进制上下文：本实例其他 OUT 文件（task.json）不可通过 /src 读
      assert.equal((await raw('/src/' + tid + '/v1/site/index.html')).status, 404, '非 previewKey 目录不能读');
      assert.equal((await raw('/src/' + '0'.repeat(32) + '/index.html')).status, 404, '未知 previewKey 404');
      assert.equal((await raw(p('index.txt'))).status, 404, '白名单外扩展名 404');
      // 路径穿越 / 编码 / 绝对路径 / 反斜杠 / NUL / 隐藏文件：全部拒绝
      const attacks = [
        '../task.json', '%2e%2e/task.json', '..%2f..%2fserver.mjs', '%2e%2e%2ftask.json', '%2fetc%2fpasswd',
        'css/..%2f..%2f' + tid + '%2fv1%2fsite%2findex.html', 'css/%2e%2e/%2e%2e/server.mjs',
        'a%5c..%5c..%5cserver.mjs', '..\\task.json', 'index.html%00.png', '.hidden.html', '.git/config',
        'css/site.css%00.js', '%252e%252e%252ftask.json',
      ];
      for (const a of attacks) {
        const x = await raw('/src/' + pk + '/' + a);
        assert.ok(x.status !== 200, '路径攻击必须被拒绝：' + a + ' 返回了 200');
        assert.ok([400, 404].includes(x.status), a + ' → ' + x.status);
      }
      // 符号链接：指向目录外的文件或目录都必须拒绝
      const webRoot = path.join(outDir, pk, 'web');
      fs.symlinkSync(path.join(outDir, tid, 'v1', 'site', 'index.html'), path.join(webRoot, 'evil.png'));
      fs.symlinkSync(path.join(outDir, tid), path.join(webRoot, 'evil-dir'));
      assert.equal((await raw(p('evil.png'))).status, 404, '符号链接文件被拒');
      assert.equal((await raw(p('evil-dir/v1/site/index.html'))).status, 404, '符号链接目录被拒');
      // HEAD 也可用
      const h = await fetch(base + p('css/site.css'), { method: 'HEAD' });
      assert.equal(h.status, 200);
    });

    // 产物预览图（结果页）200 且是 PNG；任务列表包含目录任务
    {
      const pv = await fetch(base + '/api/tasks/' + tid + '/versions/v1/artifacts/' + aid + '/preview', { headers: H });
      assert.equal(pv.status, 200, '产物预览图可访问');
      assert.ok(pngMagic(Buffer.from(await pv.arrayBuffer())), '产物预览图是 PNG');
      const list = await api('GET', '/api/tasks');
      assert.ok(list.json.tasks.some((x) => x.id === tid), '任务列表包含文件夹来源任务');
      const one = list.json.tasks.find((x) => x.id === tid);
      assert.equal(one.title, 'folder-site');
      // 任务详情的版本 source 通过受保护 API 也返回当前服务地址的重写 HTML（带探针）
      const sresp = await api('GET', '/api/tasks/' + tid + '/versions/v1/source');
      assert.equal(sresp.status, 200);
      assert.ok(sresp.text.includes(`<base href="http://127.0.0.1:${port}/src/${pk}/">`));
      assert.ok(sresp.text.includes('__caiyeFrame'));
      assert.ok(!/allow-same-origin/.test(sresp.headers.get('content-security-policy') || 'sandbox'));
    }

    /* ---- 2.5 文件夹 + 按操作还原（scene）：建任务 → snapshot-groups → 生成初始画面产物 ---- */
    await t.test('文件夹 + 按操作还原：建任务、扫描分组、生成产物', async () => {
      const r = await createSession(fixture, { entry: 'index.html' });
      assert.equal(r.status, 200, r.text);
      const fid = r.json.folderId;
      await uploadAll(fid, fixture);
      const c = await api('POST', '/api/tasks', {
        folderId: fid, name: 'folder-scene', title: 'folder-scene', kind: 'web', subkind: 'scene',
        method: 'snapshot', rpVersionRequested: 11, deferArtifact: true,
      });
      assert.equal(c.status, 200, c.text);
      const stid = c.json.taskId;
      assert.ok(stid);
      const d = await api('GET', '/api/tasks/' + stid);
      assert.equal(d.json.versions[0].source.folder, true);
      assert.equal(d.json.versions[0].source.entry, 'index.html');
      // 场景扫描：目录来源的源由 readVersionSource 用当前服务地址重写（资源在 /src/<previewKey>/ 下），
      // 扫描器（Chromium）能加载样式与脚本；无页签的页面应能正常返回分组信息而不是报错。
      const g = await api('GET', '/api/tasks/' + stid + '/versions/v1/snapshot-groups');
      assert.equal(g.status, 200, g.text.slice(0, 300));
      assert.equal(g.json.ok, true);
      assert.equal(g.json.sourceName, 'index.html');
      // 选初始画面（fixture 没有页签，按 initialOnly 生成 1 页产物）
      const a = await api('POST', '/api/tasks/' + stid + '/versions/v1/artifacts', {
        method: 'snapshot', options: { selectedStateIds: [], initialOnly: true, layout: 'flat' },
      });
      assert.equal(a.status, 200, a.text.slice(0, 300));
      const aid = (a.json.artifactIds || [])[0];
      assert.ok(aid, '按操作还原应创建至少 1 个产物');
      const art = await waitArtifact(stid, aid, 180000);
      assert.equal(art.status, 'done', JSON.stringify(art.error || null));
      assert.ok(art.rpName && fs.existsSync(path.join(outDir, art.rpName)), '按操作还原产物存在');
    });

    /* ---- 3. 重转：复制资源树；切 Axure 9 再转；重启/换端口后再转 ---- */
    let v2 = null;
    await t.test('再转（新版本复制资源树）与 Axure 9 转换', async () => {
      const nv = await api('POST', '/api/tasks/' + tid + '/versions', { op: 'reconvert', fromVersionId: 'v1', makeCurrent: true, rpVersionRequested: 9 });
      assert.equal(nv.status, 200, nv.text);
      v2 = nv.json.version;
      assert.equal(v2.id, 'v2');
      assert.equal(v2.source.folder, true);
      assert.equal(v2.source.entry, 'index.html');
      assert.equal(v2.source.siteDir, `${tid}/v2/site`);
      assert.notEqual(v2.source.previewKey, pk, '新版本有新 previewKey');
      assert.ok(fs.existsSync(path.join(outDir, tid, 'v2', 'site', 'css', 'site.css')), '新版本复制了整棵资源树');
      assert.equal((await raw('/src/' + v2.source.previewKey + '/index.html')).status, 200);
      const a9 = await api('POST', '/api/tasks/' + tid + '/versions/v2/artifacts', { method: 'standard' });
      assert.equal(a9.status, 200, a9.text);
      const aid9 = a9.json.artifactIds[0];
      const art9 = await waitArtifact(tid, aid9);
      assert.equal(art9.status, 'done', JSON.stringify(art9.error || null));
      assert.ok(art9.rpName && fs.existsSync(path.join(outDir, art9.rpName)));
      assert.equal(Number(art9.rpVersionRequested), 9);
    });

    await t.test('重启/换端口后：预览、任务详情、源 HTML、再转、open-html 仍正常', async () => {
      const oldBase = base;
      await srv.kill();
      const port2 = await freePort();
      srv = await startServer({ port: port2, dataDir, outDir });
      base = srv.base;
      assert.notEqual(port2, port);
      const d = await api('GET', '/api/tasks/' + tid);
      assert.equal(d.status, 200);
      assert.ok((d.json.artifacts || []).some((a) => a.status === 'done'));
      assert.equal((await raw('/src/' + pk + '/index.html')).status, 200, '重启后预览 HTML 可读');
      assert.equal((await raw('/src/' + pk + '/css/site.css')).status, 200, '重启后预览资源可读');
      // 受保护 source 路由按当前服务地址现算（旧 base 的绝对 URL 不应残留）
      const sresp = await api('GET', '/api/tasks/' + tid + '/versions/v1/source');
      assert.equal(sresp.status, 200);
      assert.ok(sresp.text.includes(`http://127.0.0.1:${port2}/src/${pk}/css/site.css`), 'source 按新端口重写');
      assert.ok(!sresp.text.includes(`http://127.0.0.1:${port}/src/`), '不残留旧端口绝对 URL');
      // 重启后再转一次（新版本 v3，转换时用新端口取资源）
      const nv3 = await api('POST', '/api/tasks/' + tid + '/versions', { op: 'reconvert', fromVersionId: 'v1', makeCurrent: true, rpVersionRequested: 11 });
      assert.equal(nv3.status, 200, nv3.text);
      const v3 = nv3.json.version;
      assert.equal(v3.source.folder, true);
      assert.ok(fs.existsSync(path.join(outDir, tid, v3.id, 'site', 'js', 'app.js')));
      const a3 = await api('POST', '/api/tasks/' + tid + '/versions/' + v3.id + '/artifacts', { method: 'standard' });
      assert.equal(a3.status, 200, a3.text);
      const art3 = await waitArtifact(tid, a3.json.artifactIds[0]);
      assert.equal(art3.status, 'done', JSON.stringify(art3.error || null));
      assert.ok(art3.rpName && fs.existsSync(path.join(outDir, art3.rpName)));
      // 在浏览器打开原网页：生成指向当前端口 /src 的入口文件（测试用 PROTO_OPEN_NOOP 不弹浏览器）
      const oh = await api('POST', '/api/open-html', { taskId: tid, versionId: 'v1', file: 'index.html' });
      assert.equal(oh.status, 200, oh.text);
      assert.equal(oh.json.noop, true);
      assert.ok(oh.json.file);
      const ohPath = path.join(outDir, oh.json.file);
      assert.ok(fs.existsSync(ohPath));
      const ohHtml = fs.readFileSync(ohPath, 'utf8');
      assert.ok(ohHtml.includes(`http://127.0.0.1:${port2}/src/${pk}/css/site.css`), 'open-html 文件指向当前服务端口');
      assert.ok(oldBase !== base);
    });

    await t.test('单文件上传不回归：原流程、source 响应与 folder 字段', async () => {
      const html = '<!doctype html><html><head><title>single-regression</title></head><body><h1>单文件回归</h1><p>hello</p></body></html>';
      const c = await api('POST', '/api/tasks/convert', { htmlBase64: Buffer.from(html).toString('base64'), method: 'standard', rpVersionRequested: 11, name: 'single-regression' });
      assert.equal(c.status, 200, c.text);
      const stid = c.json.taskId;
      const sa = await waitArtifact(stid, c.json.artifactIds[0]);
      assert.equal(sa.status, 'done', JSON.stringify(sa.error || null));
      assert.ok(sa.rpName && fs.existsSync(path.join(outDir, sa.rpName)));
      const sd = await api('GET', '/api/tasks/' + stid);
      const ssrc = sd.json.versions[0].source;
      assert.equal(ssrc.folder, false);
      assert.equal(ssrc.entry, null);
      assert.equal(ssrc.siteDir, null);
      const sr = await api('GET', '/api/tasks/' + stid + '/versions/v1/source');
      assert.equal(sr.status, 200);
      assert.ok(sr.text.includes('<h1>单文件回归</h1>'));
      assert.ok(!sr.text.includes('<base href="http://'), '单文件不注入文件夹 base');
      assert.ok(!sr.text.includes('/src/'), '单文件不引用 /src 资源路由');
      // 旧的非 HTML / 空 / 超大错误路径保持既有口径（不因文件夹改动而变）
      let e = await api('POST', '/api/tasks/convert', { html: 'not a webpage at all', method: 'standard' });
      assert.equal(e.status, 400); assert.equal(e.json.code, 'E_INVALID_ARG');
      e = await api('POST', '/api/tasks/convert', { html: '', method: 'standard' });
      assert.equal(e.status, 400);
      e = await api('POST', '/api/folders', {});
      assert.equal(e.status, 400);
    });
  } catch (e) {
    // 失败时把隔离 server 的 stderr 尾部带出来，方便定位
    try { console.error('[folder-upload.test] server stderr tail:\n' + (srv.err ? srv.err().slice(-2500) : '')); } catch { /* ignore */ }
    throw e;
  } finally {
    try { await srv.kill(); } catch { /* ignore */ }
    try { fs.rmSync(iso, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});
