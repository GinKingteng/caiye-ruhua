#!/usr/bin/env node
// full-verify.mjs — 驭电 M1 完整交互原型：官方导出 HTML 浏览器实测（Chrome/CDP 真实鼠标点击）
// 用法：node proto-studio/scripts/full-verify.mjs --html <export-html>/驭电地级·源荷配置.html --meta <full-analyze-meta.json> --out <verify.json>
import { pathToFileURL } from 'node:url';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { resolve, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launchChrome } from '../vendor/zee-rp/studio/cdp.mjs';

const parseArgs = () => { const a = process.argv.slice(2); const o = {}; for (let i = 0; i < a.length; i++) if (a[i].startsWith('--')) o[a[i].slice(2)] = a[i + 1] && !a[i + 1].startsWith('--') ? a[++i] : true; return o; };
const sleep = ms => new Promise(r => setTimeout(r, ms));

// 断言脚本：每个场景 [fromState, toState, desc]；fromState 通过当前可见状态自动确认
export function planSteps() {
  return [
    ['load', 'gen', '主 tab：负荷配置 → 发电配置'],
    ['gen', 'load', '主 tab：发电配置 → 负荷配置'],
    ['load', 'node_city', '树：选中楚雄市'],
    ['node_city', 'tree_root_fold', '树：收起楚雄全网'],
    ['tree_root_fold', 'load', '树：回到初始'],
    ['load', 'scope_range', '参数 tab：调整范围 当前时刻 → 时间段'],
    ['scope_range', 'load', '参数 tab：调整范围 时间段 → 当前时刻'],
    ['load', 'method_delta', '参数 tab：调整方式 比例 → 增量'],
    ['method_delta', 'load', '参数 tab：调整方式 增量 → 比例'],
    ['load', 'method_target', '参数 tab：调整方式 比例 → 指定目标'],
    ['method_target', 'load', '参数 tab：调整方式 指定目标 → 比例'],
    ['load', 'balance', '弹窗：源荷平衡预览 打开'],
    ['balance', 'load', '弹窗：源荷平衡预览 返回配置'],
    ['load', 'apply', '执行调整：执行后状态'],
    ['apply', 'load', '执行调整：回到初始'],
    ['load', 'scenes', '弹窗：场景管理 打开'],
    ['scenes', 'new_scene', '弹窗：场景管理 → 新建场景'],
    ['new_scene', 'load', '弹窗：新建场景 关闭'],
    ['load', 'help', '弹窗：操作说明 打开'],
    ['help', 'load', '弹窗：操作说明 关闭'],
  ];
}

async function main() {
  const a = parseArgs();
  const html = resolve(a.html);
  const meta = JSON.parse(readFileSync(resolve(a.meta), 'utf8'));
  const outFile = resolve(a.out || 'full-verify.json');
  const b = await launchChrome({ headless: true, width: 1440, height: 900, dpr: 1 });
  const p = await b.openPage('about:blank');
  const results = [];
  try {
    await p.navigate(pathToFileURL(html).href, 30000);
    await sleep(1500);
    const getState = async () => JSON.parse(await p.evaluate(`JSON.stringify((()=>{
      const vis=[...document.querySelectorAll('.panel_state')].filter(e=>getComputedStyle(e).display!=='none'&&e.offsetHeight>0);
      const vars={};
      try{ window.__fv={}; if(typeof $axure.internal==='function'){ $axure.internal(function($ax){ for(const n of ['activetab','dialog','selectednode','loadscope','loadmethod','genmode','selectedtime','factor','count','savedscenes','currentscene','curvemode']) window.__fv[n]=$ax.globalVariableProvider.getVariableValue(n); }); } else window.__fv._no='internal';Object.assign(vars, window.__fv); }catch(e){ vars._err=String(e); }
      return { visible:vis.map(e=>e.getAttribute('data-label')), vars };
    })())`));
    const init = await getState();
    results.push({ step: 0, desc: '初始可见状态', expect: 'load', visible: init.visible, vars: init.vars, pass: (init.visible || []).includes('load') });
    const findHotspot = (src, to) => {
      const st = meta.states.find(s => s.key === src);
      if (!st) return null;
      // 与 emit 保持同序：跳过非法目标
      const valid = new Set(meta.states.map(s => s.key));
      let idx = 0;
      for (const h of st.hotspots) {
        if (!valid.has(h.to)) continue;
        if (h.to === to) return `hs_${src}_${idx}`;
        idx++;
      }
      return null;
    };
    let n = 0;
    for (const [src, to, desc] of planSteps()) {
      n++;
      const cur = await getState();
      const hsId = findHotspot(src, to);
      if (!hsId) { results.push({ step: n, desc, from: src, to, pass: false, error: 'no hotspot in meta' }); continue; }
      // 滚动到热区并取中心坐标（真实鼠标点击）
      const pos = JSON.parse(await p.evaluate(`JSON.stringify((()=>{
        const el=document.querySelector('[data-label="grp-${hsId}"]');
        if(!el) return {err:'no el'};
        el.scrollIntoView({block:'center',inline:'center'});
        const r=el.getBoundingClientRect();
        return {x:Math.round(r.left+r.width/2), y:Math.round(r.top+r.height/2), w:Math.round(r.width), h:Math.round(r.height), label:el.getAttribute('data-label')};
      })())`));
      if (pos.err) { results.push({ step: n, desc, from: src, to, hotspot: hsId, pass: false, error: pos.err }); continue; }
      await p.mouseClick(pos.x, pos.y);
      await sleep(350);
      const after = await getState();
      const pass = (after.visible || []).includes(to);
      results.push({ step: n, desc, from: src, to, hotspot: hsId, click: { x: pos.x, y: pos.y }, visible: after.visible, vars: after.vars, pass });
      if (!pass) {
        // 失败时尝试回滚到 load（直接点击树/页签不可靠，尝试派发 element.click() 看是否是坐标问题）
        results[n - 1].clickFallback = 'skip';
      }
    }
    const varsFinal = (await getState()).vars;
    const passed = results.filter(r => r.pass).length;
    const out = { ok: passed === results.length, total: results.length, passed, failed: results.length - passed, startedAt: new Date().toISOString(), results, varsFinal };
    writeFileSync(outFile, JSON.stringify(out, null, 2), 'utf8');
    for (const r of results) console.log(`${r.pass ? 'PASS' : 'FAIL'} step=${r.step} ${r.desc}${r.hotspot ? ' [' + r.hotspot + ']' : ''} visible=${JSON.stringify(r.visible)}${r.error ? ' err=' + r.error : ''}`);
    console.log(`TOTAL ${passed}/${results.length}  varsFinal=${JSON.stringify(varsFinal)}`);
    console.log('out ->', outFile);
  } finally { try { await p.close(); } catch {} try { await b.close(); } catch {} }
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
