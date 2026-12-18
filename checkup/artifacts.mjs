// 体检产物路径校验与白名单（只在体检目录内，防越界/符号链接）
import { existsSync, lstatSync, statSync, readdirSync } from 'node:fs';
import { join, resolve, sep, relative } from 'node:path';

export const ARTIFACT_FILES = [
  'report.html', 'report.docx', 'report.pdf',
  'design-spec.html', 'design-spec.docx', 'design-spec.pdf', 'design-spec.md',
  'design-tokens.json', 'checkup.json', 'spec-compare.json', 'spec-clauses.json',
];
export const ARTIFACT_SET = new Set(ARTIFACT_FILES);

export function inside(root, target) {
  try {
    const r = resolve(String(root));
    const t = resolve(String(target));
    return t === r || t.startsWith(r + sep) || relative(r, t).split(sep)[0] !== '..' && !relative(r, t).startsWith('..');
  } catch { return false; }
}

export function insideStrict(root, target) {
  try {
    const r = resolve(String(root));
    const t = resolve(String(target));
    const rel = relative(r, t);
    return rel === '' || (!rel.startsWith('..') && !rel.startsWith(sep) && rel !== '..');
  } catch { return false; }
}

/** 只允许目录内普通文件，拒绝绝对、..、控制字符、符号链接。 */
export function safeChild(dir, name, allowSub = false) {
  const s = String(name || '');
  if (!s || s.includes('\0') || s.includes('\\') || s.startsWith('/') || s.split('/').includes('..')) return null;
  if (!allowSub && s.includes('/')) return null;
  const full = join(dir, s);
  if (!insideStrict(dir, full)) return null;
  try {
    const st = lstatSync(full);
    if (st.isSymbolicLink() || !st.isFile()) return null;
    return full;
  } catch { return null; }
}

export function fileExists(dir, name) {
  const f = safeChild(dir, name);
  return !!f && existsSync(f);
}

export function listArtifactFiles(dir, extra = []) {
  const names = new Set([...ARTIFACT_FILES, ...extra]);
  const out = [];
  for (const n of names) {
    const f = safeChild(dir, n);
    let size = 0, exists = false;
    try { if (f && existsSync(f)) { size = statSync(f).size; exists = true; } } catch {}
    out.push({ name: n, size, exists });
  }
  return out;
}

export function contentTypeFor(name) {
  if (/\.html?$/i.test(name)) return 'text/html; charset=utf-8';
  if (/\.json$/i.test(name)) return 'application/json; charset=utf-8';
  if (/\.md$/i.test(name)) return 'text/markdown; charset=utf-8';
  if (/\.pdf$/i.test(name)) return 'application/pdf';
  if (/\.docx$/i.test(name)) return 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
  return 'application/octet-stream';
}

export function safeAssetPath(dir, rel) {
  const s = String(rel || '');
  if (!/^assets\/(pages|issues)\/[^/\\]+\.(jpg|jpeg|png)$/i.test(s)) return null;
  return safeChild(dir, s, true);
}

export function listAssets(dir) {
  const out = [];
  for (const sub of ['pages', 'issues']) {
    const p = join(dir, 'assets', sub);
    try {
      for (const f of readdirSync(p)) {
        if (!/\.(jpg|jpeg|png)$/i.test(f)) continue;
        try { out.push({ path: `assets/${sub}/${f}`, size: statSync(join(p, f)).size }); } catch {}
      }
    } catch {}
  }
  return out;
}
