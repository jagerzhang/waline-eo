// 事故背景：GET /api/db 在线全表扫描 ~15k 条评论，超出 EdgeOne Makers 单次
// 函数调用的 KV/CPU 额度，返回平台 HTML 错误页。新增 GET /api/db/chunk 每次
// 只读一页；本测试覆盖字段映射一致性、分页不重不漏、参数校验、鉴权、无全表扫描，
// 以及 scripts/export-chunks.mjs 对本地 mock HTTP 服务的完整导出。
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { webcrypto } from 'node:crypto';
import test from 'node:test';

if (!globalThis.crypto) globalThis.crypto = webcrypto;

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const buildDir = path.join(root, '.tmp-build');
const buildUrl = (relative) => pathToFileURL(path.join(buildDir, relative)).href;
if (!existsSync(path.join(buildDir, 'db', 'export-chunk.js'))) {
  execFileSync('npm', ['run', 'build:tmp'], { cwd: root, stdio: 'inherit' });
}

/** 与 offline-rebuild.mjs 相同的 EdgeOne KV list 游标语义（cursor = 上一页最后一个 key）。 */
function createKvMock({ comments = [], counters = [], users = [] } = {}) {
  const store = new Map();
  for (const c of comments) store.set(`comment:${c.id}`, JSON.stringify(c));
  for (const c of counters) store.set(`counter:${c.url}`, JSON.stringify(c));
  for (const u of users) store.set(`user:${u.id}`, JSON.stringify(u));
  store.set('index:users:all', JSON.stringify(users.map((u) => u.id)));
  const calls = { get: [], list: [], put: [] };
  const kv = {
    async get(key) {
      calls.get.push(key);
      const v = store.get(key);
      return v === undefined ? null : v;
    },
    async put(key, value) {
      calls.put.push([key, value]);
      store.set(key, String(value));
    },
    async delete(key) { store.delete(key); },
    async list(opts = {}) {
      calls.list.push({ ...opts });
      const prefix = opts.prefix || '';
      const limit = opts.limit || 1000;
      let keys = [...store.keys()].sort().filter((k) => k.startsWith(prefix));
      if (opts.cursor) {
        const idx = keys.indexOf(opts.cursor);
        keys = idx >= 0 ? keys.slice(idx + 1) : [];
      }
      const page = keys.slice(0, limit);
      const complete = keys.length <= limit;
      return {
        keys: page.map((name) => ({ name })),
        cursor: complete ? '' : page[page.length - 1],
        complete,
        list_complete: complete,
      };
    },
  };
  return { kv, calls, store };
}

globalThis.WALINE_KV = createKvMock().kv;
const { EXPORT_ROW_FIELDS, mapExportRow, isExportTable, EXPORT_TABLES } =
  await import(buildUrl('db/export-mapping.js'));
const { parseChunkLimit, CHUNK_MAX_LIMIT, CHUNK_DEFAULT_LIMIT, readExportChunk } =
  await import(buildUrl('db/export-chunk.js'));
const { signJwt } = await import(buildUrl('middleware/auth.js'));
const app = (await import(buildUrl('index.js'))).default;
const dbSource = readFileSync(path.join(root, 'functions/router/db.ts'), 'utf8');
const chunkSource = readFileSync(path.join(root, 'functions/db/export-chunk.ts'), 'utf8');

const API_ORIGIN = 'https://api.zhangge.net';
const SECRET = 'chunk-export-test-secret';

const admin = {
  id: 42, display_name: 'Jager', email: 'jager@example.com',
  type: 'administrator', url: '', avatar: '', label: '', password: 'hash',
  '2fa': '', createdAt: '2024-01-01 00:00:00', updatedAt: '2024-01-01 00:00:00',
};

function comment(id, extra = {}) {
  return {
    id, user_id: null, comment: `body-${id}`, orig: `body-${id}`,
    insertedAt: `2024-01-${String((id % 28) + 1).padStart(2, '0')} 00:00:00`,
    ip: '', link: '', mail: '', nick: `nick-${id}`, pid: null, rid: null,
    sticky: null, status: 'approved', like: null, ua: '', url: `/p/${id}`,
    createdAt: '', updatedAt: '',
    ...extra,
  };
}
function counter(i) {
  return {
    id: 1000 + i, time: 1, reaction0: 0, reaction1: 0, reaction2: 0, reaction3: 0,
    reaction4: 0, reaction5: 0, reaction6: 0, reaction7: 0, reaction8: 0,
    url: `/post/${i}`, createdAt: '', updatedAt: '',
  };
}
function user(id, type = 'guest') {
  return {
    id, display_name: `u${id}`, email: `u${id}@example.com`, password: 'h',
    type, label: '', url: '', avatar: '', github: '', twitter: '', facebook: '',
    google: '', weibo: '', qq: '', '2fa': '', createdAt: '', updatedAt: '',
  };
}

/** 逐字复刻改动前 GET /api/db 的三套内联字段映射，作为黄金对照。 */
function legacyMap(table, row) {
  if (table === 'Comment') return {
    user_id: row.user_id ?? null, comment: row.comment ?? '',
    orig: row.orig || row.comment || '', insertedAt: row.insertedAt ?? '',
    ip: row.ip ?? '', link: row.link ?? '', mail: row.mail ?? '', nick: row.nick ?? '',
    pid: row.pid ?? null, rid: row.rid ?? null, sticky: row.sticky ?? null,
    status: row.status ?? 'approved', like: row.like ?? null, ua: row.ua ?? '',
    url: row.url ?? '', createdAt: row.createdAt ?? '', updatedAt: row.updatedAt ?? '',
    objectId: row.id,
  };
  if (table === 'Counter') return {
    time: row.time ?? 0, reaction0: row.reaction0 ?? 0, reaction1: row.reaction1 ?? 0,
    reaction2: row.reaction2 ?? 0, reaction3: row.reaction3 ?? 0, reaction4: row.reaction4 ?? 0,
    reaction5: row.reaction5 ?? 0, reaction6: row.reaction6 ?? 0, reaction7: row.reaction7 ?? 0,
    reaction8: row.reaction8 ?? 0, url: row.url ?? '', createdAt: row.createdAt ?? '',
    updatedAt: row.updatedAt ?? '', objectId: row.id,
  };
  return {
    display_name: row.display_name ?? '', email: row.email ?? '', password: row.password ?? '',
    type: row.type ?? 'guest', label: row.label ?? '', url: row.url ?? '',
    avatar: row.avatar || null, github: row.github || null, twitter: row.twitter || null,
    facebook: row.facebook || null, google: row.google || null, weibo: row.weibo || null,
    qq: row.qq || null, '2fa': row['2fa'] || null, createdAt: row.createdAt ?? '',
    updatedAt: row.updatedAt ?? '', objectId: row.id,
  };
}

async function adminInit() {
  const token = await signJwt({ id: admin.id }, SECRET);
  return { headers: { Authorization: `Bearer ${token}` } };
}
async function getJson(url, init, env = { JWT_SECRET: SECRET }) {
  const res = await app.request(url, init, env);
  const text = await res.text();
  return { status: res.status, body: JSON.parse(text), text };
}
async function collectChunks(table, init, limit) {
  const rows = [];
  const cursors = [];
  let cursor = null;
  let pages = 0;
  for (;;) {
    if (++pages > 100) throw new Error('分页死循环');
    if (cursor && cursors.includes(cursor)) throw new Error('游标重复');
    if (cursor) cursors.push(cursor);
    const url = `${API_ORIGIN}/api/db/chunk?table=${table}&limit=${limit}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`;
    const { status, body } = await getJson(url, init);
    assert.equal(status, 200, `${url} -> ${status} ${JSON.stringify(body)}`);
    assert.equal(body.errno, 0);
    assert.equal(body.data.table, table);
    assert.ok(Array.isArray(body.data.rows));
    assert.ok(body.data.rows.length <= limit);
    assert.equal(typeof body.data.done, 'boolean');
    rows.push(...body.data.rows);
    if (body.data.done) return { rows, cursors, pages };
    assert.ok(body.data.cursor, '未 done 必须返回 cursor');
    cursor = body.data.cursor;
  }
}

// ==================== A. 字段映射一致性 ====================
test('A1: mapExportRow 与改动前 GET /api/db 的内联映射逐字一致，字段顺序完全一致', { concurrency: false }, () => {
  assert.deepEqual(EXPORT_TABLES, ['Comment', 'Counter', 'Users']);
  const samples = {
    Comment: [comment(1), { id: 2 }],
    Counter: [counter(1), { id: 7 }],
    Users: [user(3, 'administrator'), { id: 8 }],
  };
  for (const table of EXPORT_TABLES) {
    assert.equal(isExportTable(table), true);
    for (const row of samples[table]) {
      assert.deepEqual(mapExportRow(table, row), legacyMap(table, row));
      assert.deepEqual(Object.keys(mapExportRow(table, row)), [...EXPORT_ROW_FIELDS[table]]);
    }
  }
  assert.equal(isExportTable('comment'), false);
  assert.equal(isExportTable(undefined), false);
});

test('A2: 同一份 mock KV 下 GET /api/db/chunk 的每行与 GET /api/db 对应表完全一致', { concurrency: false }, async () => {
  const comments = [comment(11), comment(12), comment(13)];
  const counters = [counter(1), counter(2)];
  const users = [admin, user(7)];
  const mock = createKvMock({ comments, counters, users });
  globalThis.WALINE_KV = mock.kv;
  const init = await adminInit();

  const full = await getJson(`${API_ORIGIN}/api/db`, init);
  assert.equal(full.status, 200);
  assert.equal(full.body.errno, 0);
  assert.equal(full.body.data.type, 'waline');
  assert.equal(full.body.data.__version, '1.31.13');

  for (const table of EXPORT_TABLES) {
    const { rows } = await collectChunks(table, init, 2);
    const byId = new Map(rows.map((r) => [r.objectId, r]));
    assert.equal(byId.size, rows.length, `${table} 分片内有重复 objectId`);
    assert.equal(rows.length, full.body.data.data[table].length);
    for (const expected of full.body.data.data[table]) {
      assert.deepEqual(byId.get(expected.objectId), expected);
    }
  }
});

// ==================== B. 分页不重不漏 ====================
test('B1: 730 条评论 / 420 条 counter / 305 个用户，limit=200 翻页不重不漏', { concurrency: false }, async () => {
  const comments = Array.from({ length: 730 }, (_, i) => comment(i + 1));
  const counters = Array.from({ length: 420 }, (_, i) => counter(i));
  const users = Array.from({ length: 305 }, (_, i) => user(i + 1, i + 1 === 42 ? 'administrator' : 'guest'));
  const mock = createKvMock({ comments, counters, users });
  globalThis.WALINE_KV = mock.kv;
  // 用 admin(id=42) 登录，需保证 user:42 存在且为 administrator。
  const init = await adminInit();

  for (const [table, expected] of [['Comment', 730], ['Counter', 420], ['Users', 305]]) {
    const { rows, cursors, pages } = await collectChunks(table, init, 200);
    assert.equal(rows.length, expected, `${table} 总行数`);
    assert.equal(new Set(rows.map((r) => r.objectId)).size, expected, `${table} objectId 不重复`);
    assert.equal(new Set(cursors).size, cursors.length, `${table} 游标不重复`);
    assert.equal(pages, Math.ceil(expected / 200), `${table} 分页次数`);
    if (table === 'Users') assert.ok(cursors.every((c) => c.startsWith('users:')), 'Users 使用 index:users:all 偏移游标');
  }
});

// ==================== C. 参数与鉴权 ====================
test('C1: parseChunkLimit 默认值、边界与非法值', { concurrency: false }, () => {
  assert.equal(CHUNK_DEFAULT_LIMIT, 200);
  assert.equal(CHUNK_MAX_LIMIT, 300);
  assert.equal(parseChunkLimit(undefined), 200);
  assert.equal(parseChunkLimit(''), 200);
  assert.equal(parseChunkLimit('1'), 1);
  assert.equal(parseChunkLimit('300'), 300);
  for (const bad of ['0', '301', 'abc', '-1', '1.5', '1e2', ' 20', '999999999999999999999']) {
    assert.equal(parseChunkLimit(bad), null, `${bad} 应非法`);
  }
});

test('C2: 非法 table / 越界 limit / 非法 Users 游标返回 400 JSON', { concurrency: false }, async () => {
  globalThis.WALINE_KV = createKvMock({ users: [admin] }).kv;
  const init = await adminInit();
  const cases = [
    '/api/db/chunk',
    '/api/db/chunk?table=comment',
    '/api/db/chunk?table=Nope',
    '/api/db/chunk?table=Comment&limit=0',
    '/api/db/chunk?table=Comment&limit=301',
    '/api/db/chunk?table=Comment&limit=abc',
    '/api/db/chunk?table=Comment&limit=-1',
    '/api/db/chunk?table=Users&cursor=not-an-offset',
    '/api/db/chunk?table=Users&cursor=users:abc',
  ];
  for (const uri of cases) {
    const res = await app.request(API_ORIGIN + uri, init, { JWT_SECRET: SECRET });
    assert.equal(res.status, 400, `${uri} -> ${res.status}`);
    const body = JSON.parse(await res.text());
    assert.equal(body.errno, 1);
    assert.ok(body.errmsg);
  }
});

test('C3: 未鉴权 401、非管理员 403', { concurrency: false }, async () => {
  globalThis.WALINE_KV = createKvMock({ users: [admin, user(7)] }).kv;
  const anonymous = await app.request(`${API_ORIGIN}/api/db/chunk?table=Comment`, {}, { JWT_SECRET: SECRET });
  assert.equal(anonymous.status, 401);
  assert.equal(JSON.parse(await anonymous.text()).errno, 401);

  const guestToken = await signJwt({ id: 7 }, SECRET);
  const guest = await app.request(
    `${API_ORIGIN}/api/db/chunk?table=Comment`,
    { headers: { Authorization: `Bearer ${guestToken}` } },
    { JWT_SECRET: SECRET },
  );
  assert.equal(guest.status, 403);
  assert.equal(JSON.parse(await guest.text()).errno, 403);
});

// ==================== D. 无全表扫描 ====================
test('D1: 单次分片请求只调用 1 次 KV.list，limit<=300，KV.get<=limit+10', { concurrency: false }, async () => {
  const comments = Array.from({ length: 730 }, (_, i) => comment(i + 1));
  const mock = createKvMock({ comments, users: [admin] });
  globalThis.WALINE_KV = mock.kv;
  const init = await adminInit();

  mock.calls.get.length = 0;
  mock.calls.list.length = 0;
  const { status, body } = await getJson(`${API_ORIGIN}/api/db/chunk?table=Comment&limit=200`, init);
  assert.equal(status, 200);
  assert.equal(body.data.rows.length, 200);
  assert.equal(body.data.done, false);
  assert.equal(mock.calls.list.length, 1, '一次调用只允许一页 KV.list');
  assert.equal(mock.calls.list[0].prefix, 'comment:');
  assert.equal(mock.calls.list[0].limit, 200);
  assert.equal(mock.calls.list[0].cursor, undefined, '首页不得带 cursor');
  assert.ok(
    mock.calls.get.length <= 210,
    `KV.get 应与本页行数同阶（含鉴权 2 次），实际 ${mock.calls.get.length}`,
  );
  console.log(`[chunk-no-full-scan] list=${mock.calls.list.length} get=${mock.calls.get.length} rows=${body.data.rows.length}`);
});

test('D2: 分片实现源码不调用 getAllComments/getAllCounters/getAllUsers', { concurrency: false }, () => {
  const chunkCode = chunkSource.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
  for (const forbidden of ['getAllComments(', 'getAllCounters(', 'getAllUsers(']) {
    assert.doesNotMatch(chunkCode, new RegExp(forbidden.replace('(', '\\(')));
  }
  assert.match(chunkCode, /WALINE_KV\.list\(listOpts\)/);
  assert.match(chunkCode, /list\?\.cursor/);
  assert.doesNotMatch(chunkCode, /list_complete/);
  assert.match(chunkCode, /index:users:all/);
  // GET /api/db 仍是唯一的全表导出，chunk 路由本体不含全表调用
  const chunkRoute = dbSource.slice(dbSource.indexOf("dbRoutes.get('/chunk'"), dbSource.indexOf("dbRoutes.post('/rebuild-comment-indexes'"));
  assert.ok(chunkRoute.length > 0);
  for (const forbidden of ['getAllComments(', 'getAllCounters(', 'getAllUsers(']) {
    assert.doesNotMatch(chunkRoute, new RegExp(forbidden.replace('(', '\\(')));
  }
});

test('D3: readExportChunk 直接读一页，Users 走 index:users:all 偏移游标', { concurrency: false }, async () => {
  const users = Array.from({ length: 5 }, (_, i) => user(i + 1));
  const mock = createKvMock({ users, comments: [comment(1)] });
  globalThis.WALINE_KV = mock.kv;

  const first = await readExportChunk('Users', undefined, 2);
  assert.equal(first.rows.length, 2);
  assert.equal(first.done, false);
  assert.match(first.cursor, /^users:2$/);
  const second = await readExportChunk('Users', first.cursor, 2);
  assert.equal(second.done, false);
  const third = await readExportChunk('Users', second.cursor, 2);
  assert.equal(third.rows.length, 1);
  assert.equal(third.done, true);
  assert.equal(third.cursor, null);
  assert.deepEqual([...first.rows, ...second.rows, ...third.rows].map((r) => r.objectId), [1, 2, 3, 4, 5]);
  const counterChunk = await readExportChunk('Counter', undefined, 3);
  assert.equal(counterChunk.done, true);
  assert.equal(counterChunk.rows.length, 0);
});

// ==================== E. 导出脚本端到端（本地 mock HTTP server） ====================
test('E1: scripts/export-chunks.mjs 翻页并组装标准 waline.json', { concurrency: false, timeout: 60000 }, async () => {
  const comments = Array.from({ length: 25 }, (_, i) => comment(i + 1));
  const counters = Array.from({ length: 7 }, (_, i) => counter(i));
  const users = Array.from({ length: 5 }, (_, i) => user(i + 1));
  const store = new Map();
  for (const c of comments) store.set(`comment:${c.id}`, JSON.stringify(c));
  for (const c of counters) store.set(`counter:${c.url}`, JSON.stringify(c));
  for (const u of users) store.set(`user:${u.id}`, JSON.stringify(u));
  store.set('index:users:all', JSON.stringify(users.map((u) => u.id)));

  let requests = 0;
  const server = createServer((req, res) => {
    requests += 1;
    const url = new URL(req.url, 'http://127.0.0.1');
    if (req.headers.authorization !== 'Bearer mock-admin-token' || url.pathname !== '/api/db/chunk') {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ errno: 401, errmsg: 'Unauthorized' }));
      return;
    }
    const table = url.searchParams.get('table');
    const limit = Number(url.searchParams.get('limit'));
    const cursor = url.searchParams.get('cursor') || '';
    let rows;
    let next = null;
    if (table === 'Users') {
      const ids = JSON.parse(store.get('index:users:all'));
      const offset = cursor ? Number(cursor.slice('users:'.length)) : 0;
      const slice = ids.slice(offset, offset + limit);
      rows = slice.map((id) => JSON.parse(store.get(`user:${id}`)));
      next = offset + slice.length >= ids.length ? null : `users:${offset + slice.length}`;
    } else {
      const prefix = table === 'Comment' ? 'comment:' : 'counter:';
      let keys = [...store.keys()].sort().filter((k) => k.startsWith(prefix));
      if (cursor) {
        const idx = keys.indexOf(cursor);
        keys = idx >= 0 ? keys.slice(idx + 1) : [];
      }
      const page = keys.slice(0, limit);
      rows = page.map((k) => JSON.parse(store.get(k)));
      next = keys.length <= limit ? null : page[page.length - 1];
    }
    // 与端点相同的导出字段映射（复用编译产物，保证 mock 不漂移）
    const mapped = rows.map((r) => mapExportRow(table, r));
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ errno: 0, data: { table, rows: mapped, cursor: next, done: next === null } }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'waline-chunk-export-'));
  const out = path.join(tmpDir, 'waline-export.json');
  try {
    const child = spawn(process.execPath, [
      'scripts/export-chunks.mjs',
      '--base', `http://127.0.0.1:${port}`,
      '--token', 'mock-admin-token',
      '--out', out,
      '--limit', '6',
    ], { cwd: root });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    const code = await new Promise((resolve) => child.on('close', resolve));
    assert.equal(code, 0, `脚本退出码 ${code}\n${stdout}\n${stderr}`);
    assert.ok(!stdout.includes('mock-admin-token'), 'token 不得出现在日志');
    assert.ok(!stderr.includes('mock-admin-token'), 'token 不得出现在日志');

    const text = readFileSync(out, 'utf8');
    assert.ok(!text.includes('mock-admin-token'), 'token 不得写入产物');
    const data = JSON.parse(text);
    assert.equal(data.__version, '1.31.13');
    assert.equal(data.type, 'waline');
    assert.equal(data.version, 1);
    assert.deepEqual(data.tables, ['Comment', 'Counter', 'Users']);
    assert.deepEqual(Object.keys(data.data), ['Comment', 'Counter', 'Users']);
    assert.equal(data.data.Comment.length, 25);
    assert.equal(data.data.Counter.length, 7);
    assert.equal(data.data.Users.length, 5);
    assert.equal(new Set(data.data.Comment.map((r) => r.objectId)).size, 25);
    for (const row of data.data.Comment) {
      assert.deepEqual(Object.keys(row), [...EXPORT_ROW_FIELDS.Comment]);
    }
    assert.ok(requests >= Math.ceil(25 / 6) + Math.ceil(7 / 6) + Math.ceil(5 / 6), `实际翻页请求数 ${requests}`);
    console.log(`[export-chunks] HTTP 请求 ${requests} 次，Comment=25 Counter=7 Users=5，文件 ${text.length} 字节`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    rmSync(tmpDir, { recursive: true, force: true });
  }
});
