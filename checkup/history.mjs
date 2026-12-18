// 体检历史：固定放在 DATA_DIR/checkup-history.json（不随 OUT 搬移），目录相对 CHECKUP_ROOT。
import { readFileSync, writeFileSync, existsSync, mkdirSync, renameSync, unlinkSync, chmodSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';

export const HISTORY_SCHEMA = 'caiye/checkup-history/1';

export function historyPath(ctx) { return join(ctx.dataDir(), 'checkup-history.json'); }
export function checkupRoot(ctx) { return join(ctx.getOut(), '体检'); }

export function loadCheckupHistory(ctx) {
  const p = historyPath(ctx);
  let raw;
  try { raw = readFileSync(p, 'utf8'); } catch { return { schema: HISTORY_SCHEMA, items: [] }; }
  try {
    const obj = JSON.parse(raw);
    if (!obj || !Array.isArray(obj.items)) throw new Error('bad shape');
    return { schema: obj.schema || HISTORY_SCHEMA, items: obj.items };
  } catch {
    try { renameSync(p, p + '.bak'); } catch {}
    return { schema: HISTORY_SCHEMA, items: [] };
  }
}

export function saveCheckupHistory(ctx, data) {
  const p = historyPath(ctx);
  const tmp = p + '.tmp-' + randomBytes(4).toString('hex');
  const body = JSON.stringify({ schema: HISTORY_SCHEMA, items: data.items || [] }, null, 2) + '\n';
  writeFileSync(tmp, body, 'utf8');
  try { chmodSync(tmp, 0o600); } catch {}
  renameSync(tmp, p);
}

export function upsertCheckupHistory(ctx, item) {
  const data = loadCheckupHistory(ctx);
  const i = data.items.findIndex(x => x.id === item.id);
  if (i >= 0) data.items[i] = { ...data.items[i], ...item };
  else data.items.unshift(item);
  if (data.items.length > 500) data.items.length = 500;
  saveCheckupHistory(ctx, data);
  return item;
}

export function updateCheckupHistory(ctx, id, patch) {
  const data = loadCheckupHistory(ctx);
  const i = data.items.findIndex(x => x.id === id);
  if (i < 0) return null;
  data.items[i] = { ...data.items[i], ...patch };
  saveCheckupHistory(ctx, data);
  return data.items[i];
}

export function deleteCheckupHistory(ctx, id) {
  const data = loadCheckupHistory(ctx);
  const item = data.items.find(x => x.id === id);
  if (!item) return null;
  data.items = data.items.filter(x => x.id !== id);
  saveCheckupHistory(ctx, data);
  return item;
}

export function queryCheckupHistory(items, { page = 1, size = 20, q = '', mode = '' } = {}) {
  page = Math.max(1, Number(page) || 1);
  size = Math.min(100, Math.max(1, Number(size) || 20));
  const needle = String(q || '').trim().toLowerCase();
  let rows = Array.isArray(items) ? items.slice() : [];
  if (mode) rows = rows.filter(x => x.mode === mode);
  if (needle) rows = rows.filter(x => `${x.title || ''} ${x.fileName || ''}`.toLowerCase().includes(needle));
  rows.sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
  const total = rows.length;
  const pages = Math.max(1, Math.ceil(total / size));
  const start = (page - 1) * size;
  return { items: rows.slice(start, start + size), total, page, pages, size };
}

export function safeDirName(name) {
  const s = String(name || '');
  if (!s || s.includes('/') || s.includes('\\') || s.includes('\0') || s === '.' || s === '..' || s.includes('..')) return null;
  return s;
}

/** 根据 id 找到历史条目与体检目录；不存在的目录返回 null。 */
export function resolveJobDir(ctx, id) {
  const data = loadCheckupHistory(ctx);
  const item = data.items.find(x => x.id === id);
  if (!item) return null;
  const dn = safeDirName(item.dirName);
  if (!dn) return null;
  const root = checkupRoot(ctx);
  const dir = join(root, dn);
  if (!existsSync(dir)) return null;
  return { item, dir, root };
}

export function removeJobDir(ctx, item) {
  const dn = safeDirName(item && item.dirName);
  if (!dn) return false;
  const dir = join(checkupRoot(ctx), dn);
  try { if (existsSync(dir)) { rmSync(dir, { recursive: true, force: true }); return true; } } catch {}
  return false;
}

export function writeJsonAtomic(path, obj) {
  const tmp = path + '.tmp-' + randomBytes(4).toString('hex');
  writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n', 'utf8');
  try { chmodSync(tmp, 0o600); } catch {}
  renameSync(tmp, path);
}
