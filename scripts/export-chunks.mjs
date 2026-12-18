#!/usr/bin/env node
/**
 * Offline chunked export for waline-eo.
 *
 * GET /api/db scans all ~15k comments in one EdgeOne Makers edge-function
 * invocation, blows the CPU/KV-op budget and returns a platform HTML error
 * page (admin panel: "服务器返回非 JSON 响应"). This script loops over the
 * read-only GET /api/db/chunk endpoint (<= 300 KV reads per call) and
 * assembles the exact waline.json that GET /api/db / @waline/admin would
 * have produced, ready for the official Waline import into MySQL (CDB).
 *
 * The token is only sent in the Authorization header: never logged, never
 * written into the output file, never put in the URL.
 *
 * Usage:
 *   node scripts/export-chunks.mjs --token <admin-jwt>
 *   node scripts/export-chunks.mjs --base http://127.0.0.1:8787 \
 *       --token <admin-jwt> --out tmp/waline-export.json --limit 200
 *   WALINE_TOKEN=<admin-jwt> node scripts/export-chunks.mjs
 *
 * <admin-jwt> = localStorage.TOKEN after logging into the admin panel (/ui).
 */
import fs from 'node:fs';
import path from 'node:path';

const argv = process.argv.slice(2);
const arg = (name, def) => {
  const i = argv.indexOf('--' + name);
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : def;
};

const BASE = arg('base', 'https://api.zhangge.net').replace(/\/+$/, '');
const TOKEN = arg('token', process.env.WALINE_TOKEN || '');
const OUT = arg('out', 'tmp/waline-export.json');
const LIMIT = Number(arg('limit', '200'));
const TABLES = ['Comment', 'Counter', 'Users'];
const MAX_RETRIES = 3;
const MAX_PAGES = 10000; // 死循环硬上限（约 300 万行，远超实际数据量）

if (!TOKEN) {
  console.error('缺少 --token（管理员 JWT，后台 localStorage.TOKEN）或环境变量 WALINE_TOKEN');
  process.exit(1);
}
if (!Number.isSafeInteger(LIMIT) || LIMIT < 1 || LIMIT > 300) {
  console.error('--limit 必须是 1..300 的整数（端点上限对齐 RAW_BATCH_MAX_ITEMS=300）');
  process.exit(1);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function fetchChunk(table, cursor) {
  const url = new URL(BASE + '/api/db/chunk');
  url.searchParams.set('table', table);
  url.searchParams.set('limit', String(LIMIT));
  if (cursor) url.searchParams.set('cursor', cursor);

  for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
    try {
      const res = await fetch(url, { headers: { Authorization: `Bearer ${TOKEN}` } });
      const text = await res.text();
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      let body;
      try {
        body = JSON.parse(text);
      } catch {
        throw new Error('服务器返回非 JSON 响应（端点未部署或平台错误页）');
      }
      if (body.errno !== 0 || !body.data || !Array.isArray(body.data.rows)) {
        throw new Error(`errno=${body.errno} errmsg=${body.errmsg || ''}`);
      }
      return body.data;
    } catch (error) {
      if (attempt === MAX_RETRIES) throw new Error(`${table} 分片拉取失败（${MAX_RETRIES} 次）：${error.message}`);
      console.warn(`  [重试 ${attempt}/${MAX_RETRIES}] ${table}: ${error.message}`);
      await sleep(300 * attempt);
    }
  }
  throw new Error('unreachable');
}

const collected = { Comment: [], Counter: [], Users: [] };

for (const table of TABLES) {
  let cursor = null;
  let page = 0;
  const seenCursors = new Set();

  for (;;) {
    if (cursor && seenCursors.has(cursor)) throw new Error(`${table} 游标重复，终止以防死循环`);
    if (cursor) seenCursors.add(cursor);
    if (++page > MAX_PAGES) throw new Error(`${table} 分片数超过 ${MAX_PAGES}，终止以防死循环`);

    const data = await fetchChunk(table, cursor);
    if (data.table !== table) throw new Error(`分片 table 不一致：期望 ${table}，收到 ${data.table}`);
    collected[table].push(...data.rows);
    console.log(`  ${table} 第 ${page} 片：+${data.rows.length} 条，累计 ${collected[table].length} 条${data.done ? '（完成）' : ''}`);

    if (data.done) break;
    if (!data.cursor) throw new Error(`${table} 未返回 done 且没有 cursor`);
    cursor = data.cursor;
  }
}

// Mirror getAllComments(): dedupe by id, then sort by insertedAt desc, so the
// assembled file matches the order GET /api/db would have produced.
const seenIds = new Set();
const comments = [];
for (const row of collected.Comment) {
  if (seenIds.has(row.objectId)) continue;
  seenIds.add(row.objectId);
  comments.push(row);
}
comments.sort((a, b) => String(b.insertedAt ?? '').localeCompare(String(a.insertedAt ?? '')));

const exportData = {
  __version: '1.31.13',
  type: 'waline',
  version: 1,
  time: Date.now(),
  tables: TABLES,
  data: {
    Comment: comments,
    Counter: collected.Counter,
    Users: collected.Users,
  },
};

const outPath = path.resolve(process.cwd(), OUT);
fs.mkdirSync(path.dirname(outPath), { recursive: true });
fs.writeFileSync(outPath, JSON.stringify(exportData, null, 2));

const size = fs.statSync(outPath).size;
console.log(`导出完成：${outPath}`);
console.log(`  Comment=${exportData.data.Comment.length} Counter=${exportData.data.Counter.length} Users=${exportData.data.Users.length}`);
console.log(`  文件大小=${size} 字节 (${(size / 1024).toFixed(1)} KiB)`);
