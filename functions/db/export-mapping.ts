/**
 * Shared Waline export row shape.
 *
 * GET /api/db (the @waline/admin migration contract) and GET /api/db/chunk
 * must emit byte-for-byte identical rows. Keeping a single mapper here avoids
 * the two implementations drifting apart (a drift would silently break the
 * official Waline import into MySQL/CDB).
 */

export const EXPORT_TABLES = ['Comment', 'Counter', 'Users'] as const;
export type ExportTable = (typeof EXPORT_TABLES)[number];

export function isExportTable(value: unknown): value is ExportTable {
  return typeof value === 'string' && (EXPORT_TABLES as readonly string[]).includes(value);
}

/** Field order here is the historical GET /api/db order; do not reorder. */
export const EXPORT_ROW_FIELDS: Record<ExportTable, readonly string[]> = {
  Comment: [
    'user_id', 'comment', 'orig', 'insertedAt', 'ip', 'link', 'mail', 'nick',
    'pid', 'rid', 'sticky', 'status', 'like', 'ua', 'url', 'createdAt', 'updatedAt', 'objectId',
  ],
  Counter: [
    'time', 'reaction0', 'reaction1', 'reaction2', 'reaction3', 'reaction4',
    'reaction5', 'reaction6', 'reaction7', 'reaction8', 'url', 'createdAt', 'updatedAt', 'objectId',
  ],
  Users: [
    'display_name', 'email', 'password', 'type', 'label', 'url', 'avatar', 'github',
    'twitter', 'facebook', 'google', 'weibo', 'qq', '2fa', 'createdAt', 'updatedAt', 'objectId',
  ],
};

function mapCommentExportRow(row: any): Record<string, any> {
  return {
    user_id: row.user_id ?? null,
    comment: row.comment ?? '',
    orig: row.orig || row.comment || '',
    insertedAt: row.insertedAt ?? '',
    ip: row.ip ?? '',
    link: row.link ?? '',
    mail: row.mail ?? '',
    nick: row.nick ?? '',
    pid: row.pid ?? null,
    rid: row.rid ?? null,
    sticky: row.sticky ?? null,
    status: row.status ?? 'approved',
    like: row.like ?? null,
    ua: row.ua ?? '',
    url: row.url ?? '',
    createdAt: row.createdAt ?? '',
    updatedAt: row.updatedAt ?? '',
    objectId: row.id,
  };
}

function mapCounterExportRow(row: any): Record<string, any> {
  return {
    time: row.time ?? 0,
    reaction0: row.reaction0 ?? 0,
    reaction1: row.reaction1 ?? 0,
    reaction2: row.reaction2 ?? 0,
    reaction3: row.reaction3 ?? 0,
    reaction4: row.reaction4 ?? 0,
    reaction5: row.reaction5 ?? 0,
    reaction6: row.reaction6 ?? 0,
    reaction7: row.reaction7 ?? 0,
    reaction8: row.reaction8 ?? 0,
    url: row.url ?? '',
    createdAt: row.createdAt ?? '',
    updatedAt: row.updatedAt ?? '',
    objectId: row.id,
  };
}

function mapUserExportRow(row: any): Record<string, any> {
  return {
    display_name: row.display_name ?? '',
    email: row.email ?? '',
    password: row.password ?? '',
    type: row.type ?? 'guest',
    label: row.label ?? '',
    url: row.url ?? '',
    avatar: row.avatar || null,
    github: row.github || null,
    twitter: row.twitter || null,
    facebook: row.facebook || null,
    google: row.google || null,
    weibo: row.weibo || null,
    qq: row.qq || null,
    '2fa': row['2fa'] || null,
    createdAt: row.createdAt ?? '',
    updatedAt: row.updatedAt ?? '',
    objectId: row.id,
  };
}

export function mapExportRow(table: ExportTable, row: any): Record<string, any> {
  if (table === 'Comment') return mapCommentExportRow(row);
  if (table === 'Counter') return mapCounterExportRow(row);
  return mapUserExportRow(row);
}
