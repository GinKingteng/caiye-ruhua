#!/usr/bin/env node
// full-emit.mjs — 驭电「完整交互」M1 建模/生成阶段
// 输入：full-analyze-meta.json（每状态 hotspot 列表）+ preview-map.json（状态截图映射与弹窗亮区 bbox）
// 输出：一个 RP1 文件（1 页 + 1 个动态面板 dp-screen + N 个整页状态快照 + 透明热区 + 12 个变量 + 真实 onClick 动作），
//       以及 assets/<key>.png（各状态整页截图）。
// 用法：node vendor/zee-rp/scripts/full-emit.mjs --meta <meta.json> --preview-map <pmap.json> --preview-dir <预览目录> --out-dir <dir>
import { readFileSync, writeFileSync, mkdirSync, copyFileSync, existsSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

export const DIALOG_KEYS = new Set(['balance', 'help', 'scenes', 'new_scene', 'history', 'user', 'step_topo', 'step_maint', 'options_load', 'options_gen', 'reset_confirm', 'import_load', 'import_gen']);
const GEN_KEYS = new Set(['gen', 'gen_mix', 'gen_pen']);

const parseArgs = () => { const a = process.argv.slice(2); const o = {}; for (let i = 0; i < a.length; i++) if (a[i].startsWith('--')) o[a[i].slice(2)] = a[i + 1] && !a[i + 1].startsWith('--') ? a[++i] : true; return o; };

// 每个目标状态要写入的变量（静态推导，真实交互）
export function actionsFor(src, to) {
  const acts = [`setPanelState dp-screen to ${to}`, `set $count = $count + 1`];
  const tab = DIALOG_KEYS.has(to) ? (src.startsWith('gen') ? 'gen' : 'load') : (to.startsWith('gen') ? 'gen' : 'load');
  acts.push(`set $activeTab = "${tab}"`);
  if (DIALOG_KEYS.has(to)) acts.push(`set $dialog = "${to}"`);
  else if (to === 'load' || to === 'gen') acts.push(`set $dialog = "none"`);
  if (to === 'node_city') acts.push(`set $selectedNode = "楚雄市"`);
  if (to === 'tree_root_fold') acts.push(`set $selectedNode = "楚雄全网"`);
  if (to === 'scope_range') acts.push(`set $loadScope = "时间段"`);
  if (to === 'load') acts.push(`set $loadScope = "当前时刻"`);
  if (to === 'method_delta') acts.push(`set $loadMethod = "增量"`, `set $factor = $factor + 1`);
  if (to === 'method_target') acts.push(`set $loadMethod = "指定目标"`, `set $factor = $factor + 2`);
  if (to === 'load') acts.push(`set $loadMethod = "比例"`);
  if (to === 'gen' || to === 'gen_mix') acts.push(`set $genMode = "配比"`);
  if (to === 'gen_pen') acts.push(`set $genMode = "渗透率"`);
  if (to === 'apply') acts.push(`set $selectedTime = "12:30"`);
  if (to === 'new_scene') acts.push(`set $currentScene = "未命名场景"`);
  if (to === 'scenes') acts.push(`set $savedScenes = "3"`);
  if (to === 'curve_edit') acts.push(`set $curveMode = "edit"`);
  if (to === 'load') acts.push(`set $curveMode = "view"`);
  return acts;
}

export function firstVisible(...xs) { return xs.find(Boolean); }

export function emit(meta, pmap, previewDir, outDir) {
  const assetsDir = join(outDir, 'assets');
  mkdirSync(assetsDir, { recursive: true });
  const PAGE_W = 1440, PAGE_H = 1228;
  const L = [];
  L.push('# 驭电地级·源荷配置 —— 完整交互原型（M1，自动生成）');
  L.push('# 1 业务页 + 动态面板 dp-screen（27 个真实状态快照）+ 透明热区 + 12 全局变量 + 原生 onClick 动作');
  L.push('rp/1 target=9 name="驭电地级·源荷配置 完整交互原型" domain=web theme=enterprise-light');
  L.push('var $activeTab text = "load"');
  L.push('var $dialog text = "none"');
  L.push('var $selectedNode text = "楚雄全网"');
  L.push('var $loadScope text = "当前时刻"');
  L.push('var $loadMethod text = "比例"');
  L.push('var $genMode text = "配比"');
  L.push('var $selectedTime text = "00:00"');
  L.push('var $factor number = 0');
  L.push('var $count number = 0');
  L.push('var $savedScenes text = "3"');
  L.push('var $currentScene text = "楚雄电网夏季典型日"');
  L.push('var $curveMode text = "view"');
  L.push(`page #p1 [${PAGE_W}x${PAGE_H}] name="驭电地级·源荷配置"`);
  L.push(`  box #root [${PAGE_W}x${PAGE_H}] x=0 y=0 fill=#FFFFFF`);
  L.push(`    dynamic-panel #dp-screen [${PAGE_W}x${PAGE_H}] x=0 y=0`);
  const metaStates = [];
  const validKeys = new Set(meta.states.map(s => s.key));
  let totalHotspots = 0, skipped = 0;
  for (const st of meta.states) {
    const key = st.key;
    const pm = pmap[key];
    if (!pm) throw new Error('no preview map for ' + key);
    const src = join(previewDir, pm.file);
    if (!existsSync(src)) throw new Error('preview png missing: ' + src);
    copyFileSync(src, join(assetsDir, `${key}.png`));
    L.push(`      :state ${key} layout=stack w=${PAGE_W} h=${PAGE_H} gap=0`);
    L.push(`        box #st_${key}_root [${PAGE_W}x${PAGE_H}] x=0 y=0 layout=stack fill=#FFFFFF`);
    L.push(`          image #bg_${key} [${PAGE_W}x${PAGE_H}] x=0 y=0 src=assets/${key}.png`);
    let idx = 0;
    const hsList = [];
    for (const h of st.hotspots) {
      if (!validKeys.has(h.to)) { skipped++; continue; }
      let { x, y, w, h: hh } = h;
      // 弹窗状态：弹窗内热区按 dialogRect → 预览图亮区 bbox 比例映射（预览图中弹窗位于视口内）
      if (pm.dialog && pm.bbox) {
        const d = pm.dialog, b = pm.bbox;
        const inDlg = x >= d.x - 4 && y >= d.y - 4 && x + w <= d.x + d.w + 8 && y + hh <= d.y + d.h + 8;
        if (inDlg) {
          const sx = (b[2] - b[0]) / d.w, sy = (b[3] - b[1]) / d.h;
          x = Math.round(b[0] + (x - d.x) * sx); y = Math.round(b[1] + (y - d.y) * sy);
          w = Math.max(12, Math.round(w * sx)); hh = Math.max(12, Math.round(hh * sy));
        }
      }
      // 越界裁剪
      if (x < 0 || y < 0 || x >= PAGE_W || y >= PAGE_H) continue;
      w = Math.min(w, PAGE_W - x); hh = Math.min(hh, PAGE_H - y);
      if (w < 6 || hh < 6) continue;
      const id = `hs_${key}_${idx++}`;
      hsList.push({ id, to: h.to, act: h.act, text: h.text, x, y, w, h: hh });
      L.push(`          box #${id} [${w}x${hh}] x=${x} y=${y} fill=#FFFFFF00`);
      L.push(`            +onClick:`);
      for (const a of actionsFor(key, h.to)) L.push(`              ${a}`);
      totalHotspots++;
    }
    metaStates.push({ key, title: st.title, layout: { type: 'snapshot+hotspots', image: `assets/${key}.png`, pageW: PAGE_W, pageH: PAGE_H }, hotspots: hsList });
  }
  writeFileSync(join(outDir, 'poc.rp1'), L.join('\n') + '\n', 'utf8');
  return { ok: true, states: metaStates.length, hotspots: totalHotspots, skippedTargets: skipped, actions: L.filter(l => /^\s+(setPanelState|set \$)/.test(l)).length, bytes: L.join('\n').length };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const a = parseArgs();
  const meta = JSON.parse(readFileSync(resolve(a.meta || 'full-analyze-meta.json'), 'utf8'));
  const pmap = JSON.parse(readFileSync(resolve(a['preview-map']), 'utf8'));
  const previewDir = a['preview-dir'] || '/Users/jianqingteng/Documents/deepseek-harness/default-workspace/裁页入画-定制转换-驭电地级_源荷配置/预览';
  const outDir = resolve(a['out-dir'] || 'full-engine-m1');
  const r = emit(meta, pmap, previewDir, outDir);
  console.log('EMIT', JSON.stringify(r));
}
