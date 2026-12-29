// 设计检查「错误态/运行期提示」英文文案回归（C 线）：
// - errors.mjs 错误码表（error / hint / friendly 默认文本）经 i18n-server.localizeText 后不得残留固定中文；
// - checkup 用户可见错误/提示模块里抽出的固定字面量，必须被 en-US.json strings 或 patterns 覆盖（未覆盖=0；仅内部/不显示项显式豁免）；
// - 动态模板样本（含数字/文件名/标签/内部 message）翻译后固定部分无中文；中文数据按原样保留，由前端 locRuntimeMsg 宽松翻译；
// - 前端 checkup.js 的 locRuntimeMsg 对中文数据保留样本输出「英文模板 + 原样中文数据」，中文界面原样返回。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CODES } from '../checkup/errors.mjs';
import { localizeText, localizeApiBody } from '../i18n-server.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const DICT = JSON.parse(fs.readFileSync(path.join(ROOT, 'public', 'i18n', 'en-US.json'), 'utf8'));
const HAS = /[\u3400-\u9FFF\uF900-\uFAFF]/;
const strings = DICT.strings || {};
const patterns = (DICT.patterns || []).map(p => new RegExp('^(?:' + p.re + ')$'));

// 服务端可翻成英文的模板样本（数字/路径/英文内部信息为数据）
const SAMPLES = [
  // errors.mjs 动态 friendly
  '文件类型不合法：规范文件类型不支持（支持 .html / .htm / .rp / .zip / .docx / .pdf / .md / .txt / .json）',
  '文件类型不合法：不支持的文件类型：.xps（支持 .rp / .zip / .html / .htm）',
  '文件 2.0 MB，超过 1.0 MB 上限',
  '文件超过 1024 字节上限',
  '压缩包条目数超过 100 上限',
  '单个文件解压后超过 1024 字节上限',
  '这个文件解析失败：timeout 你可以导出 HTML 包再试',
  '这个文件解析失败：无法读取 HTML 文件：EACCES 你可以导出 HTML 包再试',
  '这个文件解析失败：结构无法识别 你可以导出 HTML 包再试',
  '页数 12 页超过上限，请拆分后再检查',
  '页数超过上限，请拆分后再检查',
  '规范解析失败：docx 缺少 word/document.xml，文件可能已损坏或不是 Word 文档',
  '缺少可重新导出所需产物，请重新检查（缺失：checkup.json、checkup.html）',
  '缺少可重新导出所需产物，请重新检查',
  '文件名不合法：文件名必须是字符串',
  '文件名为空：文件名不能为空',
  // run-job.mjs
  '原型页面没有可提取内容（HTML 可能是空骨架，或没有可见文字/元件）。请换一个页面后重试。',
  '规范来源页面没有可提取内容（HTML 可能是空骨架，或没有可见文字/元件）。请换一个页面后重试。',
  '页面没有可提取内容（HTML 可能是空骨架，或没有可见文字/元件）。请换一个页面后重试。',
  '页面没有可提取内容：规范来源页面没有可提取内容（HTML 可能是空骨架，或没有可见文字/元件）。请换一个页面后重试。',
  '页面没有可提取内容：原型页面没有可提取内容（HTML 可能是空骨架，或没有可见文字/元件）。请换一个页面后重试。',
  '页面没有可提取内容：页面没有可提取内容（HTML 可能是空骨架，或没有可见文字/元件）。请换一个页面后重试。',
  '没有权限创建体检目录（输出目录可能是只读的，或系统未授权本应用访问）。请换一个可写的输出目录，或在系统设置 → 隐私与安全性 → 文件与文件夹里给「裁页入画」授权后重试。',
  '磁盘空间不足，无法创建体检目录。请清理磁盘空间后重试。',
  '输出目录所在的磁盘是只读的，无法写入体检结果。请换一个可写的输出目录后重试。',
  '找不到输出目录，无法创建体检目录。请检查输出目录是否被移动或删除后重试。',
  '规范来源为 Axure .rp：按静态解析结果提取设计 Token 生成条款，未执行浏览器渲染，布局/交互/内容类条款可能存在偏差，复杂条款请人工复核',
  '规范来源为 Axure HTML 包：按静态解析结果提取设计 Token 生成条款，未执行浏览器渲染，布局/交互/内容类条款可能存在偏差，复杂条款请人工复核',
  '规范来源为 HTML 页面：按静态解析结果提取设计 Token 生成条款，未执行浏览器渲染，布局/交互/内容类条款可能存在偏差，复杂条款请人工复核',
  '写入体检结果失败（输出目录可能只读或磁盘空间不足）。请检查输出目录权限/磁盘空间后重试。',
  '无法创建体检目录',
  // uploads.mjs
  '不支持的文件类型：未知（支持 .rp / .zip / .html / .htm）',
  '不支持的文件类型：.xps（支持 .rp / .zip / .html / .htm）',
  '不支持的文件类型：.xlsx（支持 .rp / .zip / .html / .htm / .docx / .pdf / .md / .txt / .json）',
  '上传已过期，请重新上传',
  // outdir.mjs
  '这个位置不能写：EACCES: permission denied',
  '文件路径不合法：输出目录需要绝对路径',
  // input/validate.mjs
  '文件名不能是系统保留名：CON',
  '文件名过长（最多 120 个字符）',
  '不支持的文件类型：无扩展名（支持 .rp / .zip / .html / .htm）',
  'rp 文件超过上限 100.0 MB（当前 120.0 MB）',
  'zip 包超过上限 200.0 MB（当前 220.0 MB）',
  'HTML 文件超过上限 50.0 MB（当前 60.0 MB）',
  '声明大小 100 与实际 99 不一致，以实际为准',
  // input/html.mjs
  '图片资源不存在或无法读取：assets/a.png',
  '无法读取 HTML 文件：EACCES',
  '页面数 500 超过软上限 300，仅解析前 300 页',
  '压缩包内有 5 个 HTML 页面，按文件名排序依次解析',
  '页面文件缺失：pages/a.html',
  '页面「Home」的 HTML 中未找到 $axure.loadCurrentPage 标记',
  'zip 解包失败：EACCES',
  // input/rp.mjs
  'Axure 版本 12 不在已实测的 9/10/11 范围内，按 9 处理',
  'rp-read 检测到 3 处重复项（页面/元件名冲突）',
  '页面「Home」动态面板「Dialog」的 2 个状态内部元件未展开（rp-read 未输出状态内元件），相关规则仅按面板本身判断',
  '页面「Home」包含 3 个容器内元件（中继器/动态面板模板），坐标为容器内相对坐标',
  '页面「Home」的交互指向不存在的页面「About」',
  // input/axure-detect.mjs
  '站点地图中的页面「Home」找不到对应 HTML 文件（index.html）',
  '站点地图外的 HTML 文件 3 个未纳入页面（可能是母版/组件/嵌入页）',
  // input/render.mjs
  '页面「Home」截图失败：timeout',
  '浏览器截图不可用：timeout',
  // spec/read.mjs
  '规范文件不存在或无法访问：spec.md',
  '规范路径不是文件：spec.md',
  '规范文件 12.0MB，超过 10MB 上限',
  '未能从 PDF 提取到文本（共 3 页，可能是扫描件或图片型 PDF），请改用 Word / Markdown / HTML 规范',
  '读取规范文件失败：spec.md',
  'docx 解析失败：bad zip',
  'JSON 规范文件格式不对（第 3 行第 5 列附近），请检查括号、引号和逗号是否完整、成对',
  'JSON 规范文件格式不对，请检查括号、引号和逗号是否完整、成对',
  '未能从 PDF 提取到可用的规范条款（共 3 页，可能是扫描件或版式无法识别），请改用 Word / Markdown / TXT 规范',
  '（第 3 行第 5 列附近）',
  // spec/pdf.mjs
  'PDF 解析失败：bad pdf',
  'PDF 解析脚本输出无法识别：traceback',
  // spec/text-read.mjs
  '规范文本按 GBK 解码失败',
  // spec/clauses.mjs
  'docx 内嵌图片中的色值未解析（共 2 张图片）；规范中该条款依赖图片内色值，请人工核对或提供文本版（如 hex 值 / 表格）',
  '文档含 2 张内嵌图片，图片中的规范内容（色值/图示）未自动解析，需人工核对；规范中该条款依赖图片内色值，请人工核对或提供文本版（如 hex 值 / 表格）',
  // safety/zip-read.mjs
  '中央目录签名错误 @123',
  '条目 a.txt 缺少 zip64 扩展字段',
  '中央目录条目数不一致：声明 3，实际 2',
  '条目 a.txt 的 local header 越界',
  '条目 a.txt 的 local header 签名错误',
  '条目 a.txt 数据区越界',
  '解压失败：bad deflate',
  '解压尺寸 10 与声明 8 不一致',
  'CRC32 校验失败（期望 123，实际 456）',
  // ai
  '未知的 AI 任务：foo（白名单：semantic/spec）',
  '提示词不在白名单内：a/b',
  '候选构造失败：x',
  // report
  '源图不存在：a.png',
  '裁剪超时（30000ms）',
  '退出码 1',
  '控制口请求超时（5000ms）',
  'checkup.json 不是合法 JSON：Unexpected token',
  '截图未内嵌（超过 200 张上限）：a.png',
  '截图文件缺失（a.png）',
  'writeZip: 非法条目名 "a.txt"',
  'readZip: 不支持的压缩方式 99',
  'readZip: 大小不一致 a.txt',
  'readZip: CRC 不一致 a.txt',
  // ir.mjs
  "schema 必须为 'cyrh-checkup-ir/1'，实际 null",
  'inputKind 非法："x"',
  '页面 id 重复：p1',
  '节点 id 重复：n1',
  'type 非法："x"',
  'x 必须是有限数',
  '颜色格式非法："red"',
  'action type 非法："x"',
  'parentId 不存在的节点：n9',
  'children 引用了不存在的节点：n9',
  'flow.from 指向不存在的页面：p9',
  'flow.to 指向不存在的页面：p9',
  'IR 校验失败（1 项）：pages pages 不能为空',
  'IR 结构校验失败：IR 校验失败（1 项）：pages pages 不能为空',
];

// 中文数据保留样本：[输入, 必须保留的数据子串]
const DATA_SAMPLES = [
  ['缺少可重新导出所需产物，请重新检查（缺失：检查报告.docx）', '检查报告.docx'],
  ['规范文件不存在或无法访问：规范文档.docx', '规范文档.docx'],
  ['规范来源为压缩包：已解析其中的「设计规范.md」，压缩包内其他文件未参与解析', '设计规范.md'],
  ['源图不存在：截图 2026.png', '截图 2026.png'],
  ['这个位置不能写：EACCES: permission denied, mkdir 输出', '输出'],
  ['页面「首页」的 HTML 中未找到 $axure.loadCurrentPage 标记', '首页'],
  ['页面「首页」的交互指向不存在的页面「关于」', '首页'],
];

// ---- 字面量抽取（跳过注释与正则字面量；模板字符串整体抽出）----
function extractLiterals(src) {
  const out = []; let i = 0, line = 1; const n = src.length;
  while (i < n) {
    const c = src[i];
    if (c === '\n') { line++; i++; continue; }
    if (c === '/' && src[i + 1] === '/') { while (i < n && src[i] !== '\n') i++; continue; }
    if (c === '/' && src[i + 1] === '*') { i += 2; while (i < n && !(src[i] === '*' && src[i + 1] === '/')) { if (src[i] === '\n') line++; i++; } i += 2; continue; }
    if (c === "'" || c === '"' || c === '`') {
      const q = c, startLine = line; let j = i + 1, buf = '';
      while (j < n) {
        const d = src[j];
        if (d === '\\') { buf += src[j] + (src[j + 1] ?? ''); if (src[j + 1] === '\n') line++; j += 2; continue; }
        if (d === q) break;
        if (d === '\n') line++;
        buf += d; j++;
      }
      if (HAS.test(buf)) out.push({ line: startLine, text: buf });
      i = j + 1; continue;
    }
    if (c === '/' && i > 0) {
      let k = i - 1; while (k >= 0 && /\s/.test(src[k])) k--;
      const prev = k >= 0 ? src[k] : '';
      if ('(,=:[!&|?{};'.includes(prev) || (prev === 'n' && /\breturn$/.test(src.slice(Math.max(0, k - 5), k + 1)))) {
        let j = i + 1, inClass = false, ok = false;
        while (j < n && src[j] !== '\n') {
          if (src[j] === '\\') { j += 2; continue; }
          if (src[j] === '[') inClass = true; else if (src[j] === ']') inClass = false;
          if (src[j] === '/' && !inClass) { ok = true; break; }
          j++;
        }
        if (ok) { i = j + 1; continue; }
      }
    }
    i++;
  }
  return out;
}

// 用户可见错误/提示文案所在模块（报告正文/规则模板/设计令牌文档不在本轮范围：分别是中文文件本体与 locRuleText 规则文案）
const FILES = [
  'checkup/errors.mjs', 'checkup/run-job.mjs', 'checkup/uploads.mjs', 'checkup/http.mjs', 'checkup/outdir.mjs',
  'checkup/input/validate.mjs', 'checkup/input/html.mjs', 'checkup/input/rp.mjs', 'checkup/input/axure-detect.mjs',
  'checkup/input/render.mjs', 'checkup/input/limits.mjs', 'checkup/spec/read.mjs', 'checkup/spec/pdf.mjs',
  'checkup/spec/text-read.mjs', 'checkup/spec/docx-read.mjs', 'checkup/spec/clauses.mjs', 'checkup/safety/zip-read.mjs',
  'checkup/ai/client.mjs', 'checkup/ai/config.mjs', 'checkup/ai/spec-parse.mjs', 'checkup/run-checkup.mjs',
  'checkup/report/export.mjs', 'checkup/report/crop.mjs', 'checkup/report/shell-bridge.mjs', 'checkup/report/migrate.mjs',
  'checkup/report/images.mjs', 'checkup/report/zip-write.mjs', 'checkup/ir.mjs',
];
// 显式豁免：内部常量 / 拼接片段 / 不显示的文案（不是用户可见固定句）
const ALLOW_FIXED = [
  ['checkup/errors.mjs', " : ''}超过上限，请拆分后再检查"], // 嵌套模板被抽取器拆出的片段（完整两句已由样本覆盖）
  ['checkup/run-job.mjs', '\\n超时'], // 内部 runProcess stderr 标记，最终由原型解析错误统一改写
  ['checkup/run-job.mjs', '原型页面'], // 空内容模板的 label（由 pattern 整体翻译）
  ['checkup/run-job.mjs', '规范来源页面'], // 空内容模板的 label（由 pattern 整体翻译）
  ['checkup/run-job.mjs', '规范来源为 Axure '], // 与下一项拼接成的完整句已在 strings
  ['checkup/run-job.mjs', '：按静态解析结果提取设计 Token 生成条款，未执行浏览器渲染，布局/交互/内容类条款可能存在偏差，复杂条款请人工复核'], // 拼接片段（两条完整句已覆盖）
  ['checkup/run-job.mjs', '裁页入画体检规则'], // 报告里的规则来源元数据（文档本体中文保留）
  ['checkup/input/html.mjs', '按钮'], // 文字宽度估算的默认占位文本（仅估算，不展示）
  ['checkup/input/render.mjs', '<div style="width:100%;height:100%;background:#e8ecf2;display:flex;align-items:center;justify-content:center;color:#9aa3b2;font:12px sans-serif">图</div>'], // 截图占位页（内部渲染 HTML，不进入界面文案）
  ['checkup/input/rp.mjs', '不是对象'], // rp-read JSON 解析内部校验（被上层 catch 改写为统一错误）
  ['checkup/spec/clauses.mjs', '画布'], // 规范章节名映射（内部 section 值）
];
const ALLOW_MAP = new Map();
for (const [f, t] of ALLOW_FIXED) { if (!ALLOW_MAP.has(f)) ALLOW_MAP.set(f, new Set()); ALLOW_MAP.get(f).add(t); }

test('errors.mjs 错误码表 error/hint/friendly 默认文本全部有英文（无中文残留）', () => {
  let n = 0; const miss = [];
  for (const [code, c] of Object.entries(CODES)) {
    for (const [k, s] of [['error', c.error], ['hint', c.hint], ['friendly', c.friendly({})]]) {
      if (!s || !HAS.test(s)) continue;
      n++;
      const en = localizeText(s, 'en-US');
      if (HAS.test(en)) miss.push(code + '.' + k + ': ' + s);
    }
  }
  assert.equal(n > 80, true);
  assert.deepEqual(miss, [], '未覆盖的错误码文案：\n' + miss.join('\n'));
});

test('checkup 错误/提示模块固定字面量全部在 en-US.json 或 patterns 中有英文（未覆盖=0）', () => {
  const miss = []; let total = 0, allowed = 0;
  for (const f of FILES) {
    const src = fs.readFileSync(path.join(ROOT, f), 'utf8');
    const seen = new Set();
    for (const lit of extractLiterals(src)) {
      const t = lit.text;
      if (seen.has(t)) continue; seen.add(t);
      if (t.includes('${')) continue; // 模板：由下一组样本测试逐条覆盖
      if (t.length < 2) continue;
      if (ALLOW_MAP.has(f) && ALLOW_MAP.get(f).has(t)) { allowed++; continue; }
      total++;
      if (Object.prototype.hasOwnProperty.call(strings, t)) continue;
      if (patterns.some(re => re.test(t))) continue;
      miss.push(f + ':' + lit.line + ' ' + JSON.stringify(t));
    }
  }
  assert.equal(allowed, ALLOW_FIXED.length, '豁免表有未命中的条目，需要同步更新：' + allowed + ' vs ' + ALLOW_FIXED.size);
  assert.equal(miss.length, 0, '未覆盖的固定文案：\n' + miss.join('\n'));
  assert.equal(total > 300, true);
});

test('动态模板样本经服务端 localizeText 后固定文案无中文', () => {
  const miss = [];
  for (const s of SAMPLES) {
    if (!HAS.test(s)) continue;
    const en = localizeText(s, 'en-US');
    if (HAS.test(en)) miss.push(s + '  =>  ' + en);
  }
  assert.deepEqual(miss, [], '未译出的模板样本：\n' + miss.join('\n'));
});

test('localizeApiBody：errorBody 的 detail.message 也随英文界面本地化', () => {
  const body = {
    ok: false, code: 'E_NO_CONTENT',
    error: '页面没有可提取内容：规范来源页面没有可提取内容（HTML 可能是空骨架，或没有可见文字/元件）。请换一个页面后重试。',
    hint: '请确认 HTML 里有可见文字或元件，或换一个网页',
    detail: { message: '规范来源页面没有可提取内容（HTML 可能是空骨架，或没有可见文字/元件）。请换一个页面后重试。' },
  };
  const en = localizeApiBody(body, 'en-US');
  assert.equal(HAS.test(en.error), false, en.error);
  assert.equal(HAS.test(en.hint), false, en.hint);
  assert.equal(HAS.test(en.detail.message), false, en.detail.message);
  assert.ok(en.detail.message.includes('spec source page'));
  // 中文与非英文请求保持原样
  assert.equal(localizeApiBody(body, 'zh-CN'), body);
  assert.equal(localizeApiBody(body, 'auto'), body);
});

test('patterns 的英文译文不残留中文（不产生中英混排）', () => {
  const bad = (DICT.patterns || []).filter(p => HAS.test(String(p.en)));
  assert.deepEqual(bad.map(p => p.re), []);
});

// ---- 前端 locRuntimeMsg（宽松模式：固定部分英文 + 中文数据原样保留）----
const ckSrc = fs.readFileSync(path.join(ROOT, 'public', 'checkup.js'), 'utf8');
const a = ckSrc.indexOf('  // ---------- 运行期错误/提示英文化');
const b = ckSrc.indexOf('\n  function errText(e)', a);
assert.ok(a > 0 && b > a, 'checkup.js 中应存在运行期错误英文化区块');
function loadLocRuntimeMsg(withDict) {
  const ctx = { EN: () => withDict !== false, window: { __I18N__: withDict === false ? null : DICT }, console };
  vm.createContext(ctx);
  vm.runInContext(ckSrc.slice(a, b) + '\n;__loc = locRuntimeMsg;', ctx);
  return ctx.__loc;
}

test('前端 locRuntimeMsg：空内容 label（规范来源页面/原型页面）翻成英文', () => {
  const loc = loadLocRuntimeMsg();
  for (const [s, want] of [
    ['规范来源页面没有可提取内容（HTML 可能是空骨架，或没有可见文字/元件）。请换一个页面后重试。', 'spec source page'],
    ['原型页面没有可提取内容（HTML 可能是空骨架，或没有可见文字/元件）。请换一个页面后重试。', 'prototype page'],
    ['页面没有可提取内容：规范来源页面没有可提取内容（HTML 可能是空骨架，或没有可见文字/元件）。请换一个页面后重试。', 'spec source page'],
    ['页面没有可提取内容', 'No extractable content'],
    ['请确认 HTML 里有可见文字或元件，或换一个网页', 'visible text or widgets'],
  ]) {
    const en = loc(s);
    assert.ok(en.includes(want), s + ' => ' + en);
    assert.equal(HAS.test(en), false, '固定文案仍残留中文：' + en);
  }
});

test('前端 locRuntimeMsg：errors/run-job 动态提示转英文（含数字/文件大小）', () => {
  const loc = loadLocRuntimeMsg();
  for (const s of [
    '文件 2.0 MB，超过 1.0 MB 上限',
    '这个文件解析失败：timeout 你可以导出 HTML 包再试',
    '这个文件解析失败：无法读取 HTML 文件：EACCES 你可以导出 HTML 包再试',
    '页数 12 页超过上限，请拆分后再检查',
    '规范解析失败：docx 缺少 word/document.xml，文件可能已损坏或不是 Word 文档',
    '没有权限创建体检目录（输出目录可能是只读的，或系统未授权本应用访问）。请换一个可写的输出目录，或在系统设置 → 隐私与安全性 → 文件与文件夹里给「裁页入画」授权后重试。',
    '磁盘空间不足，无法写入体检结果。请清理磁盘空间后重试。',
    '不支持的文件类型：未知（支持 .rp / .zip / .html / .htm）',
    'IR 结构校验失败：IR 校验失败（1 项）：pages pages 不能为空',
    '这个位置不能写：EACCES: permission denied',
    '无法创建体检目录',
  ]) {
    const en = loc(s);
    assert.equal(HAS.test(en), false, s + ' => ' + en);
  }
});

test('前端 locRuntimeMsg：中文数据保留、固定文案仍翻成英文', () => {
  const loc = loadLocRuntimeMsg();
  for (const [s, data] of DATA_SAMPLES) {
    const en = loc(s);
    assert.ok(en.includes(data), '数据被改写：' + s + ' => ' + en);
    assert.equal(HAS.test(en.split(data).join('')), false, '数据之外仍有中文：' + s + ' => ' + en);
    assert.notEqual(en, s, '固定文案未翻译：' + s);
  }
});

test('中文界面不变：locRuntimeMsg 在非英文界面原样返回', () => {
  const loc = loadLocRuntimeMsg(false);
  for (const s of SAMPLES.concat(DATA_SAMPLES.map(x => x[0]))) {
    assert.equal(loc(s), s);
  }
  const ctx = { EN: () => false, window: { __I18N__: DICT }, console };
  vm.createContext(ctx);
  vm.runInContext(ckSrc.slice(a, b) + '\n;__loc = locRuntimeMsg;', ctx);
  const loc2 = ctx.__loc;
  assert.equal(loc2('规范来源页面没有可提取内容（HTML 可能是空骨架，或没有可见文字/元件）。请换一个页面后重试。'), '规范来源页面没有可提取内容（HTML 可能是空骨架，或没有可见文字/元件）。请换一个页面后重试。');
});

test('AI 语义检查规则（模型结论，待人工复核）固定模板英文化、模型数据保留', () => {
  const ck = fs.readFileSync(path.join(ROOT, 'public', 'checkup.js'), 'utf8');
  const a2 = ck.indexOf('  // ---------- 规则库固定文案英文化');
  const b2 = ck.indexOf('\n  function locRuleText(s)', a2);
  const end2 = ck.indexOf('\n  }\n', b2) + 6;
  assert.ok(a2 > 0 && b2 > a2 && end2 > b2, 'checkup.js 中应存在 locRuleText 规则表');
  const ctx = { EN: () => true, globalThis: {}, console };
  vm.createContext(ctx);
  vm.runInContext(ck.slice(a2, end2) + '\n;globalThis.__locRule = locRuleText;', ctx);
  const loc = ctx.globalThis.__locRule;
  const CASES = [
    ['语义（待复核）疑似错别字：「登陆」→改为「登录」', 'Semantic (pending review) possible typo: “登陆” → 改为「登录」'],
    ['语义（待复核）疑似错别字：「登陆」→（未给出建议）', 'Semantic (pending review) possible typo: “登陆” → (no suggestion provided)'],
    ['语义（待复核）术语不一致：「登录」与「登陆」', 'Semantic (pending review) inconsistent terminology: “登录” vs “登陆”'],
    ['语义（待复核）命名含义不明确：「按钮 1」', 'Semantic (pending review) ambiguous naming: “按钮 1”'],
    ['模型判断「登陆」疑似错别字，建议改为「登录」；理由：用词错误。模型结论，待人工复核。', 'The model thinks “登陆” may be a typo, suggesting “登录”; reason: 用词错误. Model conclusion, pending manual review.'],
    ['模型判断「登录」与「登陆」表达同一概念但用词不一致。模型结论，待人工复核。', 'The model thinks “登录” and “登陆” express the same concept with inconsistent wording. Model conclusion, pending manual review.'],
    ['模型判断元件命名「按钮 1」缺少业务含义。模型结论，待人工复核。', 'The model thinks the widget name “按钮 1” lacks business meaning. Model conclusion, pending manual review.'],
    ['改为「登录」（模型结论，待人工复核）', 'Change to “登录” (model conclusion, pending manual review)'],
    ['统一术语为「登录」（模型结论，待人工复核）', 'Unify the term as “登录” (model conclusion, pending manual review)'],
    ['将命名改为「提交」（模型结论，待人工复核）', 'Rename it to “提交” (model conclusion, pending manual review)'],
    ['人工确认用字（模型结论，待人工复核）', 'Confirm the wording manually (model conclusion, pending manual review)'],
    ['统一两处术语（模型结论，待人工复核）', 'Unify both terms (model conclusion, pending manual review)'],
    ['为元件补充有业务含义的名称（模型结论，待人工复核）', 'Give the widget a meaningful business name (model conclusion, pending manual review)'],
    ['语义建议：改为「登录」（模型结论，待人工复核）', 'Semantic suggestion: Change to “登录” (model conclusion, pending manual review)'],
  ];
  for (const [zh, en] of CASES) assert.equal(loc(zh), en);
});
