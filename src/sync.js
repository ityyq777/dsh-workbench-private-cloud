// 同步协议 v3：当前状态对比。与共享云端 dsh-workbench-cloud 的 SyncService 行为逐条对齐。
// 单用户模型：所有表不带 user_id，只有一份「主人」数据。
// 没有变更日志、没有游标、没有表版本：客户端拉行摘要自行比对，服务端只按 updated_at 做 LWW 合并。
import { ApiError, badRequest } from "./http.js";
import { canonical, newId } from "./util.js";

export const PROTOCOL = 3;
const TABLE_RE = /^[a-z][a-z0-9_]{1,63}$/;
const MAX_PUSH_ITEMS = 500;
const MAX_PAYLOAD_BYTES = 1024 * 1024;
const MAX_SUMMARY_LIMIT = 5000;
const DEFAULT_SUMMARY_LIMIT = 2000;
const MAX_ROW_IDS = 500;
const MAX_FULL_ROWS = 50000;
const MAX_FULL_BYTES = 16 * 1024 * 1024;

function assertTable(table) {
  if (typeof table !== "string" || !TABLE_RE.test(table)) {
    throw badRequest("invalid_table", "table_name 不合法");
  }
  return table;
}

function textOf(body, field) {
  const value = body?.[field];
  if (typeof value === "string" && value.trim()) return value.trim();
  return null;
}

function intOf(body, field) {
  const value = body?.[field];
  if (typeof value !== "number" || !Number.isInteger(value)) return null;
  return value;
}

function parsePayload(row) {
  if (!row) return null;
  try {
    return JSON.parse(row.payload);
  } catch {
    return null;
  }
}

export function createSync({ db, config, now = () => Date.now(), applyFileRef = () => {} }) {
  const ttlMs = Math.max(10_000, Math.min(config.sessionTtlMs, 600_000));

  function session() {
    return db.prepare("SELECT session_id, device_id, expires_at FROM sync_sessions WHERE id=1").get();
  }

  /** 校验会话有效期；不合法统一 401 session_*，让宿主重新 open。 */
  function touch(sessionId) {
    const cur = session();
    if (!cur || cur.session_id !== sessionId) throw new ApiError(401, "session_not_found", "同步会话不存在或已过期");
    if (Number(cur.expires_at) <= now()) {
      db.prepare("DELETE FROM sync_sessions WHERE id=1").run();
      throw new ApiError(401, "session_expired", "同步会话已过期");
    }
    return cur;
  }

  /**
   * 会话即设备身份：device_id 由 open 写进会话，后续请求只认 session_id。
   * 宿主协议不带 device_id，若客户端显式传了就必须与会话一致。
   */
  function requireSessionBody(body) {
    const sessionId = textOf(body, "session_id");
    if (!sessionId) throw badRequest("invalid_session", "session_id 必填");
    const cur = touch(sessionId);
    const claimed = textOf(body, "device_id");
    if (claimed && claimed !== cur.device_id) {
      throw new ApiError(401, "session_device_mismatch", "同步会话不属于当前设备");
    }
    return { sessionId, deviceId: cur.device_id };
  }

  /** 打开同步会话；同设备允许重开，换设备则返回 409 sync_locked。 */
  function open(body) {
    if (Number(body.protocol) !== PROTOCOL) throw new ApiError(426, "protocol_required", "需要协议 v" + PROTOCOL);
    const deviceId = textOf(body, "device_id");
    if (!deviceId || deviceId.length > 200) throw badRequest("invalid_device", "device_id 必填且不超过 200 字符");
    const deviceName = textOf(body, "device_name");
    const ts = now();
    db.exec("BEGIN IMMEDIATE");
    try {
      db.prepare("DELETE FROM sync_sessions WHERE expires_at<=?").run(ts);
      const cur = session();
      if (cur && cur.device_id !== deviceId) {
        throw new ApiError(409, "sync_locked", "另一个设备正在同步", {
          retry_after_ms: Math.max(1, Number(cur.expires_at) - ts),
        });
      }
      db.prepare("DELETE FROM sync_sessions WHERE id=1").run();
      const sessionId = newId();
      const expiresAt = ts + ttlMs;
      db.prepare("INSERT INTO sync_sessions(id, session_id, device_id, opened_at, expires_at) VALUES(1,?,?,?,?)")
        .run(sessionId, deviceId, ts, expiresAt);
      db.prepare(
        "INSERT INTO devices(id,name,last_sync_at,cursors) VALUES(?,?,NULL,'{}') " +
          "ON CONFLICT(id) DO UPDATE SET name=COALESCE(excluded.name, devices.name)",
      ).run(deviceId, deviceName);
      db.exec("COMMIT");
      return { ok: true, session_id: sessionId, server_time: ts, expires_at: expiresAt };
    } catch (e) {
      try {
        db.exec("ROLLBACK");
      } catch {
        /* 事务已结束 */
      }
      throw e;
    }
  }

  /**
   * 行摘要：只回 (id, deleted, updated_at)，供客户端与本地摘要逐行比对。
   * 按 row_id 升序做游标分页（after 为上一页最后一行的 id），不用 offset，翻页期间新增行不会漏。
   */
  function summary(body) {
    requireSessionBody(body);
    const table = assertTable(textOf(body, "table"));
    const after = textOf(body, "after");
    const rawLimit = intOf(body, "limit");
    const limit = rawLimit === null ? DEFAULT_SUMMARY_LIMIT : Math.min(Math.max(rawLimit, 1), MAX_SUMMARY_LIMIT);
    const rows = after
      ? db
          .prepare("SELECT row_id, deleted, updated_at FROM row_states WHERE table_name=? AND row_id>? ORDER BY row_id ASC LIMIT ?")
          .all(table, after, limit + 1)
      : db
          .prepare("SELECT row_id, deleted, updated_at FROM row_states WHERE table_name=? ORDER BY row_id ASC LIMIT ?")
          .all(table, limit + 1);
    const hasMore = rows.length > limit;
    const page = hasMore ? rows.slice(0, limit) : rows;
    return {
      ok: true,
      table,
      rows: page.map((row) => ({ id: row.row_id, deleted: Number(row.deleted) === 1, updated_at: Number(row.updated_at) })),
      next: page.length ? page[page.length - 1].row_id : null,
      has_more: hasMore,
      count: page.length,
      server_time: now(),
    };
  }

  /** 按 id 批量取完整 payload；缺失的 id 直接省略。 */
  function rows(body) {
    requireSessionBody(body);
    const table = assertTable(textOf(body, "table"));
    const ids = body.ids;
    if (!Array.isArray(ids) || ids.length === 0) throw badRequest("invalid_ids", "ids 必须是非空数组");
    if (ids.length > MAX_ROW_IDS) throw new ApiError(413, "too_many_ids", "单批 id 过多");
    const out = [];
    const stmt = db.prepare("SELECT payload FROM row_states WHERE table_name=? AND row_id=?");
    for (const raw of ids) {
      const id = typeof raw === "string" ? raw : "";
      if (!id) continue;
      const payload = parsePayload(stmt.get(table, id));
      if (payload) out.push(payload);
    }
    return { ok: true, table, rows: out, server_time: now() };
  }

  /**
   * 推送本地较新的行：按 updated_at 做 LWW。
   * 幂等——同一行重复推不会写脏数据，所以不需要 client_seq 去重。
   */
  function push(body) {
    requireSessionBody(body);
    const changes = body.changes;
    if (!Array.isArray(changes)) throw badRequest("invalid_changes", "changes 必须是数组");
    if (changes.length > MAX_PUSH_ITEMS) throw new ApiError(413, "too_many_changes", "单批变更过多");

    const results = [];
    const accepted = [];
    const selectCurrent = db.prepare("SELECT payload, updated_at FROM row_states WHERE table_name=? AND row_id=?");
    for (const raw of changes) {
      const item = raw && typeof raw === "object" ? raw : {};
      const table = typeof item.table_name === "string" ? item.table_name : null;
      const rowId = typeof item.row_id === "string" ? item.row_id : null;
      const op = typeof item.op === "string" ? item.op : null;
      const updatedAt = intOf(item, "updated_at");
      const payload = item.payload;
      const reject = (message) =>
        results.push({ table_name: table, row_id: rowId, status: "invalid", error: message, current: null });

      if (!table || !TABLE_RE.test(table)) {
        reject("table_name 不合法");
        continue;
      }
      if (!rowId || !rowId.trim() || rowId.length > 200) {
        reject("row_id 不合法");
        continue;
      }
      if (op !== "upsert" && op !== "delete") {
        reject("op 只能是 upsert 或 delete");
        continue;
      }
      if (updatedAt === null) {
        reject("updated_at 不合法");
        continue;
      }
      if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
        reject("payload 必须是对象");
        continue;
      }
      if (String(payload.id) !== rowId) {
        reject("payload.id 必须等于 row_id");
        continue;
      }
      const payloadUpdatedAt = intOf(payload, "updated_at");
      if (payloadUpdatedAt === null || payloadUpdatedAt !== updatedAt) {
        reject("payload.updated_at 必须等于 updated_at");
        continue;
      }
      let canonicalPayload;
      try {
        canonicalPayload = canonical(payload);
      } catch (e) {
        reject(String(e?.message || e));
        continue;
      }
      if (Buffer.byteLength(canonicalPayload, "utf8") > MAX_PAYLOAD_BYTES) {
        reject("payload 过大");
        continue;
      }

      const currentRow = selectCurrent.get(table, rowId);
      if (currentRow) {
        const curUpdated = Number(currentRow.updated_at);
        if (curUpdated > updatedAt) {
          results.push({ table_name: table, row_id: rowId, status: "stale", current: parsePayload(currentRow) });
          continue;
        }
        if (curUpdated === updatedAt && canonicalPayload === currentRow.payload) {
          results.push({ table_name: table, row_id: rowId, status: "equal", current: parsePayload(currentRow) });
          continue;
        }
        // 同一 updated_at 但内容不同：两份副本属于同一次逻辑写入，云端这份可能缺列
        // （历史上由旧版本、半行 payload 写入）。保留缺列的那份会让宿主每轮都判一次冲突，
        // 所以这里按「以本次推送为准」覆盖，收敛到更完整的一行；时间戳仍是唯一权威。
        if (curUpdated === updatedAt) {
          accepted.push({ table, rowId, op, payload, canonicalPayload, updatedAt });
          results.push({ table_name: table, row_id: rowId, status: "accepted", current: null });
          continue;
        }
      }
      accepted.push({ table, rowId, op, payload, canonicalPayload, updatedAt });
      results.push({ table_name: table, row_id: rowId, status: "accepted", current: null });
    }

    db.exec("BEGIN IMMEDIATE");
    try {
      const upsert = db.prepare(
        "INSERT INTO row_states(table_name,row_id,payload,deleted,updated_at) VALUES(?,?,?,?,?) " +
          "ON CONFLICT(table_name,row_id) DO UPDATE SET payload=excluded.payload, deleted=excluded.deleted, updated_at=excluded.updated_at",
      );
      for (const item of accepted) {
        const deleted = item.payload.deleted_at !== undefined && item.payload.deleted_at !== null;
        upsert.run(item.table, item.rowId, item.canonicalPayload, deleted ? 1 : 0, item.updatedAt);
        applyFileRef(item.table, item.op, item.payload, item.updatedAt);
      }
      db.exec("COMMIT");
    } catch (e) {
      try {
        db.exec("ROLLBACK");
      } catch {
        /* ignore */
      }
      throw e;
    }
    return { ok: true, accepted: accepted.length, results, server_time: now() };
  }

  /** 整表覆盖（树形表用）：事务内清空该表再批量插入，没有版本校验。 */
  function full(body) {
    requireSessionBody(body);
    const table = assertTable(textOf(body, "table"));
    const inputs = body.rows;
    if (!Array.isArray(inputs)) throw badRequest("invalid_rows", "rows 必须是数组");
    if (inputs.length > MAX_FULL_ROWS) throw new ApiError(413, "too_many_rows", "行数超过上限");
    const prepared = [];
    const seen = new Set();
    let bytes = 0;
    for (const raw of inputs) {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw badRequest("invalid_row", "每一行都必须是对象");
      const rowId = String(raw.id ?? "").trim();
      if (!rowId) throw badRequest("invalid_row", "行缺少 id");
      if (seen.has(rowId)) throw badRequest("duplicate_row", "行 id 重复：" + rowId);
      seen.add(rowId);
      const updatedAt = Number(raw.updated_at);
      if (!Number.isInteger(updatedAt)) throw badRequest("invalid_row", "行缺少 updated_at：" + rowId);
      const canonicalPayload = canonical(raw);
      bytes += Buffer.byteLength(canonicalPayload, "utf8");
      if (bytes > MAX_FULL_BYTES) throw new ApiError(413, "payload_too_large", "整表数据超过上限");
      prepared.push({ rowId, canonicalPayload, updatedAt, deleted: raw.deleted_at !== undefined && raw.deleted_at !== null });
    }

    db.exec("BEGIN IMMEDIATE");
    try {
      db.prepare("DELETE FROM row_states WHERE table_name=?").run(table);
      const insert = db.prepare("INSERT INTO row_states(table_name,row_id,payload,deleted,updated_at) VALUES(?,?,?,?,?)");
      for (const item of prepared) {
        insert.run(table, item.rowId, item.canonicalPayload, item.deleted ? 1 : 0, item.updatedAt);
        applyFileRef(table, "upsert", JSON.parse(item.canonicalPayload), item.updatedAt);
      }
      db.exec("COMMIT");
    } catch (e) {
      try {
        db.exec("ROLLBACK");
      } catch {
        /* ignore */
      }
      throw e;
    }
    return { ok: true, table, count: prepared.length, server_time: now() };
  }

  /** 关闭会话：删除会话记录，成功时记下设备最后同步时间。 */
  function close(body) {
    const sessionId = textOf(body, "session_id");
    if (!sessionId) throw badRequest("invalid_session", "session_id 必填");
    const cur = db.prepare("SELECT device_id, session_id FROM sync_sessions WHERE id=1").get();
    db.exec("BEGIN IMMEDIATE");
    try {
      db.prepare("DELETE FROM sync_sessions WHERE session_id=?").run(sessionId);
      if (cur && cur.session_id === sessionId && body.success === true) {
        db.prepare("UPDATE devices SET last_sync_at=? WHERE id=?").run(now(), cur.device_id);
      }
      db.exec("COMMIT");
    } catch (e) {
      try {
        db.exec("ROLLBACK");
      } catch {
        /* ignore */
      }
      throw e;
    }
    return { ok: true };
  }

  return { open, summary, rows, push, full, close };
}
