// RP/1's rectangular scene -> editable RP 9 objects. No clipboard, GUI or cache.
import { randomBytes, createHash } from 'node:crypto';
import { readRecords, encodeRecord, replaceRecord } from './rp-records.mjs';
import { parsePayload, encodePayload, field, walkNodes, clonePayloadNode } from './parse-payload.mjs';
import { detectFileVersion } from './version.mjs';
import { buildRp9ControlPointsForSubpaths } from '../studio/vector-paths.mjs';

export function writeNativeScene(file, scene, { pageRecord, append = false, stagePrefix, onSceneWritten } = {}) {
  // RP 9 与 RP 11 的记录层结构一致（都是 acef 头 + 同构 record 流），RP 10 这个版本不存在：
  // createBlankProject 对 10 直接报 `Unsupported Axure version 10. Supported: 9, 11`。
  const _ver = detectFileVersion(file);
  if (_ver !== 9 && _ver !== 11) throw new Error(`Native scene backend requires RP 9 or RP 11, got ${_ver}`);
  const records = readRecords(file);
  const record = records.find(r => r.className === 'Axure:Page' && (pageRecord === undefined || pageRecord === r.index));
  if (!record) throw new Error('Native scene page record not found');
  const graph = parsePayload(record), strings = [...record.strings];
  const document = parsePayload(records.find(r => r.className === 'Axure:DesignDocument'));
  writeNativeSceneGraph(graph, strings, scene, document, { append, stagePrefix, onSceneWritten, rpVersion: _ver });
  return replaceRecord(file, record, encodeRecord(record, strings, encodePayload(graph.roots)));
}

export function writeNativeSceneGraph(graph, strings, scene, docGraph, { append = false, stagePrefix, onSceneWritten, rpVersion = 9 } = {}) {
  const page = [...graph.objects.values()].find(o => o.className === 'Axure:Page');
  const diagram = graph.objects.get(field(page.body, 'diagram').value);
  if (!append && field(diagram.body, 'diagram-objects').items.length) throw new Error('Native scene requires a blank page');
  const guids = graph.roots.find(n => n.tag === 30).values;
  const nullId = guids.indexOf('0'.repeat(32)) + 1;
  const str = text => {
    let i = strings.indexOf(text);
    if (i < 0) { i = strings.length; strings.push(text); }
    return { tag: 8, value: i + 1, text };
  };
  const int = value => ({ tag: 5, value });
  const f64 = value => ({ tag: 6, value });
  const bool = value => ({ tag: 25, value });
  const ref = value => ({ tag: 3, value });
  const guid = value => ({ tag: 17, value });
  const list = items => ({ tag: 2, items });
  const map = obj => ({ tag: 1, entries: Object.entries(obj).map(([k, v]) => [str(k), v]) });
  const xy = (x, y) => map({ X: f64(x), Y: f64(y) });
  const newId = () => { guids.push(randomBytes(16).toString('hex')); return guids.length; };
  const created = [];
  const obj = (id, className, body) => {
    const n = { tag: 9, id, className, classIndex: str(className).value, body: map(body) };
    created.push(n); graph.objects.set(id, n); return n;
  };

  // 页面级样式（Axure:PageStyle）：页面填充色、页面对齐、页面尺寸。
  // 编码取自 Axure RP 11 自带 Training/*.rp 里真实 PageStyle 的 PropList：
  //   DOA 7   = fill（与元件同一套 paint 编码：{ 'fill-type': 'solid', 'fill-color': ARGB }）
  //   DOA 26  = 页面对齐；空 map = near/left（不写时官方导出 body{width:Npx; margin-left:auto; margin-right:auto} 居中）
  //   DOA 105 = 页面尺寸 { Width, Height }（Height 0 = 自动）
  // 官方导出 HTML 的 data.js 里分别落成 page.style.fill / pageAlignment('near'|'center') / size。
  // 只有 scene.pageStyle 明确给了字段才写：没有该字段的产物与旧行为完全一致。
  const pageStyle = scene && scene.pageStyle;
  if (pageStyle && (pageStyle.background || pageStyle.align === 'left' || Number(pageStyle.width) > 0)) {
    const pageStyleObj = graph.objects.get(field(page.body, 'page-style')?.value);
    const pl = pageStyleObj && field(pageStyleObj.body, 'PropList');
    if (pl && Array.isArray(pl.items)) {
      const putPageProp = (key, value) => {
        const item = map({ DOAName: int(0xc0000000 + key), Value: value });
        const idx = pl.items.findIndex(p => (field(p, 'DOAName')?.value & 0x3fffffff) === key);
        if (idx >= 0) pl.items[idx] = item; else pl.items.push(item);
      };
      if (pageStyle.background) {
        const h = String(pageStyle.background).replace('#', '');
        if (/^[0-9a-fA-F]{6}([0-9a-fA-F]{2})?$/.test(h)) {
          const rrggbb = parseInt(h.slice(0, 6), 16) >>> 0;
          const alpha = h.length === 8 ? parseInt(h.slice(6, 8), 16) : 0xff;
          putPageProp(7, map({ 'fill-type': str('solid'), 'fill-color': int(((alpha << 24) | rrggbb) >>> 0) }));
        }
      }
      if (pageStyle.align === 'left') putPageProp(26, map({}));
      if (Number(pageStyle.width) > 0) putPageProp(105, map({ Width: f64(Number(pageStyle.width)), Height: f64(Number(pageStyle.height) || 0) }));
    }
  }

  // Keep the complete unchecked defaults: sparse styles can render but break the editor.
  const doc = [...docGraph.objects.values()].find(o => o.className === 'Axure:DesignDocument');
  const sheet = docGraph.objects.get(field(doc.body, 'StyleSheet').value);
  const defaults = docGraph.objects.get(field(sheet.body, 'DefaultStyle').value);
  const docGuids = docGraph.roots.find(n => n.tag === 30).values;
  const defaultProps = clonePayloadNode(field(defaults.body, 'PropList'));
  walkNodes([defaultProps], n => {
    if (n.tag === 8) Object.assign(n, str(n.text));
    if (n.tag === 17) {
      const value = docGuids[n.value - 1];
      let index = guids.indexOf(value) + 1;
      if (!index) { guids.push(value); index = guids.length; }
      n.value = index;
    }
  });
  const defaultIndices = new Map();
  for (const [index, p] of defaultProps.items.entries()) {
    const doa = field(p, 'DOAName');
    const key = doa.value & 0x3fffffff;
    doa.value = key + 0x80000000;
    if (!defaultIndices.has(key)) defaultIndices.set(key, index);
  }
  const color = c => {
    const channel = n => Math.max(0, Math.min(255, Math.round(n * 255)));
    return ((channel(c.a ?? 1) << 24) | (channel(c.r) << 16) | (channel(c.g) << 8) | channel(c.b)) >>> 0;
  };
  const paint = c => map({ 'fill-type': str('solid'), 'fill-color': int(c ? color(c) : 0) });
  // 渐变填充：编码取自 Axure RP 11 自带元件库（Default.rplib / Sample UI patterns.rplib /
  // Training/Prototype Starter.rp）里真实存在的原生结构：
  //   fill-type = "linear-gradient"（带连字符！旧候选 "linearGradient"/"gradient" 官方不认，
  //   这也是之前 RP9 实测「候选编码会崩」的原因）
  //   fill-center-point / fill-axis1 = 归一化起止点，fill-offsets / fill-colors 一一对应
  //   （fill-angle 官方保存的样本恒为 0，方向由中心点与轴线决定）
  // 默认走原生；GRADIENT_ENCODING=solid 可强制退回纯色（调试/兜底用）。
  const rgbOf = hex => {
    if (hex && typeof hex === 'object') return hex;
    const h = String(hex || '#000000').replace('#', '');
    return { r: parseInt(h.slice(0, 2), 16) / 255, g: parseInt(h.slice(2, 4), 16) / 255, b: parseInt(h.slice(4, 6), 16) / 255, a: h.length >= 8 ? parseInt(h.slice(6, 8), 16) / 255 : 1 };
  };
  const paintGradient = (g, fill) => {
    const enc = process.env.GRADIENT_ENCODING || 'native';
    const colors = g.colors || [];
    const offsets = g.offsets && g.offsets.length === colors.length ? g.offsets : colors.map((_, i) => (colors.length > 1 ? i / (colors.length - 1) : 0));
    const cols = colors.map(hex => int(color(rgbOf(hex))));
    if (enc === 'solid') return map({ 'fill-type': str('solid'), 'fill-color': cols[0] ?? int(0) });
    const from = fill?.from ?? g.from ?? { x: 0, y: 0 };
    const to = fill?.to ?? g.to ?? { x: 1, y: 1 };
    if (g.type === 'radial' || fill?.gradientType === 1) {
      // 径向渐变（Axure RP 11 原生 radial-gradient）：编码取自自带 Training/Prototype Starter.rp 的
      // Style PropList —— fill-center-point + fill-axis1 + fill-axis2（两条半径轴的端点）+ offsets/colors。
      const a2 = fill?.axis2 ?? g.axis2 ?? { x: from.x, y: to.y };
      return map({
        'fill-type': str('radial-gradient'),
        'fill-center-point': map({ X: f64(from.x), Y: f64(from.y) }),
        'fill-axis1': map({ X: f64(to.x), Y: f64(to.y) }),
        'fill-axis2': map({ X: f64(a2.x), Y: f64(a2.y) }),
        'fill-offsets': list(offsets.map(v => f64(v))),
        'fill-colors': list(cols),
      });
    }
    return map({
      'fill-type': str('linear-gradient'),
      'fill-center-point': map({ X: f64(from.x), Y: f64(from.y) }),
      'fill-axis1': map({ X: f64(to.x), Y: f64(to.y) }),
      'fill-angle': f64(0),
      'fill-offsets': list(offsets.map(v => f64(v))),
      'fill-colors': list(cols),
    });
  };
  function style(id, item, kind) {
    const hasDefaults = kind !== 'Layer';
    const props = hasDefaults ? { ...defaultProps, items: defaultProps.items.slice() } : list([]);
    const newIndices = new Map();
    const put = (key, value, det = true) => {
      const p = map({ DOAName: int((det ? 0xc0000000 : 0x40000000) + key), Value: value });
      const index = (hasDefaults ? defaultIndices.get(key) : undefined) ?? newIndices.get(key);
      if (index === undefined) {
        newIndices.set(key, props.items.length);
        props.items.push(p);
      } else props.items[index] = p;
    };
    const r = item.rect;
    put(101, xy(r.location.x, r.location.y));
    if (item.rotation) put(50, f64(item.rotation)); // 原生旋转（度），Axure 保存/预览均消费
    if (kind !== 'Layer') {
      const firstFill = item.backgroundFills?.[0];
      const fillColor = firstFill?.type === 1 ? firstFill.color : null;
      const strokeColor = item.strokes?.[0]?.fill?.color;
      const hasVisibleFill = Boolean(fillColor && (fillColor.a ?? 1) > 0) || Boolean(item.gradient && firstFill?.type === 2);
      const hasVisibleStroke = Boolean(item.strokes?.length && (item.strokeThickness ?? 0) > 0 && strokeColor && (strokeColor.a ?? 1) > 0);
      put(105, map({ Width: f64(r.size.width), Height: f64(r.size.height) }));
      put(70, f64(item.opacity ?? 1));
      put(71, f64((hasVisibleFill || hasVisibleStroke) ? (item.corners?.[0] ?? 0) : 0));
      put(80, int(0)); // no phantom border sides
      put(7, item.gradient ? paintGradient(item.gradient, firstFill) : paint(fillColor));
      put(8, paint(strokeColor));
      // 原生阴影效果（Axure Style DOA 72 外阴影 / 73 内阴影）：
      // 值结构取自 Training/*.rp 的 Style PropList：{ On, OffsetX, OffsetY, BlurRadius, Color(ARGB), Spread }；
      // 官方导出 HTML 的 data.js 把它落成 outerShadow / innerShadow（on/offsetX/offsetY/blurRadius/spread/color）。
      // CSS box-shadow 可一次多投；Axure 原生每个类型只有一个槽位，编译侧（_native_fx_only）已保证
      // 只把「外/内各至多一条」的阴影交给原生，其余仍走栅格光效层。
      const fx = (item.effects ?? []).filter(e => e && e.enabled !== false && (e.type === 1 || e.shadowType !== undefined));
      for (const [shadowType, key] of [[0, 72], [1, 73]]) {
        const e = fx.find(x => (Number(x.shadowType) || 0) === shadowType);
        if (!e) continue;
        const c = e.color || {};
        const ch = v => Math.max(0, Math.min(255, Math.round(Number(v) || 0)));
        const argb = ((ch((c.a ?? 1) * 255) << 24) | (ch((c.r ?? 0) * 255) << 16) | (ch((c.g ?? 0) * 255) << 8) | ch((c.b ?? 0) * 255)) >>> 0;
        put(key, map({
          On: bool(true), OffsetX: f64(Number(e.offset?.x) || 0), OffsetY: f64(Number(e.offset?.y) || 0),
          BlurRadius: f64(Number(e.blur) || 0), Color: int(argb), Spread: f64(Number(e.spread) || 0),
        }));
      }
      put(15, f64(item.strokes?.length ? item.strokeThickness : 0));
      put(10, int(item.textAlignment ?? 0));
      // DOA 11..14 = 文本内边距 left/top/right/bottom（默认样式里是 2；Axure 打开后的编辑态也读这组键）。
      // item.textPadding 接受 [l,t,r,b] 或 {left,top,right,bottom}；缺省仍写 0（与旧行为一致）。
      const tp = item.textPadding;
      const padVal = (k, i) => {
        if (Array.isArray(tp)) return Number(tp[i]) || 0;
        if (tp && typeof tp === 'object') return Number(tp[k]) || 0;
        return 0;
      };
      put(11, f64(padVal('left', 0)));
      put(12, f64(padVal('top', 1)));
      put(13, f64(padVal('right', 2)));
      put(14, f64(padVal('bottom', 3)));
      if (item.strokes?.length) put(80, int(item.borderSides ?? 15));
      const paras = item.text?.paragraphs ?? [], p = paras[0], inlines = paras.flatMap(pr => pr.inlines ?? []), run = inlines[0];
      if (run) {
        const same = fn => inlines.every(rn => fn(rn) === fn(run));
        put(1, str(run.family), same(rn => rn.family));
        put(2, f64(run.size * 0.75), same(rn => rn.size));
        put(1001, int(run.weight), same(rn => rn.weight));
        put(1002, int(run.style ?? 0), same(rn => rn.style ?? 0));
        put(5, bool(run.underline ?? false), same(rn => Boolean(rn.underline)));
        put(95, bool(run.strikethrough ?? false), same(rn => Boolean(rn.strikethrough)));
        put(6, paint(run.textColor), same(rn => color(rn.textColor)));
        put(9, int(p.horizontalAlignment), paras.every(pr => pr.horizontalAlignment === p.horizontalAlignment));
      }
      if (kind === 'ImageBox') {
        const image = item.backgroundFills[0];
        const raw = scene.imageMap?.[image.image];
        if (typeof raw !== 'string') throw new Error(`Native image missing data: ${image.image}`);
        const bytes = Buffer.from(raw, 'base64');
        const ext = bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex')) ? '.png'
          : bytes[0] === 255 && bytes[1] === 216 ? '.jpg' : null;
        if (!ext) throw new Error('Native images require embedded PNG or JPEG');
        put(27, map({ Stream: { tag: 4, value: raw }, Extension: str(ext), Hash: str(createHash('md5').update(bytes).digest('base64')) }));
      }
    }
    if (hasDefaults) {
      // Copy defaults that survived the overrides. No mutable fields are
      // shared between widgets or between page and document packages.
      for (let i = 0; i < defaultProps.items.length; i++) {
        if (props.items[i] === defaultProps.items[i]) props.items[i] = clonePayloadNode(props.items[i]);
      }
    }
    const libId = guidIndex(DEFAULT_LIBRARY_GUID);
    const match = DEFAULT_STYLE_MATCH[kind];
    // MatchInfo 是 RP9 的修复（缺它时未写属性为 null，提交器序列化即崩）；
    // RP11 的 Axure 11 程序集在带 MatchInfo 时反而在 TextRectObject 处空引用，所以只给 9 写。
    return obj(id, 'Axure:Style', {
      LibraryId: guid(rpVersion === 9 ? libId : nullId), LibraryName: str(rpVersion === 9 ? 'Default' : ''),
      ...(rpVersion === 9 && match ? { MatchInfo: map({ LibraryId: guid(libId), LibraryName: str('Default'),
        Id: guid(guidIndex(match[0])), Name: str(match[1]) }) } : {}),
      LegacyName: str(''),
      'style-name': str(`MyStyle-Axure:DiagramObject:${kind}`), Id: guid(newId()),
      PropList: props, Capabilities: { tag: 29, value: kind === 'Layer' ? '0000000000080000' : kind === 'ImageBox' ? 'bffe07ff7f5bf132' : 'bfff77ff7ffbed32' },
      All: bool(kind !== 'Layer'),
    });
  }
  function richText(item, id) {
    const paragraphs = item.text.paragraphs.map(p => {
      // Coalesce identical adjacent runs instead of writing one run per character.
      const runs = [];
      for (const run of p.inlines) {
        const { text, ...attrs } = run;
        const key = JSON.stringify(attrs);
        if (runs.at(-1)?.key === key) runs.at(-1).text += text;
        else runs.push({ key, text, attrs });
      }
      const paragraph = { HorizontalAlignment: int(p.horizontalAlignment), LineSpacing: f64(p.lineSpacing ?? 0),
        ListInfo: map({ IndentLevel: int(0), ListType: int(0) }),
        Inlines: list(runs.map(({ text, attrs: r }) => map({
          Type: str('Axure:AttributedString:AxRun'), Text: str(text), Family: str(r.family), Size: f64(r.size * 0.75),
          Weight: int(r.weight), Style: int(r.style ?? 0), Stretch: int(r.stretch ?? 5),
          Underline: bool(r.underline ?? false), Color: int(color(r.textColor)), Baseline: int(0),
          CharacterSpacing: f64(r.characterSpacing ?? 0), Strikethrough: bool(r.strikethrough ?? false),
        }))) };
      // AxWordWrapping：0 Wrap / 1 NoWrap（white-space:nowrap|pre）；AxStringTrimming：3 EllipsisCharacter
      // （text-overflow:ellipsis）。不请求时不写，保持旧版缺省（Wrap / None）。
      if (p.wrapping !== undefined && p.wrapping !== null) paragraph.Wrapping = int(p.wrapping);
      if (p.trimming !== undefined && p.trimming !== null) paragraph.Trimming = int(p.trimming);
      return map(paragraph);
    });
    return map({ '*type': str('rich-text-block'),
      'attributed-string': map({ Version: map({ Major: int(9), Minor: int(0), Build: int(1), Revision: int(0) }), Paragraphs: list(paragraphs) }),
      'property-dictionary': map({ type: str('rich-text-object'), 'diagram-object-label': str(item.name),
        'text-object-id': guid(id), 'parent-diagram-id': guid(diagram.id) }),
    });
  }
  function emptyRichText(id, name) {
    // 没有文字的元件也要有 RichTextBlock：Axure 9/11 反序列化 VectorShape 时会构造 TextRectObject，
    // 缺这个块会抛 NullReferenceException 并导致打开/保存卡死（原生 9/11 文件的每个形状都有它）。
    return map({ '*type': str('rich-text-block'),
      'attributed-string': map({ Version: map({ Major: int(9), Minor: int(0), Build: int(1), Revision: int(0) }), Paragraphs: list([]) }),
      'property-dictionary': map({ type: str('rich-text-object'), 'diagram-object-label': str(name || ''),
        'text-object-id': guid(id), 'parent-diagram-id': guid(diagram.id) }),
    });
  }
  // Axure 内置 Default 库（跨 9/11 相同，取自原生样本）。样式靠 MatchInfo 从基样式继承，
  // 缺它时未写的属性在 9 的提交器里是 null，一序列化就抛 NullReferenceException（打开/保存崩溃）。
  const DEFAULT_LIBRARY_GUID = '89a1f4538b16484793d409a1b736ad03';
  const DEFAULT_STYLE_MATCH = {
    VectorShape: ['59fc7b4b1461794289e10bb0b557d0ce', 'Box 1'],
    ImageBox: ['e51ea975d0b9cf42a01b8d565fe289c0', 'Image'],
    TextBox: ['0878154493f20041b68f2394a66b2bba', 'Text Field'],
    TextArea: ['6917ee42131d5b438256d8d0a814778f', 'Text Area'],
    ComboBox: ['0224f785ae2ac54194175ddac9c289eb', 'Droplist'],
    ListBox: ['6748a7d51fdbce49b7c59e94129aa67a', 'List Box'],
    Checkbox: ['ddabcdbc45b5434e8d4613702b55674b', 'Checkbox'],
    RadioButton: ['6f51b54e1c31df4ba0cb11d7ea75084e', 'Radio Button'],
    Repeater: ['6a018fdff8070d46bdc7de7049e3e1f0', 'Repeater'],
    Table: ['d11e89a6e9913a4b983da3ba0dc95723', 'Table'],
    TableCell: ['1125ea335c489d47bf973af3302f2352', 'Table Cell'],
    MenuObject: ['55d00a7ab57f7345bf25bd3f825eade2', 'Menu'],
    TreeNodeObject: ['35c3a4936f3b6245af635b7116d6bf94', 'Tree Node'],
    DynamicPanel: ['8c7d0a32d6ae2b4385b9cfc41f8a4209', 'Dynamic Panel'],
  };
  const guidIndex = value => {
    let index = guids.indexOf(value) + 1;
    if (!index) { guids.push(value); index = guids.length; }
    return index;
  };
  const names = new Map();
  let emittedWidgets = 0;
  function stageName(name) {
    if (stagePrefix === undefined || !name) return name;
    if (stagePrefix && (name.startsWith('frame-page') || name.startsWith('bg-frame-'))) name = stagePrefix + '-' + name;
    const count = (names.get(name) ?? 0) + 1;
    names.set(name, count);
    return count > 1 ? name + '-inner-' + count : name;
  }
  function emit(item) {
    const fail = detail => { throw new Error(`Native scene ${item.name ?? item.id}: ${detail}`); };
    if (![0, 1, 2].includes(item.itemType)) fail(`unsupported itemType ${item.itemType}`);
    if (item.textRotation || item.textShadows?.length || item.isMask || item.flippedHorizontal || item.flippedVertical)
      fail('unsupported transform, effect or path'); // 2D rotation 已支持：DOA 50 (0xC0000000+50=3221225522，官方库 Menu Carat 180°/探针 15° 实证)；effects 见 style() 的 DOA 72/73
    const r = item.rect;
    if (!r || ![r.location?.x, r.location?.y, r.size?.width, r.size?.height].every(Number.isFinite)) fail('invalid rectangle');
    const group = item.itemType !== 1;
    const children = group ? [...(item.itemType === 2 && item.backgroundShape ? [item.backgroundShape] : []), ...(item.scene?.items ?? [])] : [];
    if (!group) {
      if (item.type !== 0 || (item.corners ?? []).some(n => n !== item.corners[0])) fail('only rectangular shapes with uniform radius are supported');
      const allowGradient = Boolean(item.gradient);
      if (item.backgroundFills?.length > 1 || item.strokes?.length > 1 || (item.backgroundFills ?? []).some(p => (!allowGradient && ![1, 3].includes(p.type)) || p.enabled === false)) fail('unsupported fill');
      if ((item.strokes ?? []).some(s => s.fill?.type !== 1)) fail('unsupported stroke or padding');
    }
    const kind = group ? 'Layer' : item.backgroundFills?.[0]?.type === 3 ? 'ImageBox' : 'VectorShape';
    const id = newId(), styleId = newId();
    emittedWidgets++;
    // 有矢量路径就写原生可编辑形状（Shape: 300 + ControlPoints），没有则退回空形状
    const pathSubpaths = (item.paths ?? []).map(pth => {
      const closed = pth.closed !== false;
      const pts = (pth.points ?? []).map(pt => {
        const o = { x: Number(pt.x) * r.size.width, y: Number(pt.y) * r.size.height };
        if (pt.in) o.in = { x: Number(pt.in.x) * r.size.width, y: Number(pt.in.y) * r.size.height };
        if (pt.out) o.out = { x: Number(pt.out.x) * r.size.width, y: Number(pt.out.y) * r.size.height };
        return o;
      });
      if (pth.data && typeof pth.data === 'string') pts.push({ x: 0, y: 0, __raw: pth.data });
      return pts.length >= 2 && !pts.some(pt => pt.__raw) ? { closed, hole: Boolean(pth.hole), points: pts } : null;
    }).filter(Boolean);
    let cpEncoded = null;
    if (kind === 'VectorShape' && pathSubpaths.length) {
      try {
        const cps = buildRp9ControlPointsForSubpaths(pathSubpaths, r.size.width, r.size.height);
        const xy = (x, y) => map({ X: f64(x), Y: f64(y) });
        cpEncoded = list(cps.map(sp => list(sp.map(cp => map({
          Path: xy(cp.Path.X, cp.Path.Y),
          LowerHandle: xy(cp.LowerHandle.X, cp.LowerHandle.Y),
          HigherHandle: xy(cp.HigherHandle.X, cp.HigherHandle.Y),
          HigherSegmentExists: bool(cp.HigherSegmentExists),
        })))));
      } catch (e) { cpEncoded = null; }
    }
    if (process.env.PROTO_DEBUG && (item.paths || cpEncoded)) {
      console.error('[native]', item.name, 'kind', kind, 'rawPaths', (item.paths ?? []).length, 'subpaths', pathSubpaths.length, 'cp', Boolean(cpEncoded));
    }
    const body = {
      ...(kind === 'VectorShape'
        ? { ControlPoints: cpEncoded ?? list([]), Shape: int(cpEncoded ? 300 : 0), 'reference-page-package-id': { tag: 19, values: [1, nullId] } }
        : {}),
      'name-block': map({ '*type': str('text-block'), text: str(stageName(item.name)),
        'property-dictionary': map({ type: str('label'), 'diagram-object-id': guid(id), 'parent-diagram-id': guid(diagram.id) }) }),
      tooltip: str(''), IsContained: bool(false), IsLocked: bool(item.isLocked ?? false), SelectedStyleGroup: str(''),
      MyStyle: ref(styleId), AdaptiveStyles: list([]), SubmitButton: ref(nullId),
      Disabled: bool(false), Selected: bool(false),
      // RP11 的对象比 RP9 多一个强制字段 Error；RP9 原生没有它（程序集里也不存在）。
      ...(rpVersion === 11 ? { Error: bool(false) } : {}),
      VisibleFromSettings: bool(item.visible !== false),
    };
    const widget = obj(id, `Axure:DiagramObject:${kind}`, body);
    style(styleId, item, kind);
    field(diagram.body, 'diagram-objects').items.push(ref(id));
    if (group) widget.body.entries.push([str('DiagramObjects'), list(children.map(child => ref(emit(child))))], [str('Propagate'), bool(false)]);
    else {
      // 原生 9/11 的 ImageBox 与无文字形状都不带 RichTextBlock（原生占比 1/1359、44.7% 带空块属旧样本）。
      if (item.text && kind !== 'ImageBox') widget.body.entries.push([str('RichTextBlock'), richText(item, id)]);
      widget.body.entries.push([str('AutoFitHeight'), bool(false)], [str('AutoFitWidth'), bool(false)]);
      if (kind === 'ImageBox') widget.body.entries.push([str('PreserveCornersRectangle'), map({ X: f64(0), Y: f64(0), Width: f64(0), Height: f64(0) })], [str('fit-to-image'), bool(false)]);
    }
    return id;
  }
  if (Object.keys(scene.masters ?? {}).length) throw new Error('Native scene does not support masters');
  for (const item of scene.scene?.items ?? []) emit(item);
  graph.roots.splice(graph.roots.length - 1, 0, ...created);
  onSceneWritten?.({ widgets: emittedWidgets });
}
