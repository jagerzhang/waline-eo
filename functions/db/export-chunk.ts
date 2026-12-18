/**
 * Read-only chunked export helpers for GET /api/db/chunk.
 *
 * Why this exists: GET /api/db scans every comment:/counter:/user: key in one
 * invocation. With ~15k comments that exceeds the EdgeOne Makers edge-function
 * CPU/KV-operation budget, so the platform returns an HTML error page and the
 * admin panel reports "服务器返回非 JSON 响应". This module exposes *one page*
 * at a time (<= CHUNK_MAX_LIMIT KV reads), letting an offline client loop.
 *
 * It deliberately shares kv-store's private low-level helpers (getJson /
 * listKeyName / getUserById) instead of calling getAllComments() etc.
 */
import { mapWithConcurrencyLimit } from '../utils/concurrency.js';
import { getJson, getUserById, listKeyName, KV_READ_CONCURRENCY } from './kv-store.js';
import { isExportTable, mapExportRow, type ExportTable } from './export-mapping.js';

/** Aligned with RAW_BATCH_MAX_ITEMS (300) in router/db.ts. */
export const CHUNK_MAX_LIMIT = 300;
export const CHUNK_DEFAULT_LIMIT = 200;

/** Opaque cursor prefix for the Users table (see readUserChunk below). */
const USER_CURSOR_PREFIX = 'users:';

/** Single KV key holding the ordered array of user ids. */
const USER_ID_INDEX_KEY = 'index:users:all';

/**
 * KV prefixes read straight from kv-store.ts:
 *   Comment -> 'comment:'  (listCommentObjectsFromKv / getAllComments)
 *   Counter -> 'counter:'  (getAllCounters)
 *   Users   -> NOT a prefix scan: getAllUsers() reads 'index:users:all'
 *              (an array of ids) and then 'user:<id>' per id.
 */
const KV_LIST_PREFIX: Record<'Comment' | 'Counter', string> = {
  Comment: 'comment:',
  Counter: 'counter:',
};

export class InvalidChunkCursorError extends Error {
  constructor(message = 'Invalid cursor') {
    super(message);
    this.name = 'InvalidChunkCursorError';
  }
}

/** Returns null for an illegal/out-of-range limit so the route can answer 400. */
export function parseChunkLimit(raw: string | undefined): number | null {
  if (raw === undefined || raw === '') return CHUNK_DEFAULT_LIMIT;
  if (!/^\d+$/.test(raw)) return null;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1 || value > CHUNK_MAX_LIMIT) return null;
  return value;
}

export interface ExportChunk {
  rows: Record<string, any>[];
  /** Next cursor, or null when the table is exhausted. */
  cursor: string | null;
  done: boolean;
}

export async function readExportChunk(
  table: ExportTable,
  cursor: string | undefined,
  limit: number,
): Promise<ExportChunk> {
  if (!isExportTable(table)) throw new InvalidChunkCursorError('Invalid table');
  return table === 'Users'
    ? readUserChunk(cursor, limit)
    : readKvListChunk(table, cursor, limit);
}

/**
 * Comment / Counter: one WALINE_KV.list({ prefix, cursor, limit }) and at most
 * `limit` getJson calls. `cursor` is the raw EdgeOne KV list cursor (the same
 * one listCommentObjectsFromKv loops on); an empty/undefined `list.cursor`
 * means the listing is complete -- the boolean completeness flag is NOT used.
 */
async function readKvListChunk(
  table: 'Comment' | 'Counter',
  cursor: string | undefined,
  limit: number,
): Promise<ExportChunk> {
  const prefix = KV_LIST_PREFIX[table];
  const listOpts: { prefix: string; limit: number; cursor?: string } = { prefix, limit };
  if (cursor) listOpts.cursor = cursor;
  const list = await WALINE_KV.list(listOpts);

  const keys = (list?.keys || [])
    .map((key) => listKeyName(key))
    .filter((name) => name.startsWith(prefix) && name !== prefix);

  const raw = await mapWithConcurrencyLimit(keys, KV_READ_CONCURRENCY, (key) => getJson<any>(key));
  const rows: Record<string, any>[] = [];
  for (const row of raw) {
    // getAllComments() drops rows without a finite id; getAllCounters() keeps
    // anything that parses. Mirror that exactly to stay compatible.
    if (!row || (table === 'Comment' && !Number.isFinite(row.id))) continue;
    rows.push(mapExportRow(table, row));
  }

  const next = list?.cursor ? String(list.cursor) : null;
  return { rows, cursor: next, done: !next };
}

/**
 * Users exception: getAllUsers() does NOT enumerate a prefix. It reads the
 * id array 'index:users:all' and fetches 'user:<id>' for each id. To stay
 * exactly equivalent (same rows, same order) this table paginates that array
 * with an opaque numeric offset cursor `users:<offset>` instead of a KV list
 * cursor. Cost: 1 get for the index + <= limit user gets, never a full scan.
 */
async function readUserChunk(
  cursor: string | undefined,
  limit: number,
): Promise<ExportChunk> {
  let offset = 0;
  if (cursor) {
    if (!cursor.startsWith(USER_CURSOR_PREFIX)) {
      throw new InvalidChunkCursorError('Invalid cursor for Users table');
    }
    const parsed = Number(cursor.slice(USER_CURSOR_PREFIX.length));
    if (!/^\d+$/.test(cursor.slice(USER_CURSOR_PREFIX.length)) ||
        !Number.isSafeInteger(parsed) || parsed < 0) {
      throw new InvalidChunkCursorError('Invalid cursor for Users table');
    }
    offset = parsed;
  }

  const ids = await getJson<number[]>(USER_ID_INDEX_KEY);
  const all = Array.isArray(ids) ? ids : [];
  const slice = all.slice(offset, offset + limit);
  const raw = await mapWithConcurrencyLimit(slice, KV_READ_CONCURRENCY, (id) => getUserById(id));
  const rows: Record<string, any>[] = [];
  for (const user of raw) {
    if (!user) continue;
    rows.push(mapExportRow('Users', user));
  }

  const nextOffset = offset + slice.length;
  const done = nextOffset >= all.length;
  return { rows, cursor: done ? null : `${USER_CURSOR_PREFIX}${nextOffset}`, done };
}
