// 概览统计：给浏览器页面和 /v1/stats 接口提供同一份只读快照。
// 协议 v3 没有变更日志与表版本，只统计「每张表当前多少行、多少已删、最后更新时间」。
export function buildStats({ db, config, files, startedAt, version }) {
  const one = (sql, ...args) => db.prepare(sql).all(...args);

  const devices = one(
    "SELECT id, name, last_sync_at FROM devices ORDER BY last_sync_at DESC NULLS LAST, id ASC",
  ).map((row) => ({
    id: row.id,
    name: row.name ?? null,
    last_sync_at: row.last_sync_at === null ? null : Number(row.last_sync_at),
  }));

  const tableRows = one(
    "SELECT table_name, COUNT(*) AS rows, SUM(CASE WHEN deleted = 1 THEN 1 ELSE 0 END) AS deleted, MAX(updated_at) AS updated_at FROM row_states GROUP BY table_name",
  );
  const tables = tableRows
    .map((row) => ({
      table: row.table_name,
      rows: Number(row.rows ?? 0),
      deleted: Number(row.deleted ?? 0),
      updated_at: row.updated_at === null ? null : Number(row.updated_at),
    }))
    .sort((a, b) => a.table.localeCompare(b.table));

  const totals = tables.reduce(
    (acc, t) => ({ rows: acc.rows + t.rows, deleted: acc.deleted + t.deleted }),
    { rows: 0, deleted: 0 },
  );

  const session = db.prepare("SELECT session_id, device_id, opened_at, expires_at FROM sync_sessions WHERE id = 1").get();
  const blobs = db.prepare("SELECT COUNT(*) AS n FROM blobs WHERE state = 'ready'").get();
  const refs = db.prepare("SELECT COUNT(*) AS n FROM blob_refs WHERE deleted = 0").get();

  return {
    ok: true,
    server: {
      name: config.serverName,
      version,
      protocol: 3,
      started_at: startedAt,
      uptime_s: Math.max(0, Math.round((Date.now() - startedAt) / 1000)),
      server_time: Date.now(),
    },
    usage: {
      ...files.quota(),
      max_file_bytes: config.maxFileBytes,
      blob_count: Number(blobs.n ?? 0),
      file_refs: Number(refs.n ?? 0),
    },
    devices,
    tables,
    totals,
    session: session
      ? {
          device_id: session.device_id,
          opened_at: Number(session.opened_at),
          expires_at: Number(session.expires_at),
          active: Number(session.expires_at) > Date.now(),
        }
      : null,
  };
}
