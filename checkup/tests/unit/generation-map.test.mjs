// checkup/tests/unit/generation-map.test.mjs — design-tokens → 生成侧 14 字段映射单测（T17，§6.3）
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { mapDesignTokensToGeneration, normalizeLikeServer, DEFAULTS, DARK_BASE, isHex6, clampInt, oneOf } from '../../tokens/generation-map.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../../..');
const KEYS = ['theme', 'primary', 'bg', 'surface', 'text', 'muted', 'line', 'sidebarBg', 'radius', 'fontSize', 'density', 'nav', 'sidebarWidth', 'cardCols'];

test('14 字段齐全、类型正确、空输入全默认', () => {
  for (const input of [{}, null, undefined]) {
    const out = mapDesignTokensToGeneration(input);
    assert.deepEqual(Object.keys(out).sort(), [...KEYS].sort());
    assert.equal(out.theme, 'light');
    for (const k of KEYS) {
      if (k === 'radius' || k === 'fontSize' || k === 'sidebarWidth' || k === 'cardCols') assert.equal(typeof out[k], 'number');
      else assert.equal(typeof out[k], 'string');
      assert.equal(out[k], DEFAULTS[k], `${k} 应为默认值`);
    }
  }
});

test('从 tokens 取值：primary / body / background[0..1] / text / border / sidebarBg / 布局', () => {
  const out = mapDesignTokensToGeneration({
    color: {
      palette: [{ role: 'primary', value: '#1677ff' }, { role: 'surface', value: '#eeeeee' }],
      background: ['#ffffff', '#fafafa'],
      text: ['#111111', '#666666'],
      border: ['#dddddd'],
    },
    typography: { scale: [{ role: 'h1', fontSize: 24, count: 1 }, { role: 'body', fontSize: 16, count: 10 }] },
    radius: { default: 8 },
    layout: { nav: 'top', sidebarBg: '#123456', sidebarWidth: 260, cardCols: 4, density: 'compact' },
  });
  assert.equal(out.theme, 'light');
  assert.equal(out.primary, '#1677FF');
  assert.equal(out.bg, '#FFFFFF');
  assert.equal(out.surface, '#FAFAFA');
  assert.equal(out.text, '#111111');
  assert.equal(out.muted, '#666666');
  assert.equal(out.line, '#DDDDDD');
  assert.equal(out.sidebarBg, '#123456');
  assert.equal(out.radius, 8);
  assert.equal(out.fontSize, 16);
  assert.equal(out.nav, 'top');
  assert.equal(out.sidebarWidth, 260);
  assert.equal(out.cardCols, 4);
  assert.equal(out.density, 'compact');
});

test('surface 回退到 palette 的 surface；body 缺省取频次最高字号；无 scale 用默认', () => {
  const a = mapDesignTokensToGeneration({
    color: { palette: [{ role: 'surface', value: '#EEEEEE' }] },
    typography: { scale: [{ fontSize: 13, count: 5 }, { fontSize: 15, count: 9 }] },
  });
  assert.equal(a.surface, '#EEEEEE');
  assert.equal(a.fontSize, 15);
  const b = mapDesignTokensToGeneration({ typography: {} });
  assert.equal(b.fontSize, 14);
});

test('越界 / 非法值 / 非 hex 逐字段回退默认', () => {
  const out = mapDesignTokensToGeneration({
    color: { palette: [{ role: 'primary', value: 'red' }], background: ['#abcd'], text: ['zzz'], border: ['#12'] },
    radius: { default: 99 },
    typography: { scale: [{ role: 'body', fontSize: 5, count: 3 }] },
    layout: { density: 'dense', nav: 'right', sidebarWidth: 9999, cardCols: 0, sidebarBg: 'invalid' },
  });
  assert.equal(out.primary, DEFAULTS.primary);
  assert.equal(out.bg, DEFAULTS.bg);
  assert.equal(out.text, DEFAULTS.text);
  assert.equal(out.line, DEFAULTS.line);
  assert.equal(out.radius, 12);
  assert.equal(out.fontSize, 14);
  assert.equal(out.density, 'normal');
  assert.equal(out.nav, 'left');
  assert.equal(out.sidebarWidth, 220);
  assert.equal(out.cardCols, 3);
  assert.equal(out.sidebarBg, DEFAULTS.sidebarBg);
  // 临界值合法
  const edge = mapDesignTokensToGeneration({
    radius: { default: 24 }, typography: { scale: [{ role: 'body', fontSize: 20 }] }, layout: { sidebarWidth: 400, cardCols: 6 },
  });
  assert.equal(edge.radius, 24);
  assert.equal(edge.fontSize, 20);
  assert.equal(edge.sidebarWidth, 400);
  assert.equal(edge.cardCols, 6);
});

test('深色判定：bg #0D1117 → dark（bg 保留自身值，其余缺失颜色取 DARK_BASE）', () => {
  const out = mapDesignTokensToGeneration({ color: { background: ['#0D1117'] } });
  assert.equal(out.theme, 'dark');
  assert.equal(out.bg, '#0D1117');
  assert.equal(out.surface, DARK_BASE.surface);
  assert.equal(out.text, DARK_BASE.text);
  assert.equal(out.muted, DARK_BASE.muted);
  assert.equal(out.line, DARK_BASE.line);
  assert.equal(out.sidebarBg, DARK_BASE.sidebarBg);
  assert.equal(out.primary, DEFAULTS.primary);
  assert.equal(out.radius, 12);
  assert.equal(out.fontSize, 14);
  // 浅色 bg 判定 light
  const light = mapDesignTokensToGeneration({ color: { background: ['#F7F8FA'] } });
  assert.equal(light.theme, 'light');
  assert.equal(light.surface, DEFAULTS.surface);
});

test('normalizeLikeServer：输出经同规则白名单不丢字段', () => {
  const out = mapDesignTokensToGeneration({
    color: { background: ['#FFFFFF'], palette: [{ role: 'primary', value: '#1677ff' }] },
    layout: { nav: 'no-nav' },
  });
  const norm = normalizeLikeServer(out);
  for (const k of KEYS) assert.ok(k in norm, `白名单归一后应保留 ${k}`);
  assert.equal(Object.keys(norm).length, 14);
  assert.equal(norm.nav, 'left');
  // nav 'none'/'no-nav' 归入 left（规范约定）
  assert.equal(mapDesignTokensToGeneration({ layout: { nav: 'none' } }).nav, 'left');
});

test('辅助函数与 DARK_BASE 源码守卫（与 server.mjs 保持一致）', () => {
  assert.equal(isHex6('#ABCDEF'), true);
  assert.equal(isHex6('#abc'), false);
  assert.equal(clampInt(12, 2, 24, 5), 12);
  assert.equal(clampInt(1, 2, 24, 5), 5);
  assert.equal(clampInt(NaN, 2, 24, 5), 5);
  assert.equal(oneOf('x', ['a', 'b'], 'a'), 'a');
  assert.equal(oneOf('b', ['a', 'b'], 'a'), 'b');

  const server = fs.readFileSync(path.join(ROOT, 'server.mjs'), 'utf8');
  // DARK_BASE 每个字段字面量出现在 server.mjs 源中
  const darkLine = server.match(/const DARK_BASE = \{([^}]*)\}/);
  assert.ok(darkLine, 'server.mjs 应存在 DARK_BASE');
  for (const [k, v] of Object.entries(DARK_BASE)) {
    const lit = typeof v === 'string' ? `'${v}'` : String(v);
    assert.ok(server.includes(`${k}: ${lit}`), `server.mjs 应包含 ${k}: ${lit}`);
    assert.ok(darkLine[1].includes(`${k}: ${lit}`), `DARK_BASE.${k} 应与 server.mjs 一致`);
  }
  // DEFAULTS 每个字段字面量出现在 server.mjs DEFAULT_TOKENS 中
  const defaultBlock = server.match(/const DEFAULT_TOKENS = \{([\s\S]*?)\};/);
  assert.ok(defaultBlock, 'server.mjs 应存在 DEFAULT_TOKENS');
  for (const [k, v] of Object.entries(DEFAULTS)) {
    const lit = typeof v === 'string' ? `'${v}'` : String(v);
    assert.ok(server.includes(`${k}: ${lit}`), `server.mjs 应包含 DEFAULT_TOKENS ${k}: ${lit}`);
    assert.ok(defaultBlock[1].includes(`${k}: ${lit}`), `DEFAULTS.${k} 应与 server.mjs 一致`);
  }
});
