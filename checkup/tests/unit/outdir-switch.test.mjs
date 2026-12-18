/**
 * checkup/outdir.mjs 单测（node:test）。
 * 用临时目录 + 记录调用的 fs 包装，验证 §10.2 ⑤：
 *  - 409 判定顺序：hasActiveJob → E_OUT_BUSY 先于 目标有体检/ → E_OUT_CONFLICT
 *  - mkdir / 写探针 / 搬移 只发生在两项判定通过之后
 *  - 搬移列表包含「体检」目录，`checkup-history.json` 固定在 DATA_DIR 不搬
 *  - 写探针失败返回 403，不搬移
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fsp } from 'node:fs';
import { mkdtemp, mkdir, writeFile, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { switchOutDir, OUTDIR_CODES } from '../../outdir.mjs';

/** 记录每次 fs 调用的包装（基于真实 fs），用于断言判定前无写操作。 */
function makeRecorder(overrides = {}) {
  const calls = [];
  const fsImpl = {
    async exists(p) { calls.push(['exists', p]); try { await fsp.access(p); return true; } catch { return false; } },
    async mkdir(p, o) { calls.push(['mkdir', p]); return fsp.mkdir(p, o); },
    async writeFile(p, d) { calls.push(['writeFile', p]); return fsp.writeFile(p, d); },
    async unlink(p) { calls.push(['unlink', p]); return fsp.unlink(p); },
    async readdir(p, o) { calls.push(['readdir', p]); return fsp.readdir(p, o); },
    async rename(a, b) { calls.push(['rename', a]); return fsp.rename(a, b); },
    async copyFile(a, b) { calls.push(['copyFile', a]); return fsp.copyFile(a, b); },
    async cp(a, b, o) { calls.push(['cp', a]); return fsp.cp(a, b, o); },
    async rm(p, o) { calls.push(['rm', p]); return fsp.rm(p, o); },
    ...overrides,
  };
  return { fsImpl, calls };
}

const MUTATIONS = new Set(['mkdir', 'writeFile', 'rename', 'copyFile', 'cp', 'rm', 'unlink']);
function mutations(calls) {
  return calls.filter(([op]) => MUTATIONS.has(op));
}

async function withTmp(fn) {
  const root = await mkdtemp(join(tmpdir(), 'caiye-outdir-test-'));
  try {
    return await fn(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function makeOutDir(root, name, { withCheckup = true, htmlDir = true } = {}) {
  const dir = join(root, name);
  await mkdir(dir, { recursive: true });
  if (withCheckup) {
    await mkdir(join(dir, '体检', 'prj-20261219-000000'), { recursive: true });
    await writeFile(join(dir, '体检', 'prj-20261219-000000', 'report.html'), '<html>report</html>');
  }
  if (htmlDir) {
    await mkdir(join(dir, 'html-abc123'), { recursive: true });
    await writeFile(join(dir, 'html-abc123', 'index.html'), '<html>page</html>');
  }
  await writeFile(join(dir, 'page.rp'), 'acef0900-rp');
  await writeFile(join(dir, 'page.html'), '<html>p</html>');
  await writeFile(join(dir, 'report.json'), '{}');
  await writeFile(join(dir, 'checkup-history.json'), '[]');
  await writeFile(join(dir, 'notes.txt'), 'not movable');
  return dir;
}

test('运行中（hasActiveJob=true）→ 409 E_OUT_BUSY 先于冲突判定，且不做任何写操作', async () => {
  await withTmp(async (root) => {
    const cur = await makeOutDir(root, 'out-current');
    const next = join(root, 'out-next');
    await mkdir(join(next, '体检'), { recursive: true });
    const { fsImpl, calls } = makeRecorder();
    const r = await switchOutDir({ currentOut: cur, nextOut: next, dataDir: join(root, 'data'), hasActiveJob: true, fsImpl });
    assert.equal(r.ok, false);
    assert.equal(r.status, 409);
    assert.equal(r.code, 'E_OUT_BUSY');
    assert.equal(r.code, OUTDIR_CODES.BUSY);
    assert.match(r.error, /体检任务运行中/);
    assert.match(r.hint, /完成或取消后再切换/);
    assert.deepEqual(mutations(calls), [], 'busy 判定前不得 mkdir/写探针/搬移');
    // 目标原有「体检」与当前目录内容保持原样
    assert.deepEqual((await readdir(next)).sort(), ['体检']);
    assert.equal(await readFile(join(cur, 'page.rp'), 'utf8'), 'acef0900-rp');
    assert.ok(await readFile(join(cur, '体检', 'prj-20261219-000000', 'report.html'), 'utf8'));
  });
});

test('hasActiveJob 可为 async 函数（server 的 checkupCtl.hasActiveJob）', async () => {
  await withTmp(async (root) => {
    const cur = await makeOutDir(root, 'out-current');
    const next = join(root, 'out-next');
    let asked = 0;
    const { fsImpl, calls } = makeRecorder();
    const r = await switchOutDir({
      currentOut: cur, nextOut: next, dataDir: join(root, 'data'),
      hasActiveJob: async () => { asked++; return true; }, fsImpl,
    });
    assert.equal(asked, 1);
    assert.equal(r.code, 'E_OUT_BUSY');
    assert.equal(r.status, 409);
    assert.deepEqual(mutations(calls), []);
  });
});

test('目标已有「体检/」→ 409 E_OUT_CONFLICT（无任务时），mkdir/写探针在判定之后', async () => {
  await withTmp(async (root) => {
    const cur = await makeOutDir(root, 'out-current');
    const next = join(root, 'out-next');
    await mkdir(join(next, '体检'), { recursive: true });
    const { fsImpl, calls } = makeRecorder();
    const r = await switchOutDir({ currentOut: cur, nextOut: next, dataDir: join(root, 'data'), hasActiveJob: false, fsImpl });
    assert.equal(r.ok, false);
    assert.equal(r.status, 409);
    assert.equal(r.code, 'E_OUT_CONFLICT');
    assert.match(r.error, /目标目录已有体检数据/);
    assert.match(r.hint, /请换一个目录/);
    assert.deepEqual(mutations(calls), [], '冲突判定前不得 mkdir/写探针/搬移');
    assert.equal((await readdir(next)).length, 1, '目标目录不应有探针残留');
    // 当前目录的体检与 html-* 都没被动过
    assert.ok((await readdir(cur)).includes('体检'));
    assert.ok((await readdir(cur)).includes('html-abc123'));
    assert.ok((await readdir(cur)).includes('page.rp'));
  });
});

test('busy 与 conflict 同时成立时返回 E_OUT_BUSY（顺序：先 hasActiveJob）', async () => {
  await withTmp(async (root) => {
    const cur = await makeOutDir(root, 'out-current');
    const next = join(root, 'out-next');
    await mkdir(join(next, '体检'), { recursive: true });
    const r = await switchOutDir({ currentOut: cur, nextOut: next, hasActiveJob: true });
    assert.equal(r.code, 'E_OUT_BUSY');
  });
});

test('nextOut === currentOut → same:true 短路，不搬移、不建目录', async () => {
  await withTmp(async (root) => {
    const cur = await makeOutDir(root, 'out-current');
    const { fsImpl, calls } = makeRecorder();
    const r = await switchOutDir({ currentOut: cur, nextOut: cur, hasActiveJob: true, fsImpl });
    assert.equal(r.ok, true);
    assert.equal(r.same, true);
    assert.equal(r.moved, 0);
    assert.equal(r.skipped, 0);
    assert.equal(r.dir, cur);
    assert.deepEqual(mutations(calls), []);
    assert.ok((await readdir(cur)).includes('体检'));
  });
});

test('搬移体检目录与 html-*/文件规则，checkup-history.json 固定在 DATA_DIR 不搬', async () => {
  await withTmp(async (root) => {
    const dataDir = join(root, 'data');
    const cur = await makeOutDir(root, 'out-current');
    const next = join(root, 'out-next');
    const { fsImpl, calls } = makeRecorder();
    const r = await switchOutDir({ currentOut: cur, nextOut: next, dataDir, hasActiveJob: () => false, fsImpl });
    assert.equal(r.ok, true);
    assert.equal(r.same, false);
    assert.equal(r.dir, next);
    // 体检 + html-abc123 + page.rp + page.html + report.json = 5
    assert.equal(r.moved, 5);
    assert.equal(r.skipped, 0);

    const nextEntries = await readdir(next);
    for (const name of ['体检', 'html-abc123', 'page.rp', 'page.html', 'report.json']) {
      assert.ok(nextEntries.includes(name), `目标目录应有 ${name}`);
    }
    assert.ok(!nextEntries.includes('checkup-history.json'), 'history 不得搬');
    assert.ok(!nextEntries.includes('notes.txt'), '非搬移列表文件不得搬');
    assert.ok(!nextEntries.includes('.caiye-write-test'), '探针必须在搬移前清理');
    assert.equal(await readFile(join(next, '体检', 'prj-20261219-000000', 'report.html'), 'utf8'), '<html>report</html>');
    assert.equal(await readFile(join(next, 'html-abc123', 'index.html'), 'utf8'), '<html>page</html>');

    // 源目录：history 与 notes.txt 留下，搬走的没了
    const curEntries = await readdir(cur);
    assert.ok(curEntries.includes('checkup-history.json'));
    assert.ok(curEntries.includes('notes.txt'));
    for (const name of ['体检', 'html-abc123', 'page.rp', 'page.html', 'report.json']) {
      assert.ok(!curEntries.includes(name), `源目录不应再有 ${name}`);
    }

    // 写探针确实在 mkdir 之后
    const ops = calls.map(([op]) => op);
    const mkdirIdx = ops.indexOf('mkdir');
    const writeIdx = ops.indexOf('writeFile');
    const renameIdx = ops.indexOf('rename');
    assert.ok(mkdirIdx >= 0 && writeIdx > mkdirIdx, '写探针在 mkdir 之后');
    assert.ok(renameIdx > writeIdx, '搬移在探针之后');
  });
});

test('写探针失败 → 403 E_OUT_NOT_WRITABLE，报错可读，且不搬移', async () => {
  await withTmp(async (root) => {
    const cur = await makeOutDir(root, 'out-current');
    const next = join(root, 'out-next');
    const { fsImpl, calls } = makeRecorder({
      async writeFile(p, d) {
        calls.push(['writeFile', p]);
        const err = new Error('permission denied');
        err.code = 'EACCES';
        throw err;
      },
    });
    const r = await switchOutDir({ currentOut: cur, nextOut: next, hasActiveJob: false, fsImpl });
    assert.equal(r.ok, false);
    assert.equal(r.status, 403);
    assert.equal(r.code, 'E_OUT_NOT_WRITABLE');
    assert.match(r.error, /^这个位置不能写：/);
    assert.match(r.hint, /写入权限/);
    assert.equal(calls.filter(([op]) => op === 'rename').length, 0);
    assert.ok((await readdir(cur)).includes('体检'));
  });
});

test('目标同名项已存在 → 跳过不覆盖（skipped++），源项保留', async () => {
  await withTmp(async (root) => {
    const cur = await makeOutDir(root, 'out-current', { withCheckup: false, htmlDir: true });
    const next = join(root, 'out-next');
    await mkdir(next, { recursive: true });
    await writeFile(join(next, 'page.rp'), 'existing-in-target');
    const r = await switchOutDir({ currentOut: cur, nextOut: next, hasActiveJob: false });
    assert.equal(r.ok, true);
    assert.equal(r.moved, 3, 'html-abc123 + page.html + report.json');
    assert.equal(r.skipped, 1);
    assert.equal(await readFile(join(next, 'page.rp'), 'utf8'), 'existing-in-target');
    assert.equal(await readFile(join(cur, 'page.rp'), 'utf8'), 'acef0900-rp');
    assert.ok((await readdir(next)).includes('html-abc123'));
  });
});

test('当前目录不存在/为空时仍返回 ok（0 搬移）', async () => {
  await withTmp(async (root) => {
    const next = join(root, 'out-next');
    const r = await switchOutDir({ currentOut: join(root, 'nope'), nextOut: next, hasActiveJob: false });
    assert.equal(r.ok, true);
    assert.equal(r.moved, 0);
    assert.equal(r.skipped, 0);
    assert.ok(await readdir(next));
  });
});

test('nextOut 不是绝对路径 → 400 E_PATH，不触碰文件系统', async () => {
  await withTmp(async (root) => {
    const cur = await makeOutDir(root, 'out-current');
    const { fsImpl, calls } = makeRecorder();
    const r = await switchOutDir({ currentOut: cur, nextOut: 'relative/out', hasActiveJob: false, fsImpl });
    assert.equal(r.ok, false);
    assert.equal(r.status, 400);
    assert.equal(r.code, 'E_PATH');
    assert.match(r.error, /绝对路径/);
    assert.deepEqual(calls, []);
  });
});

test('目标「体检」是普通文件也算冲突（不合并/不覆盖）', async () => {
  await withTmp(async (root) => {
    const cur = await makeOutDir(root, 'out-current');
    const next = join(root, 'out-next');
    await mkdir(next, { recursive: true });
    await writeFile(join(next, '体检'), 'i am a file');
    const { fsImpl, calls } = makeRecorder();
    const r = await switchOutDir({ currentOut: cur, nextOut: next, hasActiveJob: false, fsImpl });
    assert.equal(r.code, 'E_OUT_CONFLICT');
    assert.deepEqual(mutations(calls), []);
  });
});
