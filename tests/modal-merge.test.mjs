// R-02（2027-01-01）：同一页交互才出现的多个弹窗必须合并成「一个动态面板 + 多个状态」：
// 初始 hidden 并置于底层（box #root 第一个子）；打开时先 setPanelState 切到对应状态再 show（lightbox）+ bring-to-front（触发置顶）；
// 关闭时 hide + send-to-back（关闭置底）。不再为每个弹窗各建一个独立面板。
import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SERVER = path.join(DIR, 'server.mjs');
const TOKEN = 'modal-merge-token';
const FREE_PORT = () => new Promise((resolve) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('多弹窗合并为同一动态面板多状态：初始隐藏置底、打开切状态并置顶、关闭隐藏置底', { timeout: 180000 }, async () => {
  const iso = fs.mkdtempSync(path.join(os.tmpdir(), 'caiye-modal-merge-'));
  const port = await FREE_PORT();
  const env = { ...process.env, PORT: String(port), PROTO_DATA: path.join(iso, 'data'), PROTO_OUT: path.join(iso, 'out'), PROTO_API_TOKEN: TOKEN, PROTO_USAGE_DISABLED: '1', PROTO_DISABLE_TASKS: '1' };
  if (!env.CHROME_PATH) env.CHROME_PATH = process.env.CHROME_PATH || process.env.CHROME_BIN || '';
  const child = spawn(process.execPath, [SERVER], { cwd: DIR, env, stdio: ['ignore', 'ignore', 'pipe'] });
  let stderr = ''; child.stderr.on('data', (b) => { stderr += String(b); });
  const base = `http://127.0.0.1:${port}`;
  try {
    let up = false;
    for (let i = 0; i < 120; i++) { if (child.exitCode !== null) break; try { if ((await fetch(base + '/api/health')).ok) { up = true; break; } } catch {} await sleep(200); }
    assert.ok(up, '隔离 server 未启动：' + stderr.slice(-800));
    const html = fs.readFileSync(path.join(DIR, 'tests/fixtures/modal-merge.html')).toString('utf8');
    const r = await fetch(base + '/api/import-html', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Caiye-Token': TOKEN }, body: JSON.stringify({ html, name: 'modal-merge.html', rpVersion: 11 }) });
    const j = await r.json();
    assert.equal(j.ok, true, '转换应成功：' + JSON.stringify(j).slice(0, 300));
    const outDir = path.join(iso, 'out');
    const rp1s = fs.readdirSync(outDir).filter((f) => f.endsWith('.rp1')).map((f) => path.join(outDir, f));
    assert.ok(rp1s.length, '应有生成的 rp1');
    const text = fs.readFileSync(rp1s[0], 'utf8');
    // rp1 结构：动态面板只应有 1 个，且含两个状态（新建用户 / 确认删除）
    const panelHeads = text.split('\n').filter((l) => /^\s*dynamic-panel #\S+/.test(l));
    assert.equal(panelHeads.length, 1, '两个弹窗应合并成一个 dynamic-panel，实际：' + JSON.stringify(panelHeads).slice(0, 240));
    assert.match(panelHeads[0], /hidden=true/, '合并后的弹窗面板必须初始隐藏');
    const stateHeads = text.split('\n').filter((l) => /^\s*:state /.test(l));
    assert.ok(stateHeads.length >= 2, '合并后的面板应有 ≥2 个状态，实际：' + JSON.stringify(stateHeads).slice(0, 200));
    const all = text;
    // 宿主 id
    const hid = /dynamic-panel #(\S+)/.exec(panelHeads[0])[1];
    // 打开：切状态 + show（lightbox）+ 置顶（bring-to-front）
    const eventBlocks = all.split(/\n[ \t]*\+on\.click:\n/).slice(1).map((b) => {
      const lines = b.split('\n');
      const first = lines.find((l) => /\S/.test(l)) || '';
      const base = first.length - first.trimStart().length;
      const out = [];
      for (const l of lines) {
        if (/\S/.test(l) && out.length) { const ind = l.length - l.trimStart().length; if (ind < base) break; }
        out.push(l);
      }
      return out.join('\n');
    });
    const openBlocks = eventBlocks.filter((b) => /show target=/.test(b));
    assert.ok(openBlocks.length >= 2, '应有两个打开弹窗的点击事件，实际 ' + openBlocks.length);
    for (const b of openBlocks) {
      assert.match(b, new RegExp('show target=' + hid + '(\\s|\\n|$)'), 'show 目标应为合并后的宿主面板：' + b.slice(0, 160));
      assert.match(b, /showType=lightbox/, '弹窗应以 lightbox 显示：' + b.slice(0, 160));
      assert.match(b, new RegExp('setPanelState ' + hid + ' to s\\d'), '打开前应切换到对应状态：' + b.slice(0, 160));
      assert.match(b, new RegExp('bring-to-front target=' + hid), '显示后应 bring-to-front 置顶：' + b.slice(0, 160));
    }
    // 两个打开动作切到的状态不同
    const states = new Set(openBlocks.map((b) => (/setPanelState \S+ to (s\d+)/.exec(b) || [])[1]));
    assert.equal(states.size, 2, '两个弹窗应切到不同状态，实际：' + JSON.stringify([...states]));
    // 关闭：hide + send-to-back
    const closeBlocks = eventBlocks.filter((b) => /hide target=/.test(b));
    assert.ok(closeBlocks.length >= 2, '应有两个关闭弹窗的点击事件，实际 ' + closeBlocks.length);
    for (const b of closeBlocks) {
      assert.match(b, new RegExp('hide target=' + hid + '(\\s|\\n|$)'), 'hide 目标应为合并后的宿主面板：' + b.slice(0, 160));
      assert.match(b, new RegExp('send-to-back target=' + hid), '关闭后应 send-to-back 置底：' + b.slice(0, 160));
    }
    // 初始隐藏 + 置底：宿主是 box #root 第一个子
    const lines = text.split('\n');
    const rootIdx = lines.findIndex((l) => /^  box #root\b/.test(l));
    assert.ok(rootIdx >= 0, '应能找到 box #root');
    const firstChild = lines.slice(rootIdx + 1).find((l) => /^    [a-z]/.test(l));
    assert.match(firstChild || '', new RegExp('dynamic-panel #' + hid.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\b'), '合并后的弹窗面板应在 box #root 第一个子位置（置底），实际：' + String(firstChild).slice(0, 100));
  } finally {
    try { child.kill('SIGKILL'); } catch {}
    try { fs.rmSync(iso, { recursive: true, force: true }); } catch {}
  }
});
