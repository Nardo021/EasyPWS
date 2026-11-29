import assert from "node:assert/strict";
import test from "node:test";
import {
  createDeletionBook,
  inspectDelete,
  parseRemovalResponse,
  runDelete,
  startDelete,
  type RemovalClient,
  type RemovalVerdict,
} from "./deletion";

const ITEM = "item-1";

function client(
  remove: RemovalClient<{ watchlistItemId: string }>["remove"],
  list: RemovalClient<{ watchlistItemId: string }>["list"],
): RemovalClient<{ watchlistItemId: string }> {
  return { remove, list };
}

test("only an object with ok true counts as deletion success", () => {
  assert.deepEqual(parseRemovalResponse(200, JSON.stringify({ ok: true })), { kind: "deleted" });
  assert.deepEqual(parseRemovalResponse(200, JSON.stringify({ ok: true, extra: 1 })), { kind: "deleted" });
  for (const body of ["{}", "null", JSON.stringify({ ok: false }), JSON.stringify({ ok: "true" }), "[]", "true"]) {
    assert.deepEqual(parseRemovalResponse(200, body), { kind: "ambiguous", status: 200 });
  }
  assert.deepEqual(parseRemovalResponse(204, ""), { kind: "ambiguous", status: 204 });
  assert.deepEqual(parseRemovalResponse(200, "{"), { kind: "ambiguous", status: 200 });
  assert.deepEqual(
    parseRemovalResponse(500, JSON.stringify({ ok: true, message: "本地服务暂时失败" })),
    { kind: "ambiguous", status: 500 },
  );
  assert.deepEqual(
    parseRemovalResponse(404, JSON.stringify({ message: "收藏里没有这个商品" })),
    { kind: "definite", status: 404, message: "收藏里没有这个商品" },
  );
});

test("a validated deletion does not read the list or send another delete", async () => {
  let removes = 0;
  const result = await runDelete(createDeletionBook(), client(async () => {
    removes += 1;
    return parseRemovalResponse(200, JSON.stringify({ ok: true }));
  }, async () => {
    throw new Error("success must not read back");
  }), ITEM);
  assert.equal(result.outcome, "deleted");
  assert.equal(result.message, "已删除。");
  assert.equal(removes, 1);
});

test("a definite 404 keeps its message and does not lock or read back", async () => {
  let removes = 0;
  const book = createDeletionBook();
  const result = await runDelete(book, client(async () => {
    removes += 1;
    return parseRemovalResponse(404, JSON.stringify({ message: "收藏里没有这个商品" }));
  }, async () => {
    throw new Error("definite failure must not read back");
  }), ITEM);
  assert.deepEqual(result, { outcome: "definite", status: 404, message: "收藏里没有这个商品" });
  assert.equal(book.locks[ITEM], undefined);
  assert.equal(removes, 1);
});

test("a lost response is reconciled from the watchlist and never retried", async () => {
  let removes = 0;
  const book = createDeletionBook();
  const lost = client(async () => {
    removes += 1;
    throw new Error("socket closed");
  }, async () => []);
  const result = await runDelete(book, lost, ITEM);
  assert.equal(result.outcome, "absent");
  if (result.outcome !== "absent") {
    return;
  }
  assert.match(result.message, /删除结果不确定/);
  assert.match(result.message, /收藏里已经没有这件商品/);
  assert.equal(result.message.includes("已删除"), false);
  assert.equal(removes, 1);
  const before = JSON.stringify(book.locks);
  const reopened = inspectDelete(book, ITEM);
  assert.equal(reopened.confirmable, false);
  assert.equal(reopened.phase, "absent");
  assert.equal(JSON.stringify(book.locks), before);
  const again = startDelete(book, lost, ITEM);
  assert.equal(again.started, false);
  assert.equal((await again.result).outcome, "ignored");
  assert.equal(removes, 1);
});

test("failed readback keeps the same item locked", async () => {
  let removes = 0;
  const book = createDeletionBook();
  const failing = client(async () => {
    removes += 1;
    return parseRemovalResponse(200, "");
  }, async () => {
    throw new Error("list failed");
  });
  const result = await runDelete(book, failing, ITEM);
  assert.equal(result.outcome, "locked");
  if (result.outcome !== "locked") {
    return;
  }
  assert.equal(result.status, 200);
  assert.match(result.message, /HTTP 200/);
  assert.match(result.message, /收藏没有核对上/);
  const before = JSON.stringify(book.locks);
  assert.equal(inspectDelete(book, ITEM).confirmable, false);
  assert.equal(JSON.stringify(book.locks), before);
  assert.equal(startDelete(book, failing, ITEM).started, false);
  assert.equal(removes, 1);
});

test("JSON 500 and invalid 2xx stay present until a fresh confirmation", async () => {
  let removes = 0;
  const responses: RemovalVerdict[] = [
    parseRemovalResponse(500, JSON.stringify({ message: "本地服务暂时失败" })),
    parseRemovalResponse(200, "null"),
    parseRemovalResponse(200, JSON.stringify({ ok: true })),
  ];
  const book = createDeletionBook();
  const api = client(async () => {
    removes += 1;
    const next = responses.shift();
    if (!next) {
      throw new Error("unexpected delete");
    }
    return next;
  }, async () => [{ watchlistItemId: ITEM }]);

  const first = await runDelete(book, api, ITEM);
  assert.equal(first.outcome, "present");
  if (first.outcome !== "present") {
    return;
  }
  assert.equal(first.message.includes("本地服务暂时失败"), false);
  assert.match(first.message, /HTTP 500/);
  assert.match(first.message, /还在收藏里/);
  assert.match(first.message, /重新确认/);
  assert.equal(removes, 1);
  assert.equal(inspectDelete(book, ITEM).confirmable, true);

  const second = await runDelete(book, api, ITEM);
  assert.equal(second.outcome, "present");
  if (second.outcome !== "present") {
    return;
  }
  assert.match(second.message, /HTTP 200/);
  assert.equal(removes, 2);

  const third = await runDelete(book, api, ITEM);
  assert.equal(third.outcome, "deleted");
  assert.equal(third.message, "已删除。");
  assert.equal(removes, 3);
});

test("a second click or a reopened dialog does not send another DELETE", async () => {
  let removes = 0;
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const book = createDeletionBook();
  const api = client(async () => {
    removes += 1;
    await gate;
    return parseRemovalResponse(500, JSON.stringify({ message: "本地服务暂时失败" }));
  }, async () => {
    throw new Error("read failed");
  });
  const first = startDelete(book, api, ITEM);
  const second = startDelete(book, api, ITEM);
  assert.equal(first.started, true);
  assert.equal(second.started, false);
  const reopened = inspectDelete(book, ITEM);
  assert.equal(reopened.confirmable, false);
  assert.equal(reopened.phase, "inflight");
  const third = startDelete(book, api, ITEM);
  assert.equal(third.started, false);
  release();
  const done = await first.result;
  assert.equal(done.outcome, "locked");
  assert.equal((await second.result).outcome, "ignored");
  assert.equal((await third.result).outcome, "ignored");
  assert.equal(startDelete(book, api, ITEM).started, false);
  assert.equal(removes, 1);
});
