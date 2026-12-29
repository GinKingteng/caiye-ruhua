// 拖入文件夹：合成 drop 事件 + 假 FileSystemEntry（分批 readEntries / 嵌套目录 / 隐藏与无关目录 / 超深路径）
// 只起隔离实例与 headless Chrome；绝不连 7788 或正式数据。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SERVER = path.join(DIR, 'server.mjs');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const freePort = () => new Promise((resolve, reject) => {
  const s = net.createServer(); s.once('error', reject);
  s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
});

// 在页面里构造假目录树并派发 drop（与真实拖入共用同一 handler：webkitGetAsEntry → entriesFromDropped → acceptFolder）
const DROP_JS = (spec) => `(() => {
  const mkFile = (name, content) => ({ isFile: true, isDirectory: false, name, file: (ok) => ok(new File([content], name, { type: 'text/plain' })) });
  const mkDir = (name, batches) => ({ isFile: false, isDirectory: true, name, createReader() { let i = 0; return { readEntries(ok) { const b = batches[i++] || []; setTimeout(() => ok(b), 0); } }; } });
  const build = (node) => node.dir ? mkDir(node.name, (node.batches || []).map((b) => b.map(build))) : mkFile(node.name, node.content || 'x');
  const tree = build(${JSON.stringify(spec)});
  const ev = new Event('drop', { bubbles: true, cancelable: true });
  Object.defineProperty(ev, 'dataTransfer', { value: { types: ['Files'], items: [{ kind: 'file', type: '', webkitGetAsEntry: () => tree }], files: [] } });
  window.dispatchEvent(ev);
  return { prevented: ev.defaultPrevented };
})()`;

async function withApp(fn) {
  const iso = fs.mkdtempSync(path.join(os.tmpdir(), 'caiye-folder-drop-'));
  const port = await freePort();
  if (port === 7788) throw new Error('freePort 返回正式端口 7788，拒绝运行');
  const BASE = 'http://127.0.0.1:' + port;
  const srv = spawn(process.execPath, [SERVER], {
    cwd: DIR,
    env: { ...process.env, PORT: String(port), PROTO_DATA: path.join(iso, 'data'), PROTO_OUT: path.join(iso, 'out'),
      PROTO_API_TOKEN: 'drop-' + Date.now(), PROTO_USAGE_DISABLED: '1', PROTO_USAGE_TEST: '1', PROTO_USAGE_ENDPOINT: 'http://127.0.0.1:1/usage', PROTO_OPEN_NOOP: '1' },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let err = ''; srv.stderr.on('data', (b) => { err += String(b); });
  let browser = null;
  try {
    let up = false;
    for (let i = 0; i < 200; i++) { try { if ((await fetch(BASE + '/api/health')).ok) { up = true; break; } } catch {} await sleep(150); }
    assert.ok(up, '隔离 server 未启动: ' + err.slice(-600));
    const { launchChrome } = await import(path.join(DIR, 'vendor/zee-rp/studio/cdp.mjs'));
    browser = await launchChrome({ headless: true, width: 1440, height: 1000, dpr: 1 });
    const page = await browser.openPage('about:blank');
    await page.navigate(BASE + '/?droptest=' + Date.now(), 20000);
    let ready = false;
    for (let i = 0; i < 120; i++) { if (await page.evaluate(`window.__m0Ready === true && !!document.getElementById('m0Dz')`)) { ready = true; break; } await sleep(200); }
    assert.ok(ready, '页面未就绪');
    const waitFor = async (fn, ms = 6000) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { try { const v = await fn(); if (v) return v; } catch {} await sleep(120); } return null; };
    await fn({ page, ev: (s) => page.evaluate(s), waitFor });
  } finally {
    try { if (browser) await browser.close(); } catch {}
    try { srv.kill('SIGTERM'); } catch {}
    await sleep(300);
    try { fs.rmSync(iso, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch {}
  }
}

const STATE = `(() => { const f = (window.__M0__ && window.__M0__.state && window.__M0__.state.file) || null;
  const chip = document.getElementById('m0FileChip'); const sel = document.getElementById('m0EntrySel'); const ent = document.getElementById('m0FolderEntry');
  return { file: f ? { folder: !!f.folder, name: f.name, fileCount: f.fileCount, htmls: f.htmls || [], entry: f.entry, size: f.size } : null,
    chipHidden: chip ? chip.hidden : null, chipText: chip ? chip.innerText : '', selHidden: sel ? (sel.offsetParent === null) : null,
    opts: sel ? [...sel.options].map(o => o.value) : [], entryHidden: ent ? ent.hidden : null, bodyHasEmpty: document.body.innerText.includes('文件夹是空的') }; })()`;

test('拖入文件夹：分批 readEntries 递归 + 跳过隐藏/无关目录 + 多入口可选 + 超深跳过 + 空目录提示', { timeout: 180000 }, async () => {
  await withApp(async ({ ev, waitFor }) => {
    // 场景 A：单根目录、root readEntries 分 3 批；子目录各 1 批；.secret.html / node_modules / notes.txt 应被跳过
    const a = { dir: true, name: 'site', batches: [
      [{ name: 'index.html', content: '<!doctype html><html><body><h1>Home</h1><link rel="stylesheet" href="css/style.css"></body></html>' },
       { name: 'about.html', content: '<!doctype html><html><body><h1>About</h1></body></html>' }],
      [{ dir: true, name: 'css', batches: [[{ name: 'style.css', content: 'h1{color:#123456}' }]] },
       { dir: true, name: 'js', batches: [[{ name: 'app.js', content: 'window.__x=1' }]] }],
      [{ name: '.secret.html', content: 'x' }, { dir: true, name: 'node_modules', batches: [[{ name: 'dep.js', content: 'x' }]] }, { name: 'notes.txt', content: 'x' }],
    ] };
    const r = await ev(DROP_JS(a));
    assert.equal(r.prevented, true, 'drop 应被接管（preventDefault）');
    const sA = await waitFor(async () => { const s = await ev(STATE); return s.file ? s : null; }, 8000);
    assert.ok(sA, '拖入后应生成文件夹选择状态');
    assert.equal(sA.file.folder, true);
    assert.equal(sA.file.name, 'site', '单根目录以文件夹名为根');
    assert.equal(sA.file.fileCount, 4, '只收 index/about/css/js 四个有效文件（隐藏/无关/不支持类型被跳过）: ' + JSON.stringify(sA.file));
    assert.deepEqual([...sA.file.htmls].sort(), ['about.html', 'index.html']);
    assert.equal(sA.file.entry, 'index.html', '默认入口 index.html');
    assert.equal(sA.chipHidden, false);
    assert.match(sA.chipText, /site/); assert.match(sA.chipText, /4 个文件/);
    assert.equal(sA.entryHidden, false, '多 HTML 时入口下拉可见');
    assert.deepEqual([...sA.opts].sort(), ['about.html', 'index.html']);
    assert.ok(sA.file.size > 0);

    // 场景 B：深层路径（13 层）里的 html 被跳过；根目录 index.html 保留
    await ev('location.reload()');
    let ready = false;
    for (let i = 0; i < 100; i++) { if (await ev(`window.__m0Ready === true && !!document.getElementById('m0Dz')`)) { ready = true; break; } await sleep(200); }
    assert.ok(ready, 'reload 后页面未就绪');
    let deep = { name: 'deep.html', content: '<html></html>' };
    for (let i = 0; i < 13; i++) deep = { dir: true, name: 'd' + i, batches: [[deep]] };
    const b = { dir: true, name: 'deep-site', batches: [[{ name: 'index.html', content: '<html><body>ok</body></html>' }, deep]] };
    await ev(DROP_JS(b));
    const sB = await waitFor(async () => { const s = await ev(STATE); return s.file ? s : null; }, 8000);
    assert.ok(sB, '深层目录拖入也应生成选择状态');
    assert.equal(sB.file.name, 'deep-site');
    assert.deepEqual(sB.file.htmls, ['index.html'], '超 12 层的 deep.html 应被跳过');
    assert.equal(sB.file.fileCount, 1);

    // 场景 C：空目录 → 明确提示，不产生选择状态
    await ev('location.reload()');
    ready = false;
    for (let i = 0; i < 100; i++) { if (await ev(`window.__m0Ready === true && !!document.getElementById('m0Dz')`)) { ready = true; break; } await sleep(200); }
    assert.ok(ready);
    await ev(DROP_JS({ dir: true, name: 'empty', batches: [] }));
    const sC = await waitFor(async () => { const s = await ev(STATE); return s.bodyHasEmpty ? s : null; }, 4000);
    assert.ok(sC, '空目录应提示“文件夹是空的”');
    assert.equal(sC.file, null, '空目录不应产生文件选择状态');
  });
});
