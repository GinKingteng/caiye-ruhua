/**
 * 裁页入画 · 原型体检 —— 最小 OOXML（WordprocessingML）构造器
 *
 * 只生成合法最小 .docx 所需部件：document/styles/core/app/content-types/rels。
 * 全部内容经 escXml 转义；图片以 inline drawing 嵌入（EMU 尺寸按 96dpi 换算）。
 */
import { writeZip } from './zip-write.mjs';

export const XML_DECL = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
export const NS_W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
export const NS_R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
export const REL_OFFICE_DOC = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument';
export const REL_STYLES = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles';
export const REL_IMAGE = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/image';
export const REL_CORE = 'http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties';
export const REL_APP = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/extended-properties';
export const CONTENT_DOC = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml';
export const CONTENT_STYLES = 'application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml';
export const CONTENT_CORE = 'application/vnd.openxmlformats-package.core-properties+xml';
export const CONTENT_APP = 'application/vnd.openxmlformats-officedocument.extended-properties+xml';

/** 去掉 XML 1.0 非法控制字符并转义 */
export function escXml(value) {
  return String(value ?? '')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function runXml(text, rPr = '') {
  const s = String(text ?? '');
  const lines = s.replace(/\r\n/g, '\n').split('\n');
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    if (i > 0) out.push('<w:br/>');
    if (lines[i] !== '') out.push(`<w:t xml:space="preserve">${escXml(lines[i])}</w:t>`);
  }
  return `<w:r>${rPr}${out.join('')}</w:r>`;
}

/**
 * 段落。text 为纯文本（\n 转 <w:br/>）；opts.raw 为已构造的 run XML 片段（原样放入）。
 * opts: { style, bold, size(半磅), color(hex), align, keepNext, runs:[{text,bold,color,size}] }
 */
export function paragraph(text, opts = {}) {
  const o = opts && typeof opts === 'object' ? opts : {};
  let pPr = '';
  if (o.style) pPr += `<w:pStyle w:val="${escXml(o.style)}"/>`;
  if (o.keepNext) pPr += '<w:keepNext/>';
  if (o.align) pPr += `<w:jc w:val="${escXml(o.align)}"/>`;
  if (o.spaceBefore !== undefined || o.spaceAfter !== undefined) {
    const before = Number.isFinite(Number(o.spaceBefore)) ? ` w:before="${Math.round(Number(o.spaceBefore))}"` : '';
    const after = Number.isFinite(Number(o.spaceAfter)) ? ` w:after="${Math.round(Number(o.spaceAfter))}"` : '';
    pPr += `<w:spacing${before}${after}/>`;
  }
  if (o.indent) pPr += `<w:ind w:left="${Math.round(Number(o.indent) || 0)}"/>`;
  const pPrXml = pPr ? `<w:pPr>${pPr}</w:pPr>` : '';

  if (typeof o.raw === 'string' && o.raw) {
    return `<w:p>${pPrXml}${o.raw}</w:p>`;
  }
  const runs = [];
  if (Array.isArray(o.runs) && o.runs.length) {
    for (const r of o.runs) {
      if (!r) continue;
      runs.push(runXml(r.text ?? '', runProps({ bold: r.bold, size: r.size, color: r.color, mono: r.mono })));
    }
  } else {
    runs.push(runXml(text ?? '', runProps({ bold: o.bold, size: o.size, color: o.color, mono: o.mono })));
  }
  return `<w:p>${pPrXml}${runs.join('')}</w:p>`;
}

function runProps(o = {}) {
  const parts = [];
  if (o.mono) parts.push('<w:rFonts w:ascii="Consolas" w:hAnsi="Consolas" w:cs="Consolas"/>');
  if (o.bold) parts.push('<w:b/>');
  if (Number.isFinite(Number(o.size)) && Number(o.size) > 0) parts.push(`<w:sz w:val="${Math.round(Number(o.size))}"/>`);
  if (o.color) parts.push(`<w:color w:val="${escXml(String(o.color).replace(/^#/, '').toUpperCase())}"/>`);
  return parts.length ? `<w:rPr>${parts.join('')}</w:rPr>` : '';
}

/** 标题段落（level 1..3 → Heading1..3；level 0 → Title） */
export function heading(text, level = 1, opts = {}) {
  if (level === 0) return paragraph(text, { ...opts, style: 'Title' });
  const l = Math.min(3, Math.max(1, Number(level) || 1));
  return paragraph(text, { ...opts, style: `Heading${l}` });
}

/** 单元格：多个段落用 \n 拆成多个 <w:p>；cell 可为字符串或 {text, bold, color, paragraphs:[...]} */
function cellXml(cell, opts = {}) {
  const tcPr = `<w:tcPr><w:tcW w:w="${escXml(opts.width || '0')}" w:type="${opts.width ? 'dxa' : 'auto'}"/>${opts.fill ? `<w:shd w:val="clear" w:color="auto" w:fill="${escXml(opts.fill)}"/>` : ''}</w:tcPr>`;
  let paras = '';
  if (cell && typeof cell === 'object' && !Array.isArray(cell)) {
    if (Array.isArray(cell.paragraphs)) {
      for (const pp of cell.paragraphs) {
        if (pp && typeof pp === 'object') paras += paragraph(pp.text ?? '', { bold: pp.bold, size: pp.size, color: pp.color, mono: pp.mono, style: pp.style });
        else paras += paragraph(pp ?? '', { bold: opts.bold, color: opts.color, size: opts.size });
      }
    } else {
      paras += paragraph(cell.text ?? '', { bold: cell.bold ?? opts.bold, size: cell.size ?? opts.size, color: cell.color ?? opts.color, mono: cell.mono, style: cell.style });
    }
  } else {
    const text = cell === null || cell === undefined ? '' : String(cell);
    paras += paragraph(text, { bold: opts.bold, color: opts.color, size: opts.size, mono: opts.mono });
  }
  return `<w:tc>${tcPr}${paras}</w:tc>`;
}

/**
 * 表格。rows: 二维数组，单元格可为字符串或 {text,bold,color}。
 * opts: { widths:number[](twips), headerFill:'F0F4F8', fontSize }
 */
export function tableXml(columns = [], rows = [], opts = {}) {
  const cols = Array.isArray(columns) ? columns : [];
  const count = Math.max(1, cols.length, ...rows.map(r => (Array.isArray(r) ? r.length : 1)));
  const total = 9638;
  const widths = (() => {
    if (Array.isArray(opts.widths) && opts.widths.length === count) {
      const sum = opts.widths.reduce((s, n) => s + n, 0) || 1;
      return opts.widths.map(w => Math.round((w / sum) * total));
    }
    const w = Math.floor(total / count);
    return Array.from({ length: count }, (_, i) => (i === count - 1 ? total - w * (count - 1) : w));
  })();
  const headerFill = opts.headerFill || 'F0F4F8';
  const head = cols.length
    ? `<w:tr>${inputs(Array.from({ length: count }, (_, i) => cols[i] ?? '')).map((c, i) => cellXml(c, { bold: true, fill: headerFill, width: widths[i], size: opts.headerSize, color: opts.headerColor })).join('')}</w:tr>`
    : '';
  const body = (rows || []).map((r, ri) => {
    const arr = Array.isArray(r) ? r : [r];
    const cells = Array.from({ length: count }, (_, i) => arr[i] ?? '');
    return `<w:tr>${cells.map((c, i) => cellXml(c, { width: widths[i], size: opts.fontSize, fill: ri % 2 === 1 ? (opts.altFill || 'FAFBFC') : undefined })).join('')}</w:tr>`;
  }).join('');
  const grid = widths.map(w => `<w:gridCol w:w="${w}"/>`).join('');
  const tbl = `<w:tbl><w:tblPr><w:tblStyle w:val="TableGrid"/><w:tblW w:w="5000" w:type="pct"/><w:tblLayout w:type="autofit"/><w:tblLook w:val="04A0" w:firstRow="1" w:lastRow="0" w:firstColumn="0" w:lastColumn="0" w:noHBand="0" w:noVBand="1"/></w:tblPr><w:tblGrid>${grid}</w:tblGrid>${head}${body}</w:tbl><w:p/>`;
  return tbl;
}

function inputs(arr) { return arr; }

/** 斜杠分隔的「每个单元格自己是一个表格单元」，保留接口 */
export function table(columns, rows, opts = {}) {
  return tableXml(columns, rows, opts);
}

export function pageBreak() {
  return '<w:p><w:r><w:br w:type="page"/></w:r></w:p>';
}

export function stylesXml() {
  const border = (name) => `<w:${name} w:val="single" w:sz="4" w:space="0" w:color="B8C4CE"/>`;
  return `${XML_DECL}
<w:styles xmlns:w="${NS_W}">
<w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="Calibri" w:eastAsia="Microsoft YaHei" w:hAnsi="Calibri" w:cs="Calibri"/><w:sz w:val="21"/><w:szCs w:val="21"/><w:lang w:val="en-US" w:eastAsia="zh-CN" w:bidi="ar-SA"/></w:rPr></w:rPrDefault><w:pPrDefault><w:pPr><w:spacing w:after="120" w:line="300" w:lineRule="auto"/></w:pPr></w:pPrDefault></w:docDefaults>
<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:qFormat/></w:style>
<w:style w:type="paragraph" w:styleId="Title"><w:name w:val="Title"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:uiPriority w:val="10"/><w:qFormat/><w:pPr><w:spacing w:after="200"/><w:jc w:val="left"/></w:pPr><w:rPr><w:b/><w:sz w:val="38"/><w:szCs w:val="38"/><w:color w:val="1F2933"/></w:rPr></w:style>
<w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:uiPriority w:val="9"/><w:qFormat/><w:pPr><w:keepNext/><w:keepLines/><w:spacing w:before="320" w:after="140"/><w:outlineLvl w:val="0"/></w:pPr><w:rPr><w:b/><w:sz w:val="30"/><w:szCs w:val="30"/><w:color w:val="1F2933"/></w:rPr></w:style>
<w:style w:type="paragraph" w:styleId="Heading2"><w:name w:val="heading 2"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:uiPriority w:val="9"/><w:unhideWhenUsed/><w:qFormat/><w:pPr><w:keepNext/><w:keepLines/><w:spacing w:before="240" w:after="100"/><w:outlineLvl w:val="1"/></w:pPr><w:rPr><w:b/><w:sz w:val="26"/><w:szCs w:val="26"/><w:color w:val="243B53"/></w:rPr></w:style>
<w:style w:type="paragraph" w:styleId="Heading3"><w:name w:val="heading 3"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:uiPriority w:val="9"/><w:unhideWhenUsed/><w:qFormat/><w:pPr><w:keepNext/><w:keepLines/><w:spacing w:before="200" w:after="80"/><w:outlineLvl w:val="2"/></w:pPr><w:rPr><w:b/><w:sz w:val="23"/><w:szCs w:val="23"/><w:color w:val="334E68"/></w:rPr></w:style>
<w:style w:type="table" w:default="1" w:styleId="TableNormal"><w:name w:val="Normal Table"/><w:uiPriority w:val="99"/><w:semiHidden/><w:unhideWhenUsed/><w:tblPr><w:tblInd w:w="0" w:type="dxa"/><w:tblCellMar><w:top w:w="0" w:type="dxa"/><w:left w:w="108" w:type="dxa"/><w:bottom w:w="0" w:type="dxa"/><w:right w:w="108" w:type="dxa"/></w:tblCellMar></w:tblPr></w:style>
<w:style w:type="table" w:styleId="TableGrid"><w:name w:val="Table Grid"/><w:basedOn w:val="TableNormal"/><w:uiPriority w:val="39"/><w:tblPr><w:tblBorders>${border('top')}${border('left')}${border('bottom')}${border('right')}${border('insideH')}${border('insideV')}</w:tblBorders><w:tblCellMar><w:top w:w="40" w:type="dxa"/><w:left w:w="80" w:type="dxa"/><w:bottom w:w="40" w:type="dxa"/><w:right w:w="80" w:type="dxa"/></w:tblCellMar></w:tblPr></w:style>
</w:styles>`;
}

export function contentTypesXml(hasJpeg = true, hasPng = false) {
  const defaults = [
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>',
    '<Default Extension="xml" ContentType="application/xml"/>',
  ];
  if (hasJpeg) defaults.push('<Default Extension="jpeg" ContentType="image/jpeg"/>', '<Default Extension="jpg" ContentType="image/jpeg"/>');
  if (hasPng) defaults.push('<Default Extension="png" ContentType="image/png"/>');
  return `${XML_DECL}
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
${defaults.join('\n')}
<Override PartName="/word/document.xml" ContentType="${CONTENT_DOC}"/>
<Override PartName="/word/styles.xml" ContentType="${CONTENT_STYLES}"/>
<Override PartName="/docProps/core.xml" ContentType="${CONTENT_CORE}"/>
<Override PartName="/docProps/app.xml" ContentType="${CONTENT_APP}"/>
</Types>`;
}

export function packageRelsXml() {
  return `${XML_DECL}
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rId1" Type="${REL_OFFICE_DOC}" Target="word/document.xml"/>
<Relationship Id="rId2" Type="${REL_CORE}" Target="docProps/core.xml"/>
<Relationship Id="rId3" Type="${REL_APP}" Target="docProps/app.xml"/>
</Relationships>`;
}

export function documentRelsXml(images = []) {
  const lines = [`<Relationship Id="rId1" Type="${REL_STYLES}" Target="styles.xml"/>`];
  for (const img of images) {
    if (!img || !img.rId) continue;
    const target = String(img.name || '').replace(/^word\//, '');
    lines.push(`<Relationship Id="${escXml(img.rId)}" Type="${REL_IMAGE}" Target="${escXml(target)}"/>`);
  }
  return `${XML_DECL}
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
${lines.join('\n')}
</Relationships>`;
}

export function corePropsXml({ title = '', created = new Date(), creator = '裁页入画' } = {}) {
  const d = created instanceof Date && !Number.isNaN(created.getTime()) ? created : new Date();
  const ts = d.toISOString().replace(/\.\d{3}Z$/, 'Z');
  return `${XML_DECL}
<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:dcmitype="http://purl.org/dc/dcmitype/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">
<dc:title>${escXml(title)}</dc:title>
<dc:creator>${escXml(creator)}</dc:creator>
<cp:lastModifiedBy>${escXml(creator)}</cp:lastModifiedBy>
<dcterms:created xsi:type="dcterms:W3CDTF">${ts}</dcterms:created>
<dcterms:modified xsi:type="dcterms:W3CDTF">${ts}</dcterms:modified>
</cp:coreProperties>`;
}

export function appPropsXml() {
  return `${XML_DECL}
<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties" xmlns:vt="http://schemas.openxmlformats.org/officeDocument/2006/docPropsVTypes">
<Application>裁页入画</Application>
</Properties>`;
}

export function documentXml(bodyXml) {
  return `${XML_DECL}
<w:document xmlns:w="${NS_W}" xmlns:r="${NS_R}" xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture" xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006" mc:Ignorable="w14 wp14">
<w:body>
${bodyXml}
<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1134" w:right="1134" w:bottom="1134" w:left="1134" w:header="720" w:footer="720" w:gutter="0"/></w:sectPr>
</w:body>
</w:document>`;
}

/** 组装完整 .docx Buffer */
export function buildPackage({ title = '', body = '', images = [], created = new Date(), creator = '裁页入画', mtime } = {}) {
  const hasJpeg = images.some(i => /jpe?g/i.test(i.mime || i.name || ''));
  const hasPng = images.some(i => /png/i.test(i.mime || i.name || ''));
  const entries = [
    { name: '[Content_Types].xml', data: contentTypesXml(hasJpeg, hasPng) },
    { name: '_rels/.rels', data: packageRelsXml() },
    { name: 'docProps/core.xml', data: corePropsXml({ title, created, creator }) },
    { name: 'docProps/app.xml', data: appPropsXml() },
    { name: 'word/document.xml', data: documentXml(body) },
    { name: 'word/styles.xml', data: stylesXml() },
    { name: 'word/_rels/document.xml.rels', data: documentRelsXml(images) },
  ];
  for (const img of images) {
    entries.push({ name: img.name, data: img.data, compress: false });
  }
  return writeZip(entries.map(e => ({ ...e, mtime: mtime || created })));
}

/**
 * 文档构造器：累积 body 片段与图片，最后 toBuffer()。
 */
export class DocBuilder {
  constructor(opts = {}) {
    this.parts = [];
    this.images = [];
    this.imageSeq = 0;
    this.docPrId = 0;
    this.usedRids = new Set(['rId1']);
    this.opts = opts;
  }

  nextRelId() {
    let i = 2;
    while (this.usedRids.has(`rId${i}`)) i++;
    const id = `rId${i}`;
    this.usedRids.add(id);
    return id;
  }

  add(xml) {
    if (xml) this.parts.push(String(xml));
    return this;
  }

  para(text, opts) {
    this.parts.push(paragraph(text, opts));
    return this;
  }

  title(text) {
    return this.para(text, { style: 'Title', keepNext: true });
  }

  heading(text, level = 1) {
    return this.para(text, { style: `Heading${Math.min(3, Math.max(1, level))}`, keepNext: true });
  }

  table(columns, rows, opts) {
    this.parts.push(tableXml(columns, rows, opts));
    return this;
  }

  bullet(text) {
    return this.para('• ' + String(text ?? ''), { indent: 240 });
  }

  image({ data, mime, cropW, cropH, maxWidthPx = 480, alt = '证据截图' } = {}) {
    if (!data) return this;
    const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
    const seq = ++this.imageSeq;
    const ext = /png/i.test(String(mime || '')) ? 'png' : 'jpg';
    const name = `image${seq}.${ext}`;
    const rId = this.nextRelId();
    this.images.push({ name: `word/media/${name}`, data: buf, mime: ext === 'png' ? 'image/png' : 'image/jpeg', rId });
    const dims = imageSizeSafe(buf);
    let w = Number(cropW) > 0 ? Number(cropW) : (dims ? dims.w : 600);
    let h = Number(cropH) > 0 ? Number(cropH) : (dims ? dims.h : Math.round(w * 0.6));
    if (!(w > 0)) w = 600;
    if (!(h > 0)) h = Math.round(w * 0.6);
    const ratio = h / w;
    if (w > maxWidthPx) { w = maxWidthPx; h = Math.max(1, Math.round(w * ratio)); }
    const cx = Math.max(1, Math.round(w * 9525));
    const cy = Math.max(1, Math.round(h * 9525));
    const id = ++this.docPrId;
    this.parts.push(`<w:p><w:pPr><w:spacing w:after="80"/></w:pPr><w:r><w:drawing><wp:inline distT="0" distB="0" distL="0" distR="0"><wp:extent cx="${cx}" cy="${cy}"/><wp:docPr id="${id}" name="${escXml(alt)} ${seq}"/><wp:cNvGraphicFramePr/><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:pic><pic:nvPicPr><pic:cNvPr id="${id}" name="${escXml(name)}"/><pic:cNvPicPr/></pic:nvPicPr><pic:blipFill><a:blip r:embed="${rId}"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill><pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p>`);
    return this;
  }

  bodyXml() {
    return this.parts.join('\n');
  }

  toBuffer(meta = {}) {
    return buildPackage({
      title: meta.title ?? this.opts.title ?? '',
      body: this.bodyXml(),
      images: this.images,
      created: meta.created || this.opts.created || new Date(),
      creator: meta.creator || this.opts.creator || '裁页入画',
      mtime: meta.mtime || this.opts.mtime,
    });
  }
}

function imageSizeSafe(buf) {
  // 延迟引用 images.mjs 的解析，避免 ooxml 对图像模块的强依赖导致循环
  try {
    if (buf.length >= 24 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
      const w = buf.readUInt32BE(16), h = buf.readUInt32BE(20);
      return w > 0 && h > 0 ? { w, h } : null;
    }
    if (buf.length >= 4 && buf[0] === 0xff && buf[1] === 0xd8) {
      let i = 2;
      while (i + 9 < buf.length) {
        if (buf[i] !== 0xff) { i++; continue; }
        const marker = buf[i + 1];
        if (marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7)) { i += 2; continue; }
        const len = buf.readUInt16BE(i + 2);
        if (len < 2) break;
        if ((marker >= 0xc0 && marker <= 0xc3) || (marker >= 0xc5 && marker <= 0xc7) || (marker >= 0xc9 && marker <= 0xcb) || (marker >= 0xcd && marker <= 0xcf)) {
          const h = buf.readUInt16BE(i + 5), w = buf.readUInt16BE(i + 7);
          return w > 0 && h > 0 ? { w, h } : null;
        }
        i += 2 + len;
      }
    }
  } catch { /* ignore */ }
  return null;
}

export default {
  escXml, paragraph, heading, tableXml, table, pageBreak, stylesXml, contentTypesXml,
  packageRelsXml, documentRelsXml, corePropsXml, appPropsXml, documentXml, buildPackage, DocBuilder,
};
