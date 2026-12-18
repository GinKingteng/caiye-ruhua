// checkup/tests/unit/shell-bridge.test.mjs — 外壳控制口桥接（mock HTTP）单测
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {
  syncShellOutDir, printPdfViaShell, shellBridgeAvailable, shellControlConfig,
} from '../../report/shell-bridge.mjs';

const TOKEN = 'test-token-123';

function withEnv(control, token, fn) {
  const oldC = process.env.CAIYE_SHELL_CONTROL;
  const oldT = process.env.CAIYE_SHELL_TOKEN;
  if (control === undefined) delete process.env.CAIYE_SHELL_CONTROL; else process.env.CAIYE_SHELL_CONTROL = control;
  if (token === undefined) delete process.env.CAIYE_SHELL_TOKEN; else process.env.CAIYE_SHELL_TOKEN = token;
  return Promise.resolve().then(fn).finally(() => {
    if (oldC === undefined) delete process.env.CAIYE_SHELL_CONTROL; else process.env.CAIYE_SHELL_CONTROL = oldC;
    if (oldT === undefined) delete process.env.CAIYE_SHELL_TOKEN; else process.env.CAIYE_SHELL_TOKEN = oldT;
  });
}

function startServer(handler) {
  return new Promise((resolve, reject) => {
    const requests = [];
    const server = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', d => chunks.push(d));
      req.on('end', () => {
        let body = null;
        try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { body = null; }
        const rec = { method: req.method, url: req.url, headers: req.headers, body };
        requests.push(rec);
        handler(rec, res);
      });
    });
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      resolve({ server, port, requests, close: () => new Promise(r => server.close(r)) });
    });
  });
}

test('缺环境变量：配置不可用、sync/print 返回 false 不抛', async () => {
  await withEnv(undefined, undefined, async () => {
    assert.equal(shellBridgeAvailable(), false);
    assert.equal(shellControlConfig(), null);
    assert.equal(await syncShellOutDir('/tmp/caiye-out'), false);
    assert.equal(await printPdfViaShell('/tmp/a.html', '/tmp/a.pdf'), false);
  });
});

test('非回环 / 非 http / 非法 URL 一律不可用', async () => {
  assert.equal(shellControlConfig({ controlUrl: 'http://10.0.0.5:1234', token: 'x' }), null);
  assert.equal(shellControlConfig({ controlUrl: 'https://127.0.0.1:1234', token: 'x' }), null);
  assert.equal(shellControlConfig({ controlUrl: 'http://127.0.0.1', token: 'x' }), null);
  assert.equal(shellControlConfig({ controlUrl: 'not a url', token: 'x' }), null);
  const ok = shellControlConfig({ controlUrl: 'http://127.0.0.1:4321', token: 'x' });
  assert.equal(ok.host, '127.0.0.1');
  assert.equal(ok.port, 4321);
  assert.equal(ok.token, 'x');
  assert.equal(shellControlConfig({ controlUrl: 'localhost:4321', token: 'x' }).port, 4321);
  assert.equal(shellBridgeAvailable({ controlUrl: 'http://localhost:4321', token: '' }), true);
});

test('mock 外壳：syncShellOutDir 发送 POST /set-out 并携带 token', async () => {
  const srv = await startServer((rec, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, outDir: rec.body?.outDir }));
  });
  try {
    await withEnv(`http://127.0.0.1:${srv.port}`, TOKEN, async () => {
      assert.equal(shellBridgeAvailable(), true);
      const ok = await syncShellOutDir('/tmp/caiye-out');
      assert.equal(ok, true);
      assert.equal(srv.requests.length, 1);
      const r = srv.requests[0];
      assert.equal(r.method, 'POST');
      assert.equal(r.url, '/set-out');
      assert.equal(r.body.outDir, '/tmp/caiye-out');
      assert.equal(r.body.dir, '/tmp/caiye-out');
      assert.equal(r.headers['x-caiye-token'], TOKEN);
      assert.equal(r.headers['caiye-shell-token'], TOKEN);
      assert.equal(r.headers['x-caiye-shell-token'], TOKEN);
      assert.equal(r.headers.authorization, `Bearer ${TOKEN}`);
      assert.match(r.headers['content-type'], /application\/json/);
    });
  } finally {
    await srv.close();
  }
});

test('mock 外壳：printPdfViaShell 发送 POST /print-pdf 成功返回 true', async () => {
  const srv = await startServer((rec, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, bytes: 1234, outPath: rec.body?.outPath }));
  });
  try {
    await withEnv(`http://127.0.0.1:${srv.port}`, TOKEN, async () => {
      const ok = await printPdfViaShell('/tmp/report.html', '/tmp/report.pdf', { pdfOptions: { printBackground: true } });
      assert.equal(ok, true);
      const r = srv.requests[0];
      assert.equal(r.method, 'POST');
      assert.equal(r.url, '/print-pdf');
      assert.equal(r.body.htmlPath, '/tmp/report.html');
      assert.equal(r.body.outPath, '/tmp/report.pdf');
      assert.deepEqual(r.body.pdfOptions, { printBackground: true });
      assert.equal(r.headers['x-caiye-token'], TOKEN);
    });
  } finally {
    await srv.close();
  }
});

test('失败场景：ok:false / HTTP 500 / 非 JSON / 相对路径 / 连接拒绝 / 超时 → false，不抛', async () => {
  const srv = await startServer((rec, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  });
  try {
    await withEnv(`http://127.0.0.1:${srv.port}`, TOKEN, async () => {
      assert.equal(await syncShellOutDir('/tmp/out'), true);
      assert.equal(await printPdfViaShell('/tmp/a.html', '/tmp/a.pdf'), true);
      // 相对路径：本地拦截，不发请求
      const before = srv.requests.length;
      assert.equal(await syncShellOutDir('relative/out'), false);
      assert.equal(await syncShellOutDir(''), false);
      assert.equal(await syncShellOutDir(null), false);
      assert.equal(await printPdfViaShell('relative.html', '/tmp/a.pdf'), false);
      assert.equal(await printPdfViaShell('/tmp/a.html', 'relative.pdf'), false);
      assert.equal(srv.requests.length, before, '非法路径不应发出请求');
      // 连接拒绝：server 已关闭端口
      const srv2 = await startServer((rec, res) => res.end('{"ok":true}'));
      const deadPort = srv2.port;
      await srv2.close();
      await withEnv(`http://127.0.0.1:${deadPort}`, TOKEN, async () => {
        assert.equal(await syncShellOutDir('/tmp/out'), false);
        assert.equal(await printPdfViaShell('/tmp/a.html', '/tmp/a.pdf', { timeoutMs: 500 }), false);
      });
    });
  } finally {
    await srv.close();
  }
});

test('失败场景（自定义 mock）：ok:false / HTTP 500 / 非 JSON / 超时都返回 false', async () => {
  let mode = 'fail';
  const srv = await startServer((rec, res) => {
    if (mode === 'fail') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: false, code: 'E_OUT_NOT_ALLOWED', error: 'not allowed' }));
    } else if (mode === '500') {
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'boom' }));
    } else if (mode === 'html') {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end('<html>not json</html>');
    } else if (mode === 'slow') {
      setTimeout(() => { try { res.writeHead(200); res.end('{"ok":true}'); } catch {} }, 1500);
    }
  });
  try {
    await withEnv(`http://127.0.0.1:${srv.port}`, TOKEN, async () => {
      for (const m of ['fail', '500', 'html']) {
        mode = m;
        assert.equal(await syncShellOutDir('/tmp/out'), false, `sync ${m}`);
        assert.equal(await printPdfViaShell('/tmp/a.html', '/tmp/a.pdf'), false, `print ${m}`);
      }
      mode = 'slow';
      assert.equal(await printPdfViaShell('/tmp/a.html', '/tmp/a.pdf', { timeoutMs: 120 }), false, '超时返回 false');
    });
  } finally {
    await srv.close();
  }
});

test('override 控制口与 token 优先于环境变量（无环境变量也可用）', async () => {
  const srv = await startServer((rec, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  });
  try {
    await withEnv(undefined, undefined, async () => {
      const override = { controlUrl: `http://127.0.0.1:${srv.port}`, token: 'ov-token' };
      assert.equal(shellBridgeAvailable(override), true);
      assert.equal(await syncShellOutDir('/tmp/out', override), true);
      assert.equal(await printPdfViaShell('/tmp/a.html', '/tmp/a.pdf', { ...override, timeoutMs: 2000 }), true);
      assert.equal(srv.requests[0].headers['x-caiye-token'], 'ov-token');
      assert.equal(srv.requests[1].headers['x-caiye-token'], 'ov-token');
    });
  } finally {
    await srv.close();
  }
});
