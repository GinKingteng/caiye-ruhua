/**
 * 裁页入画 · 原型体检 —— 旧报告迁移（最小可用）
 *
 * 背景：早期体检报告目录只含 checkup.json 与 report.html，缺少
 *   - checkup.json.files 产物清单
 *   - checkup.json.options.exportFormats（已导出格式）
 *   - design-tokens.json / design-spec.* 等新增产物登记
 * 本模块只做“补齐登记、不删不改业务字段”的幂等迁移，并在改写前备份原 checkup.json。
 * 不依赖第三方包。
 */
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { REPORT_SCHEMA, CHECKUP_VERSION } from '../version.mjs';

const REPORT_ARTIFACTS = [
  'report.html', 'report.docx', 'report.pdf',
  'design-tokens.json', 'design-spec.md', 'design-spec.html', 'design-spec.docx', 'design-spec.pdf',
  'checkup.json', 'rules-meta.json', 'spec-clauses.json', 'spec-compare.json',
];

/** 列出目录中已存在的体检产物（按固定顺序，忽略 .tmp-* 临时文件） */
export function existingArtifacts(dir) {
  const out = [];
  let names = [];
  try { names = fs.readdirSync(dir); } catch { return out; }
  const set = new Set(names);
  for (const a of REPORT_ARTIFACTS) if (set.has(a)) out.push(a);
  return out;
}

/** 由现有产物推断 files 登记（对象：相对路径 → 存在标记/格式） */
export function inferFiles(dir) {
  const present = existingArtifacts(dir);
  const files = {};
  for (const f of present) {
    if (f === 'checkup.json' || f === 'assets') continue;
    files[f] = true;
  }
  return files;
}

/** 规范化一份旧 checkup.json（纯函数，不改入参） → { checkup, changed, added } */
export function migrateCheckupObject(checkup, { dir = null } = {}) {
  const c = checkup && typeof checkup === 'object' && !Array.isArray(checkup) ? { ...checkup } : {};
  const added = [];
  if (!c.schema) { c.schema = REPORT_SCHEMA; added.push('schema'); }
  if (!c.tool || typeof c.tool !== 'object') { c.tool = { name: '裁页入画', version: CHECKUP_VERSION }; added.push('tool'); }
  if (!c.options || typeof c.options !== 'object') { c.options = {}; added.push('options'); }
  if (!Array.isArray(c.options.exportFormats)) {
    const infer = [];
    const has = f => { try { return fs.existsSync(path.join(dir, f)); } catch { return false; } };
    if (dir && has('report.html')) infer.push('html');
    if (dir && has('report.docx')) infer.push('docx');
    if (dir && has('report.pdf')) infer.push('pdf');
    c.options = { ...c.options, exportFormats: infer.length ? infer : Array.isArray(c.options.exportFormats) ? c.options.exportFormats : [] };
    added.push('options.exportFormats');
  }
  if (!c.files || typeof c.files !== 'object' || Array.isArray(c.files)) {
    c.files = dir ? inferFiles(dir) : (Array.isArray(c.files) ? c.files : {});
    added.push('files');
  }
  if (!Array.isArray(c.issues)) { c.issues = []; added.push('issues'); }
  if (!Array.isArray(c.pages)) { c.pages = []; added.push('pages'); }
  const changed = added.length > 0;
  return { checkup: c, changed, added };
}

function writeJsonAtomic(target, value) {
  const tmp = `${target}.tmp-${randomBytes(4).toString('hex')}`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2), 'utf8');
  fs.renameSync(tmp, target);
}

/**
 * 迁移一个报告目录（幂等）。
 * @param {string} dir 报告目录
 * @param {{write?: boolean, backup?: boolean}} opts 默认 write=false（只读探测），write=true 才落盘
 * @returns {{ok:boolean, migrated:boolean, changed:boolean, added:string[], backup:string|null, files:string[], error?:string}}
 */
export async function migrateReportDir(dir, opts = {}) {
  const baseDir = path.resolve(String(dir || ''));
  const cj = path.join(baseDir, 'checkup.json');
  try {
    if (!fs.existsSync(cj)) return { ok: false, migrated: false, changed: false, added: [], backup: null, files: [], error: '缺少 checkup.json' };
    let raw;
    try { raw = JSON.parse(fs.readFileSync(cj, 'utf8')); }
    catch (e) { return { ok: false, migrated: false, changed: false, added: [], backup: null, files: [], error: `checkup.json 不是合法 JSON：${String(e?.message || e)}` }; }
    const { checkup, changed, added } = migrateCheckupObject(raw, { dir: baseDir });
    let backup = null;
    const files = existingArtifacts(baseDir);
    if (!changed || opts.write !== true) {
      return { ok: true, migrated: false, changed, added, backup: null, files };
    }
    if (opts.backup !== false) {
      backup = `checkup.json.bak-${new Date().toISOString().replace(/[:.]/g, '-')}`;
      fs.copyFileSync(cj, path.join(baseDir, backup));
    }
    writeJsonAtomic(cj, checkup);
    return { ok: true, migrated: true, changed: true, added, backup, files };
  } catch (e) {
    return { ok: false, migrated: false, changed: false, added: [], backup: null, files: [], error: String(e?.message || e) };
  }
}

/** 是否需要迁移（只读探测） */
export function needsMigration(dir) {
  const cj = path.join(path.resolve(String(dir || '')), 'checkup.json');
  try {
    const raw = JSON.parse(fs.readFileSync(cj, 'utf8'));
    const r = migrateCheckupObject(raw, { dir: path.dirname(cj) });
    return r.changed;
  } catch { return false; }
}

export default { migrateCheckupObject, migrateReportDir, needsMigration, existingArtifacts, inferFiles };
