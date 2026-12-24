#!/usr/bin/env node
// full-analyze.mjs — 驭电真实页「完整交互」分析阶段（M1）
// 读取 aim（驭电状态 HTML 快照目录，含旧定制 snap 打好的 data-zi-nav 接线），用 Chrome/CDP 打开每个状态 HTML，
// 提取 [data-zi-nav] 热区的绝对坐标、目标状态、原 data-act 与文本 → full-analyze-meta.json。
// 用法：node proto-studio/scripts/full-analyze.mjs --states /tmp/cyrh-custom/states --out <dir>/full-analyze-meta.json
import { pathToFileURL } from 'node:url';
import { readdirSync, writeFileSync, existsSync } from 'node:fs';
import { join, resolve  } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launchChrome } from '../vendor/zee-rp/studio/cdp.mjs';

const __dirname = fileURLToPath(new URL('.', import.meta.url));
const REPO = resolve(__dirname, '..');

// 27 个可交付状态（与旧定制 27 页预览一一对应）；fold / small_nav / curve_full 3 个结构态旧定制已剔除，未纳入 M1
export const STATE_KEYS = [
  'load', 'gen', 'tree_expand', 'tree_root_fold', 'node_city',
  'scope_range', 'method_delta', 'method_target', 'balance', 'help',
  'scenes', 'new_scene', 'history', 'user', 'curve_edit', 'list_expand', 'multi',
  'apply', 'gen_mix', 'gen_pen', 'step_topo', 'step_maint', 'options_load',
  'options_gen', 'reset_confirm', 'import_load', 'import_gen',
];
export const STATE_TITLES = {
  load: '负荷配置·初始', gen: '发电配置·初始', tree_expand: '负荷配置·展开楚雄市',
  tree_root_fold: '负荷配置·收起楚雄全网', node_city: '负荷配置·选中楚雄市',
  scope_range: '负荷配置·调整范围时间段', method_delta: '负荷配置·增量调整',
  method_target: '负荷配置·指定目标', balance: '源荷平衡预览弹窗', help: '操作说明弹窗',
  scenes: '场景管理弹窗', new_scene: '新建场景弹窗', history: '历史任务弹窗',
  user: '工作台弹窗', curve_edit: '负荷配置·编辑曲线', list_expand: '负荷配置·展开设备列表',
  multi: '负荷配置·多选模式', apply: '负荷配置·执行调整后', gen_mix: '发电配置·水风光火配比',
  gen_pen: '发电配置·新能源渗透率', step_topo: '拓扑参数弹窗', step_maint: '检修计划弹窗',
  options_load: '调整设置弹窗·负荷', options_gen: '调整设置弹窗·发电',
  reset_confirm: '恢复初始值确认弹窗', import_load: '导入负荷曲线弹窗',
  import_gen: '导入发电曲线弹窗',
};
// 弹窗类状态（用于 dialog 变量）
export const DIALOG_KEYS = [
  'balance', 'help', 'scenes', 'new_scene', 'history', 'user',
  'step_topo', 'step_maint', 'options_load', 'options_gen',
  'reset_confirm', 'import_load', 'import_gen',
];

const sleep = ms => new Promise(r => setTimeout(r, ms));

function parseArgs() {
  const a = process.argv.slice(2);
  const o = {};
  for (let i = 0; i < a.length; i++) {
    if (a[i].startsWith('--')) o[a[i].slice(2)] = a[i + 1] && !a[i + 1].startsWith('--') ? a[++i] : true;
  }
  return o;
}

async function main() {
  const args = parseArgs();
  const statesDir = resolve(args.states || '/tmp/cyrh-custom/states');
  const outFile = resolve(args.out || join(REPO, 'experiments/full-engine/m1/full-analyze-meta.json'));
  if (!existsSync(statesDir)) { console.error('states dir not found:', statesDir); process.exit(1); }
  const keys = args.only ? args.only.split(',') : STATE_KEYS.filter(k => existsSync(join(statesDir, `${k}.html`)));
  const b = await launchChrome({ headless: true, width: 1440, height: 900, dpr: 1 });
  const states = [];
  const t0 = Date.now();
  try {
    for (const key of keys) {
      const p = await b.openPage('about:blank');
      try {
        await p.navigate(pathToFileURL(join(statesDir, `${key}.html`)).href, 30000);
        await sleep(220);
        const raw = await p.evaluate(`(() => {
          const out = [];
          const seen = new Set();
          document.querySelectorAll('[data-zi-nav]').forEach(el => {
            const r = el.getBoundingClientRect();
            if (r.width < 6 || r.height < 6) return;
            const cs = getComputedStyle(el);
            if (cs.visibility === 'hidden' || cs.display === 'none' || cs.pointerEvents === 'none') return;
            const to = (el.getAttribute('data-zi-nav') || '').replace(/^to:/, '');
            if (!to) return;
            const x = Math.round(r.left + window.scrollX), y = Math.round(r.top + window.scrollY);
            const w = Math.round(r.width), h = Math.round(r.height);
            const k = to + '|' + x + '|' + y + '|' + w + '|' + h;
            if (seen.has(k)) return;
            seen.add(k);
            out.push({ to, act: el.getAttribute('data-act') || '', text: String(el.innerText || el.getAttribute('aria-label') || '').replace(/\\s+/g, ' ').trim().slice(0, 30), x, y, w, h });
          });
          let dialogRect = null;
          const dlg = document.querySelector('dialog[open]');
          if (dlg) { const r = dlg.getBoundingClientRect(); dialogRect = { x: Math.round(r.left + window.scrollX), y: Math.round(r.top + window.scrollY), w: Math.round(r.width), h: Math.round(r.height) }; }
          return JSON.stringify({ title: document.title, pageH: Math.max(document.body.scrollHeight, document.documentElement.scrollHeight, 900), hotspots: out, dialogRect });
        })()`);
        const info = JSON.parse(raw);
        states.push({ key, title: STATE_TITLES[key] || info.title, pageH: info.pageH, dialogRect: info.dialogRect || null, hotspots: info.hotspots });
        console.log(`ANALYZE ${key} hotspots=${info.hotspots.length} pageH=${info.pageH}`);
      } catch (e) {
        console.log(`FAIL ${key} ${String(e && e.stack || e).slice(0, 300)}`);
        states.push({ key, title: STATE_TITLES[key] || key, pageH: 1228, hotspots: [], error: String(e && e.message || e) });
      } finally { try { await p.close(); } catch {} }
    }
  } finally { try { await b.close(); } catch {} }
  const meta = {
    schema: 'full-analyze/meta-v1',
    generatedAt: new Date().toISOString(),
    source: statesDir,
    sourceHtml: '/Users/jianqingteng/工作/海颐/电力/04_地市二阶段/原型/驭电地级_源荷配置.html',
    viewport: { width: 1440, height: 900 },
    elapsedMs: Date.now() - t0,
    states,
  };
  writeFileSync(outFile, JSON.stringify(meta, null, 2), 'utf8');
  console.log(`meta -> ${outFile} states=${states.length} hotspots=${states.reduce((n, s) => n + s.hotspots.length, 0)} elapsedMs=${meta.elapsedMs}`);
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
