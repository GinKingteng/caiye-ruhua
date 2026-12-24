#!/usr/bin/env node
/**
 * 回归断言：隐藏预览项与动态面板状态场景的文字审计边界。
 *
 * 背景：折叠成「默认隐藏的动态面板」后，compiler 的 page-default 预览会把每个隐藏面板的首状态
 * 摊进页面 flat 预览（带 _whenHiddenPreview / _explicitHidden 标记）。audit.py 的页面文字检查
 * 必须排除这些项（它们已由独立的 panel-state 场景审计），否则会把永不共存的隐藏文字误报成
 * 主页面重叠/缺字/裁切，或漏检面板状态里的真实问题。
 *
 * 夹具 tests/fixtures/overlay-hidden-audit.html：一个隐藏弹窗，标题含 emoji「📈 隐藏层指标标题」
 * （emoji 不可渲染、零墨水高度 → 必然触发 no_missing_glyphs）。
 *
 * 断言：
 *   1) 导入成功，产物含动态面板；
 *   2) page-default 场景（page_1）存在带 _whenHiddenPreview 的隐藏预览文字（说明确实走了隐藏预览摊开）；
 *   3) page_1 的文字审计失败中没有该隐藏文字（不新增主页面失败）；
 *   4) 面板状态场景（sceneId 含 "__"）存在独立审计结果；emoji 现在作为独立图片渲染，
 *      不再作为缺字失败触发 no_missing_glyphs（旧断言已随渲染能力更新）。
 *
 * 用法：node tests/audit-hidden-preview.test.mjs
 * 自起隔离实例（随机端口 + 临时 PROTO_DATA / PROTO_OUT），不碰正式数据目录。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const FIXTURE = path.join(HERE, 'fixtures', 'overlay-hidden-audit.html');
const TOKEN = 'audit-hidden-preview-tok';

const checks = [];
function check(name, pass, detail) { checks.push({ name, pass: !!pass, detail: detail || '' }); console.log((pass ? ' OK  ' : 'FAIL  ') + name + (detail ? ' — ' + detail : '')); }

async function freePort() {
  return await new Promise((resolve) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
  });
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'caiye-audit-hidden-'));
const PORT = await freePort();
const BASE = `http://127.0.0.1:${PORT}`;
// 让隔离实例能找到 Python 3.10+：macOS 上常见 ~/.local/bin/python3；存在才前置。
const pyDir = path.join(os.homedir(), '.local', 'bin');
const env = {
  ...process.env,
  PATH: fs.existsSync(path.join(pyDir, 'python3')) ? `${pyDir}:${process.env.PATH || ''}` : (process.env.PATH || ''),
  PORT: String(PORT),
  PROTO_DATA: path.join(tmp, 'data'),
  PROTO_OUT: path.join(tmp, 'out'),
  PROTO_API_TOKEN: TOKEN,
  PROTO_USAGE_TEST: '1',
  PROTO_USAGE_DISABLED: '1',
};
let child = null;
try {
  child = spawn(process.execPath,
    [path.join(ROOT, 'server.mjs')],
    { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = '';
  child.stdout.on('data', (d) => { log += String(d); });
  child.stderr.on('data', (d) => { log += String(d); });
  let up = false;
  for (let i = 0; i < 150; i++) {
    try { const r = await fetch(BASE + '/api/health', { signal: AbortSignal.timeout(400) }); if (r.ok) { up = true; break; } } catch {}
    await new Promise((r) => setTimeout(r, 120));
  }
  if (!up) throw new Error('隔离实例没起来：' + log.slice(-800));

  const html = fs.readFileSync(FIXTURE, 'utf8');
  const r = await fetch(BASE + '/api/import-html', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-caiye-token': TOKEN },
    body: JSON.stringify({ html, name: 'overlay-hidden-audit.html', rpVersion: 9 }),
  });
  const imp = await r.json();
  check('导入成功', r.status === 200 && imp.ok === true, `status=${r.status} rpBytes=${imp.rpBytes || 0} warn=${imp.rpWarning || ''}`);
  if (!imp.ok) throw new Error('导入失败：' + JSON.stringify(imp).slice(0, 600));

  const audit = JSON.parse(fs.readFileSync(imp.auditPath, 'utf8'));
  const failures = audit.failures || [];
  const scenes = audit.scenes || [];
  const DEFAULT = 'page_1';
  const stateScenes = scenes.filter((s) => String(s.id || '').includes('__'));
  check('折叠为动态面板并生成面板状态场景', stateScenes.length >= 1,
    `scenes=${scenes.length} stateScenes=${stateScenes.length} (${stateScenes.map((s) => s.id).slice(0, 3).join(', ')})`);

  // 前提：弹窗确实被折成「默认隐藏的动态面板」，隐藏层文字在其状态内（用 rp 回读确认，而不是空的页面）。
  const readRaw = execFileSync(process.execPath,
    [path.join(ROOT, 'vendor', 'zee-rp', 'scripts', 'rp-read.mjs'), imp.rpPath, '--json', '--full'],
    { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  const rb = JSON.parse(readRaw);
  const panels = (rb.pages[0].widgets || []).filter((w) => w.type === 'DynamicPanel');
  const contained = rb.containedWidgets || [];
  const insidePanel = contained.filter((w) => JSON.stringify(w).includes('隐藏层指标标题'));
  const pageIx = rb.pages[0].interactions || [];
  const hiddenByLoad = pageIx.some((it) => it.event === 'OnLoad' && (it.cases || []).some((c) => (c.actions || []).some((a) => /隐藏\s.*隐藏层审计弹窗/.test(String(a.human || '')))));
  check('动态面板默认隐藏且隐藏层文字在面板状态内', panels.length >= 1 && insidePanel.length >= 1 && hiddenByLoad,
    `dynamicPanels=${rb.counts.dynamicPanels} contained=${contained.length} 命中文字=${insidePanel.length} OnLoad隐藏=${hiddenByLoad} panel=${panels.map((p) => p.name).join(',')}`);
  check('无悬空引用/E_REFERENCE', Number(rb.counts.danglingRefs || 0) === 0 && Number(rb.counts.problems || 0) === 0,
    `danglingRefs=${rb.counts.danglingRefs} problems=${rb.counts.problems}`);

  // page-default 场景的审计度量（flat 隐藏预览项不计入）：该场景 missing_glyph_count 必须为 0；
  // 面板状态场景的同一段 emoji 现已转成独立图片渲染，因此 missing_glyph_count 也应为 0（不是漏检）。
  const sceneOf = (id) => scenes.find((s) => s.id === id) || {};
  const defaultAudit = (sceneOf(DEFAULT).audit || {}).metrics || {};
  const stateAudits = stateScenes.map((s) => s.audit || {}).filter((a) => a.metrics);
  const stateGlyphTotal = stateAudits.reduce((n, a) => n + Number(a.metrics.missing_glyph_count || 0), 0);
  check('page-default 场景不把隐藏预览文字计入缺字检查', Number(defaultAudit.missing_glyph_count || 0) === 0,
    `page_1 missing_glyph_count=${defaultAudit.missing_glyph_count}`);
  check('面板状态场景缺字计数为 0（emoji 已转图）', stateGlyphTotal === 0, `stateScenes missing_glyph_count 合计=${stateGlyphTotal}`);

  const isHiddenText = (f) => JSON.stringify(f).includes('隐藏层指标标题') || JSON.stringify(f).includes('📈');
  const pageFail = failures.filter((f) => f.sceneId === DEFAULT && isHiddenText(f));
  const pageGateFail = failures.filter((f) => f.sceneId === DEFAULT && (f.gate === 'no_missing_glyphs' || f.gate === 'no_text_overlap' || f.gate === 'no_text_clip'));
  check('隐藏预览项不再计入主页 flat 文字审计', pageFail.length === 0,
    `page_1 命中隐藏文字/emoji 的失败 ${pageFail.length} 条；page_1 文字类失败 ${pageGateFail.length} 条 ${pageGateFail.map((f) => f.gate + ':' + String(f.detail).slice(0, 40)).join(' | ')}`);

  // 背景更新：行内 emoji「📈」现在在导入时转成独立图片资源（真图标渲染），不再作为文本缺字触发审计；
  // 面板状态仍必须有自己的审计结果，且隐藏层文字不再被误报 no_missing_glyphs。
  const stateAudited = stateScenes.length >= 1 && stateScenes.every((s) => s.audit && s.status);
  check('面板状态场景有独立审计结果', stateAudited,
    `stateScenes=${stateScenes.length} status=${stateScenes.map((s) => s.status).join(',')}`);
  const stateGlyph = failures.filter((f) => String(f.sceneId || '').includes('__') && f.gate === 'no_missing_glyphs' && isHiddenText(f));
  check('隐藏层 emoji 已转成图片，面板状态不误报缺字', stateGlyph.length === 0,
    `面板状态 no_missing_glyphs 命中 ${stateGlyph.length} 条：${stateGlyph.map((f) => String(f.text || '').slice(0, 24)).join(', ')}`);

  const failed = checks.filter((c) => !c.pass);
  console.log(`\n${checks.length - failed.length} 通过 / ${failed.length} 失败`);
  if (failed.length) process.exitCode = 1;
} catch (e) {
  console.error('FAIL', e && e.stack || e);
  process.exitCode = 1;
} finally {
  try { if (child && child.exitCode === null) child.kill('SIGKILL'); } catch {}
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
}
