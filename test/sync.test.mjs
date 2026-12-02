// 同步协议 v3 行为测试：会话、行摘要分页、按 id 取行、LWW 推送、整表覆盖。
// 每个用例独立启动服务实例，避免上一用例遗留的同步会话影响下一个用例。
import assert from "node:assert/strict";
import { test } from "node:test";
import { call, openSession, startServer } from "./helper.mjs";

async function withApp(fn) {
  const app = await startServer();
  try {
    await fn(app);
  } finally {
    await app.close();
  }
}

function change(table, rowId, updatedAt, extra = {}) {
  return {
    table_name: table,
    row_id: rowId,
    op: extra.op ?? "upsert",
    updated_at: updatedAt,
    payload: { id: rowId, updated_at: updatedAt, ...(extra.payload ?? {}) },
  };
}

test("协议版本不是 3 返回 426", async () => {
  await withApp(async (app) => {
    const res = await call(app.base, "POST", "/v1/sync/open", { body: { protocol: 2, device_id: "device-a" } });
    assert.equal(res.status, 426);
    assert.equal(res.json.code, "protocol_required");
  });
});

test("device_id 缺失返回 400，open 回执不再带 tables 与 data_epoch", async () => {
  await withApp(async (app) => {
    const bad = await call(app.base, "POST", "/v1/sync/open", { body: { protocol: 3, device_id: "  " } });
    assert.equal(bad.status, 400);
    assert.equal(bad.json.code, "invalid_device");
    const ok = await call(app.base, "POST", "/v1/sync/open", { body: { protocol: 3, device_id: "shape-a" } });
    assert.equal(ok.status, 200);
    assert.ok(ok.json.session_id);
    assert.equal("tables" in ok.json, false);
    assert.equal("data_epoch" in ok.json, false);
    assert.ok(ok.json.expires_at > ok.json.server_time);
  });
});

test("另一台设备并发同步返回 409 sync_locked", async () => {
  await withApp(async (app) => {
    const first = await openSession(app.base, "lock-a");
    const blocked = await call(app.base, "POST", "/v1/sync/open", { body: { protocol: 3, device_id: "lock-b" } });
    assert.equal(blocked.status, 409);
    assert.equal(blocked.json.code, "sync_locked");
    assert.ok(blocked.json.retry_after_ms > 0);
    await call(app.base, "POST", "/v1/sync/close", { body: { session_id: first.session_id, success: false } });
    const again = await openSession(app.base, "lock-b");
    assert.ok(again.session_id);
  });
});

test("未知会话与过期会话都返回 401，宿主据此重新 open", async () => {
  await withApp(async (app) => {
    const unknown = await call(app.base, "POST", "/v1/sync/summary", { body: { session_id: "nope", table: "note" } });
    assert.equal(unknown.status, 401);
    assert.equal(unknown.json.code, "session_not_found");

    const session = await openSession(app.base, "exp-a");
    app.db.prepare("UPDATE sync_sessions SET expires_at=? WHERE id=1").run(Date.now() - 1000);
    const expired = await call(app.base, "POST", "/v1/sync/summary", { body: { session_id: session.session_id, table: "note" } });
    assert.equal(expired.status, 401);
    assert.equal(expired.json.code, "session_expired");
  });
});

test("summary 按 row_id 游标分页，只回摘要不回 payload", async () => {
  await withApp(async (app) => {
    const session = await openSession(app.base, "sum-a");
    const sid = session.session_id;
    await call(app.base, "POST", "/v1/sync/push", {
      body: { session_id: sid, changes: [change("note", "a1", 1000), change("note", "a2", 1100, { payload: { deleted_at: 1100 } }), change("note", "a3", 1200), change("other", "x1", 1300)] },
    });

    const page1 = await call(app.base, "POST", "/v1/sync/summary", { body: { session_id: sid, table: "note", limit: 2 } });
    assert.equal(page1.status, 200);
    assert.equal(page1.json.count, 2);
    assert.equal(page1.json.has_more, true);
    assert.equal(page1.json.next, "a2");
    assert.deepEqual(page1.json.rows.map((r) => r.id), ["a1", "a2"]);
    assert.equal(page1.json.rows[1].deleted, true);
    assert.equal("payload" in page1.json.rows[0], false);

    const page2 = await call(app.base, "POST", "/v1/sync/summary", { body: { session_id: sid, table: "note", after: page1.json.next, limit: 2 } });
    assert.deepEqual(page2.json.rows.map((r) => r.id), ["a3"]);
    assert.equal(page2.json.has_more, false);
    assert.equal(page2.json.next, "a3");

    const other = await call(app.base, "POST", "/v1/sync/summary", { body: { session_id: sid, table: "other" } });
    assert.deepEqual(other.json.rows.map((r) => r.id), ["x1"]);
  });
});

test("rows 按 id 批量取完整行，缺失的 id 直接省略", async () => {
  await withApp(async (app) => {
    const session = await openSession(app.base, "rows-a");
    const sid = session.session_id;
    await call(app.base, "POST", "/v1/sync/push", {
      body: { session_id: sid, changes: [change("note", "r1", 1000, { payload: { title: "甲" } }), change("note", "r2", 1000, { payload: { title: "乙" } })] },
    });
    const got = await call(app.base, "POST", "/v1/sync/rows", { body: { session_id: sid, table: "note", ids: ["r2", "missing", "r1"] } });
    assert.equal(got.status, 200);
    assert.deepEqual(got.json.rows.map((r) => r.title), ["乙", "甲"]);
    const bad = await call(app.base, "POST", "/v1/sync/rows", { body: { session_id: sid, table: "note", ids: [] } });
    assert.equal(bad.status, 400);
    assert.equal(bad.json.code, "invalid_ids");
  });
});

test("push 按 updated_at 做 LWW：accepted / stale / equal / invalid", async () => {
  await withApp(async (app) => {
    const session = await openSession(app.base, "push-a");
    const sid = session.session_id;
    const push = (changes) => call(app.base, "POST", "/v1/sync/push", { body: { session_id: sid, changes } });

    const first = await push([change("note", "n1", 1000, { payload: { title: "第一条" } })]);
    assert.equal(first.status, 200);
    assert.equal(first.json.results[0].status, "accepted");
    assert.equal(first.json.accepted, 1);

    const same = await push([change("note", "n1", 1000, { payload: { title: "第一条" } })]);
    assert.equal(same.json.results[0].status, "equal");

    const stale = await push([change("note", "n1", 500, { payload: { title: "旧" } })]);
    assert.equal(stale.json.results[0].status, "stale");
    assert.equal(stale.json.results[0].current.title, "第一条");

    const sameTimeDifferent = await push([change("note", "n1", 1000, { payload: { title: "改过" } })]);
    assert.equal(sameTimeDifferent.json.results[0].status, "stale");
    assert.equal(sameTimeDifferent.json.results[0].current.title, "第一条");

    const newer = await push([change("note", "n1", 2000, { payload: { title: "第二条" } })]);
    assert.equal(newer.json.results[0].status, "accepted");
    const got = await call(app.base, "POST", "/v1/sync/rows", { body: { session_id: sid, table: "note", ids: ["n1"] } });
    assert.equal(got.json.rows[0].title, "第二条");

    const invalid = await push([
      { table_name: "note", row_id: "n2", op: "upsert", updated_at: 1000, payload: { id: "别的 id", updated_at: 1000 } },
      { table_name: "note", row_id: "n3", op: "remove", updated_at: 1000, payload: { id: "n3", updated_at: 1000 } },
      { table_name: "BAD TABLE", row_id: "n4", op: "upsert", updated_at: 1000, payload: { id: "n4", updated_at: 1000 } },
    ]);
    assert.equal(invalid.json.results.every((r) => r.status === "invalid"), true);
    assert.equal(invalid.json.accepted, 0);
  });
});

test("push 重推同一行是幂等的：重复推不会写坏数据", async () => {
  await withApp(async (app) => {
    const session = await openSession(app.base, "idem-a");
    const sid = session.session_id;
    for (let i = 0; i < 3; i += 1) {
      const res = await call(app.base, "POST", "/v1/sync/push", { body: { session_id: sid, changes: [change("note", "same", 3000, { payload: { title: "同一行" } })] } });
      assert.equal(res.json.results[0].status, i === 0 ? "accepted" : "equal");
    }
    const summary = await call(app.base, "POST", "/v1/sync/summary", { body: { session_id: sid, table: "note" } });
    assert.equal(summary.json.count, 1);
  });
});

test("full 无版本校验，整体替换该表；close 记录设备最后同步时间", async () => {
  await withApp(async (app) => {
    const session = await openSession(app.base, "full-a");
    const sid = session.session_id;
    await call(app.base, "POST", "/v1/sync/push", { body: { session_id: sid, changes: [change("node", "old", 1000)] } });

    const filled = await call(app.base, "POST", "/v1/sync/full", {
      body: {
        session_id: sid,
        table: "node",
        rows: [
          { id: "k1", updated_at: 2000, sort: 1 },
          { id: "k2", updated_at: 2001, sort: 2, deleted_at: 2001 },
        ],
      },
    });
    assert.equal(filled.status, 200);
    assert.equal(filled.json.count, 2);

    const summary = await call(app.base, "POST", "/v1/sync/summary", { body: { session_id: sid, table: "node" } });
    assert.deepEqual(summary.json.rows.map((r) => r.id), ["k1", "k2"]);
    assert.equal(summary.json.rows[1].deleted, true);
    assert.equal(summary.json.rows[0].deleted, false);

    const dup = await call(app.base, "POST", "/v1/sync/full", {
      body: { session_id: sid, table: "node", rows: [{ id: "k1", updated_at: 1 }, { id: "k1", updated_at: 2 }] },
    });
    assert.equal(dup.status, 400);
    assert.equal(dup.json.code, "duplicate_row");

    const closed = await call(app.base, "POST", "/v1/sync/close", { body: { session_id: sid, success: true } });
    assert.equal(closed.status, 200);
    const me = await call(app.base, "GET", "/v1/me");
    assert.ok(me.json.devices.some((d) => d.id === "full-a" && d.last_sync_at !== null));
  });
});
