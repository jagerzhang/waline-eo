// 前台 @waline/client 登录态同步链路修复的回归测试。
// 依赖 `npm run build:tmp` 的整体编译产物（相对依赖可解析）；独立运行本文件时按需自动编译一次。
import assert from 'node:assert/strict';
import { createHash, webcrypto } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const buildDir = path.join(root, '.tmp-build');
if (!existsSync(path.join(buildDir, 'index.js'))) {
  execFileSync('npm', ['run', 'build:tmp'], { cwd: root, stdio: 'inherit' });
}
const buildUrl = (relative) => pathToFileURL(path.join(buildDir, relative)).href;

// Node 自带 WebCrypto 不支持 MD5（EdgeOne 运行时支持），仅为本次测试补一个本地实现，
// 使「已登录 GET /token 返回 data.objectId」这条链路能真实跑通。
if (!globalThis.crypto) globalThis.crypto = webcrypto;
const subtle = globalThis.crypto.subtle;
const nativeDigest = subtle.digest.bind(subtle);
Object.defineProperty(subtle, 'digest', {
  configurable: true,
  writable: true,
  value: (algorithm, data) => {
    if (String(algorithm).toUpperCase() === 'MD5') {
      const buf = createHash('md5').update(Buffer.from(data)).digest();
      return Promise.resolve(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength));
    }
    return nativeDigest(algorithm, data);
  },
});

// kv-store.ts 把 WALINE_KV 当作全局标识符使用；ESM 模块内裸读会查 globalThis，故先设置再 import。
function createKvMock(userById = null) {
  return {
    async get(key) {
      if (userById && key === `user:${userById.id}`) return JSON.stringify(userById);
      return null;
    },
    async put() {},
    async delete() {},
    async list() { return { keys: [], list_complete: true, cursor: '' }; },
  };
}
globalThis.WALINE_KV = createKvMock();

const { resolveSafeRedirect } = await import(buildUrl('utils/login-redirect.js'));
const { signJwt } = await import(buildUrl('middleware/auth.js'));
const app = (await import(buildUrl('index.js'))).default;
const { getAdminPage } = await import(buildUrl('_ui/admin-panel.js'));

const API_ORIGIN = 'https://api.zhangge.net';
const WL = ['zhang.ge', 'zhangge.net'];

// ==================== A. resolveSafeRedirect 白名单校验 ====================
test('A: 白名单精确命中与子域命中', () => {
  assert.equal(
    resolveSafeRedirect(['https://zhang.ge/a.html'], WL, API_ORIGIN),
    'https://zhang.ge/a.html',
  );
  assert.equal(
    resolveSafeRedirect(['https://www.zhangge.net/post/1'], WL, API_ORIGIN),
    'https://www.zhangge.net/post/1',
  );
  // 带端口的白名单元素（normalizeAllowedOrigin 可能返回 host:port）
  assert.equal(
    resolveSafeRedirect(['https://zhang.ge:8443/x'], ['zhang.ge:8443'], API_ORIGIN),
    'https://zhang.ge:8443/x',
  );
  // 后缀相似但非子域的域名不得命中
  assert.equal(resolveSafeRedirect(['https://evilzhang.ge/x'], WL, API_ORIGIN), null);
});

test('A: 拒绝站外域名、伪协议、非本地 http、内嵌 credential、api 域自身', () => {
  assert.equal(resolveSafeRedirect(['https://evil.com/'], WL, API_ORIGIN), null);
  assert.equal(resolveSafeRedirect(['javascript:alert(1)'], WL, API_ORIGIN), null);
  assert.equal(resolveSafeRedirect(['data:text/html,x'], WL, API_ORIGIN), null);
  assert.equal(resolveSafeRedirect(['http://zhang.ge/x'], WL, API_ORIGIN), null);
  assert.equal(resolveSafeRedirect(['https://user:pwd@zhang.ge/x'], WL, API_ORIGIN), null);
  assert.equal(
    resolveSafeRedirect(['https://api.zhangge.net/ui/login'], ['api.zhangge.net'], API_ORIGIN),
    null,
  );
  // 本地调试允许 http://localhost / 127.0.0.1
  assert.equal(
    resolveSafeRedirect(['http://localhost:8788/ui/login'], ['localhost:8788'], API_ORIGIN),
    'http://localhost:8788/ui/login',
  );
});

test('A: 白名单为空时禁用兜底', () => {
  assert.equal(resolveSafeRedirect(['https://zhang.ge/a.html'], [], API_ORIGIN), null);
  assert.equal(resolveSafeRedirect([], [], API_ORIGIN), null);
});

test('A: 拒绝纯 origin 根路径目标（首页未挂载 Waline，token 无人清理）', () => {
  // 桌面端跨站 Referer 按 strict-origin-when-cross-origin 通常只剩这种形态
  assert.equal(resolveSafeRedirect(['https://zhang.ge/'], WL, API_ORIGIN), null);
  assert.equal(resolveSafeRedirect([null, 'https://zhang.ge'], WL, API_ORIGIN), null);
  // 仅带 token 参数、或仅带 hash 的纯根路径同样不可用
  assert.equal(resolveSafeRedirect(['https://zhang.ge/?token=OLD'], WL, API_ORIGIN), null);
  assert.equal(resolveSafeRedirect(['https://zhang.ge/#comments'], WL, API_ORIGIN), null);
  // 带任意其他 query 说明是具体页面，放行
  assert.equal(
    resolveSafeRedirect(['https://zhang.ge/?p=1'], WL, API_ORIGIN),
    'https://zhang.ge/?p=1',
  );
  assert.equal(
    resolveSafeRedirect(['https://zhang.ge/?token=OLD&p=1'], WL, API_ORIGIN),
    'https://zhang.ge/?p=1',
  );
  // pathname 非 '/' 的完整文章页 URL 必须正常放行（移动端 redirect / 桌面端配套 PR 的形态）
  assert.equal(
    resolveSafeRedirect(['https://zhang.ge/posts/a.html'], WL, API_ORIGIN),
    'https://zhang.ge/posts/a.html',
  );
  assert.equal(
    resolveSafeRedirect(['https://www.zhangge.net/post/1?x=1'], WL, API_ORIGIN),
    'https://www.zhangge.net/post/1?x=1',
  );
  // 被拒绝后应继续尝试下一个候选，而不是直接放弃
  assert.equal(
    resolveSafeRedirect(['https://zhang.ge/', 'https://zhang.ge/a.html'], WL, API_ORIGIN),
    'https://zhang.ge/a.html',
  );
});

test('A: 只给纯 origin 一个候选时必须返回 null（首页不挂载 Waline）', () => {
  // 桌面端跨站 Referer 只剩 https://zhang.ge/ 时，宁可放弃兜底也不做无效跳转
  assert.equal(resolveSafeRedirect(['https://zhang.ge/'], WL, API_ORIGIN), null);
  assert.equal(resolveSafeRedirect(['https://zhang.ge'], WL, API_ORIGIN), null);
  assert.equal(resolveSafeRedirect(['https://zhang.ge/?token=OLD'], WL, API_ORIGIN), null);
  assert.equal(resolveSafeRedirect(['https://zhang.ge/#comments'], WL, API_ORIGIN), null);
});

test('A: 纯 origin 被跳过后仍命中下一个完整文章页候选（continue 语义）', () => {
  assert.equal(
    resolveSafeRedirect(
      ['https://zhang.ge/', 'https://zhang.ge/wordpress-to-hugo.html'],
      WL,
      API_ORIGIN,
    ),
    'https://zhang.ge/wordpress-to-hugo.html',
  );
});

test('A: 根路径带其他 query 仍放行，完整文章页 URL 照常放行（规则不过度收紧）', () => {
  assert.equal(
    resolveSafeRedirect(['https://zhang.ge/?foo=bar'], WL, API_ORIGIN),
    'https://zhang.ge/?foo=bar',
  );
  assert.equal(
    resolveSafeRedirect(['https://zhang.ge/?token=OLD&foo=bar'], WL, API_ORIGIN),
    'https://zhang.ge/?foo=bar',
  );
  assert.equal(
    resolveSafeRedirect(['https://zhang.ge/wordpress-to-hugo.html'], WL, API_ORIGIN),
    'https://zhang.ge/wordpress-to-hugo.html',
  );
});

test('A: redirect 参数优先于 referer；非法候选按序回退', () => {
  assert.equal(
    resolveSafeRedirect(['https://zhang.ge/from-redirect', 'https://zhang.ge/from-referer'], WL, API_ORIGIN),
    'https://zhang.ge/from-redirect',
  );
  // 第一个候选非法时按序回退到合法 referer（永远不会跳到 evil.com）
  assert.equal(
    resolveSafeRedirect(['https://evil.com/', 'https://zhang.ge/a.html'], WL, API_ORIGIN),
    'https://zhang.ge/a.html',
  );
  // 解析失败的候选直接跳过
  assert.equal(
    resolveSafeRedirect(['not a url', 'https://zhang.ge/a.html'], WL, API_ORIGIN),
    'https://zhang.ge/a.html',
  );
});

test('A: 移除已有 token 与 hash，保留其余 query 与 path', () => {
  assert.equal(
    resolveSafeRedirect(['https://zhang.ge/a.html?token=OLD'], WL, API_ORIGIN),
    'https://zhang.ge/a.html',
  );
  assert.equal(
    resolveSafeRedirect(['https://zhang.ge/a.html#frag'], WL, API_ORIGIN),
    'https://zhang.ge/a.html',
  );
  assert.equal(
    resolveSafeRedirect(['https://zhang.ge/a.html?p=1&token=OLD&lang=zh-CN#frag'], WL, API_ORIGIN),
    'https://zhang.ge/a.html?p=1&lang=zh-CN',
  );
});

// ==================== B. GET /token 兼容别名 ====================
test('B: /token 与 /api/token 匿名响应一致，且 POST /token 仍为 404', { concurrency: false }, async () => {
  globalThis.WALINE_KV = createKvMock();

  const alias = await app.request(`${API_ORIGIN}/token`, {}, {});
  const canonical = await app.request(`${API_ORIGIN}/api/token`, {}, {});
  const aliasBody = await alias.text();
  const canonicalBody = await canonical.text();

  assert.equal(alias.status, canonical.status);
  assert.equal(aliasBody, canonicalBody);
  assert.equal(alias.status, 401);
  assert.equal(aliasBody, '{"errno":1,"errmsg":"Unauthorized"}');

  // 只挂了 GET：POST /token 必须 404，证明没有把整条 tokenRoutes 暴露出去
  const post = await app.request(`${API_ORIGIN}/token`, { method: 'POST' }, {});
  assert.equal(post.status, 404);
});

test('B: 带合法 JWT 时 /token 返回 200 且 data.objectId 存在（客户端登录态同步所需）', { concurrency: false }, async () => {
  const secret = 'login-sync-test-secret';
  const user = {
    id: 42,
    display_name: 'Jager',
    email: 'jager@example.com',
    type: 'administrator',
    url: '',
    avatar: 'https://example.com/a.png',
    label: '',
  };
  globalThis.WALINE_KV = createKvMock(user);
  const token = await signJwt({ id: user.id }, secret);
  const init = { headers: { Authorization: `Bearer ${token}` } };

  for (const url of [`${API_ORIGIN}/token`, `${API_ORIGIN}/api/token`]) {
    const res = await app.request(url, init, { JWT_SECRET: secret });
    const text = await res.text();
    assert.equal(res.status, 200, `${url} -> ${res.status} ${text}`);
    const body = JSON.parse(text);
    assert.equal(body.errno, 0);
    assert.equal(body.data.objectId, user.id);
    assert.equal(body.data.display_name, user.display_name);
  }
});

// ==================== C. getAdminPage 注入 ====================
function injectedRedirect(html) {
  const m = html.match(/window\.__LOGIN_REDIRECT\s*=\s*("(?:[^"\\]|\\.)*")\s*;/);
  assert.ok(m, 'HTML 中必须注入 window.__LOGIN_REDIRECT');
  return JSON.parse(m[1]);
}

function assertInlineScriptsParse(html) {
  const scripts = [...html.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/gi)];
  assert.equal(scripts.length, 2, `应有两个内联 script，实际 ${scripts.length}`);
  for (const [i, s] of scripts.entries()) {
    assert.doesNotThrow(() => new Function(s[1]), `第 ${i + 1} 个内联 script 语法必须合法`);
  }
}

test('C: 合法 redirect 注入白名单目标，且内联 script 语法合法', { concurrency: false }, async () => {
  globalThis.WALINE_KV = createKvMock();
  const env = { SECURE_DOMAINS: 'zhang.ge,zhangge.net' };
  const requestUrl = `${API_ORIGIN}/ui/login?lng=zh-CN&redirect=${encodeURIComponent('https://zhang.ge/a.html')}`;
  const html = await getAdminPage(env, requestUrl, 'https://zhang.ge/a.html');

  assert.match(html, /window\.__LOGIN_REDIRECT/);
  assert.equal(injectedRedirect(html), 'https://zhang.ge/a.html');
  assertInlineScriptsParse(html);
  // 注入位置必须在第一个 script 内、if (t) 之前
  assert.ok(html.indexOf('window.__LOGIN_REDIRECT') < html.indexOf('if (t)'));
});

test('C: 非法 redirect 注入空串（兜底禁用），且不会破坏 JS 语法', { concurrency: false }, async () => {
  globalThis.WALINE_KV = createKvMock();
  const env = { SECURE_DOMAINS: 'zhang.ge,zhangge.net' };
  const requestUrl = `${API_ORIGIN}/ui/login?lng=zh-CN&redirect=${encodeURIComponent('https://evil.com/')}`;
  const html = await getAdminPage(env, requestUrl, '');

  assert.equal(injectedRedirect(html), '');
  assertInlineScriptsParse(html);
  assert.doesNotMatch(html, /evil\.com/);
});

test('C: 完整路径 redirect 注入的就是该完整路径（兜底唯一可靠来源）', { concurrency: false }, async () => {
  globalThis.WALINE_KV = createKvMock();
  const target = 'https://zhang.ge/wordpress-to-hugo.html';
  const html = await getAdminPage(
    { SECURE_DOMAINS: 'zhang.ge' },
    `${API_ORIGIN}/ui/login?lng=zh-CN&redirect=${encodeURIComponent(target)}`,
    '',
  );
  assert.equal(injectedRedirect(html), target);
  assertInlineScriptsParse(html);
});

test('C: 只给纯 origin Referer、无 redirect 时注入空串（不得回跳首页）', { concurrency: false }, async () => {
  globalThis.WALINE_KV = createKvMock();
  const html = await getAdminPage(
    { SECURE_DOMAINS: 'zhang.ge' },
    `${API_ORIGIN}/ui/login?lng=zh-CN`,
    'https://zhang.ge/',
  );
  assert.match(html, /window\.__LOGIN_REDIRECT = "";/);
  assert.equal(injectedRedirect(html), '');
  assertInlineScriptsParse(html);
});

test('C: 白名单为空 / 纯 origin Referer 时禁用兜底；完整文章页 Referer 可回跳', { concurrency: false }, async () => {
  globalThis.WALINE_KV = createKvMock();

  const noWhitelist = await getAdminPage({}, `${API_ORIGIN}/ui/login?redirect=${encodeURIComponent('https://zhang.ge/a.html')}`, '');
  assert.equal(injectedRedirect(noWhitelist), '');

  // 桌面端跨站 Referer 只剩纯 origin 根路径时，不得注入（首页未挂载 Waline）
  const rootReferer = await getAdminPage(
    { SECURE_DOMAINS: 'zhang.ge' },
    `${API_ORIGIN}/ui/login?lng=zh-CN`,
    'https://zhang.ge/',
  );
  assert.equal(injectedRedirect(rootReferer), '');
  assertInlineScriptsParse(rootReferer);

  // 完整文章页 URL（含 redirect 参数形态）仍可注入
  const articleReferer = await getAdminPage(
    { SECURE_DOMAINS: 'zhang.ge' },
    `${API_ORIGIN}/ui/login?lng=zh-CN`,
    'https://zhang.ge/posts/a.html',
  );
  assert.equal(injectedRedirect(articleReferer), 'https://zhang.ge/posts/a.html');
  assertInlineScriptsParse(articleReferer);
});
