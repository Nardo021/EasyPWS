import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { access, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { SOURCE_CURRENT_WINDOW_MS } from "@easypws/adapters";
import type { Env } from "./catalogue.js";
import { sydneyDay } from "./monitor.js";
import { balancedHtml } from "./present.js";
import { runPriceQuery, TELEGRAM_QUERY_BUDGET } from "./query.js";

const require = createRequire(import.meta.url);
const { getPlatformProxy, createTestHarness } = require("wrangler") as {
  getPlatformProxy: (options: {
    configPath: string;
    persist: { path: string };
  }) => Promise<{ env: { DB: D1Database }; dispose: () => Promise<void> }>;
  createTestHarness: (options: {
    root?: string;
    workers: Array<{ config: Record<string, unknown> }>;
  }) => {
    listen(): Promise<unknown>;
    close(): Promise<void>;
    getWorker(name?: string): {
      fetch(input: string, init?: RequestInit): Promise<Response>;
      getEnv(): Promise<Record<string, unknown>>;
      applyD1Migrations(binding: string): Promise<void>;
    };
  };
};

const here = dirname(fileURLToPath(import.meta.url));
const liteRoot = resolve(here, "..");
const repoRoot = resolve(here, "../../..");
const telegramRoot = resolve(here, "../../telegram");
const migrations = ["0001_watch.sql", "0002_monitor.sql", "0003_alert_outbox.sql", "0004_alert_consistency.sql", "0005_telegram_queries.sql"];
const MILK = {
  id: 1251527,
  name: "Test Milk",
  brand: "Coles",
  size: "3L",
  link: "https://www.coles.com.au/product/test-milk-1251527",
  is_available: true,
  store_id: "4166",
  last_updated: "2026-11-28T00:00:00Z",
  pricing: { currency: "AUD", price: 3.3, was_price: 5.5, is_on_special: true, promotion_type: "special" },
};

function envOf(db: D1Database, extra: Partial<Env> = {}): Env {
  return {
    DB: db,
    ASSETS: {} as Fetcher,
    OMKAR_API_KEY: "local-test-key",
    EASYPWS_OMKAR_MODE: "live",
    ...extra,
  };
}

async function localD1(name: string) {
  const root = await mkdtemp(resolve(tmpdir(), `easypws-query-${name}-`));
  await writeFile(resolve(root, "worker.ts"), "export default { fetch() { return new Response('ok'); } };\n");
  await writeFile(resolve(root, "wrangler.json"), JSON.stringify({
    name: `easypws-query-${name}`,
    main: "./worker.ts",
    compatibility_date: "2026-11-17",
    d1_databases: [{ binding: "DB", database_name: name, database_id: crypto.randomUUID() }],
  }));
  const proxy = await getPlatformProxy({
    configPath: resolve(root, "wrangler.json"),
    persist: { path: resolve(root, "persist") },
  });
  for (const file of migrations) {
    const sql = (await readFile(resolve(here, "../migrations", file), "utf8")).replaceAll("\r", "");
    const parts = sql.split(";").map((part) => part.trim()).filter((part) => {
      const code = part.split("\n").filter((line) => !line.trim().startsWith("--")).join("\n").trim();
      return code.length > 0;
    });
    for (const part of parts) {
      const statement = part.split("\n").filter((line) => !line.trim().startsWith("--")).join(" ");
      await proxy.env.DB.exec(statement);
    }
  }
  return {
    db: proxy.env.DB as D1Database,
    async dispose() {
      await Promise.race([proxy.dispose(), new Promise((done) => setTimeout(done, 4000))]);
      await rm(root, { recursive: true, force: true });
    },
  };
}

async function count(db: D1Database, sql: string, ...values: unknown[]): Promise<number> {
  const row = await db.prepare(sql).bind(...values).first<{ n: number }>();
  return row?.n ?? 0;
}

function requestUrl(input: RequestInfo | URL): string {
  if (typeof input === "string") {
    return input;
  }
  if (input instanceof URL) {
    return input.toString();
  }
  return input.url;
}

async function readOutboundBody(input: RequestInfo | URL, init?: RequestInit): Promise<string> {
  if (typeof init?.body === "string") {
    return init.body;
  }
  if (init?.body instanceof Uint8Array) {
    return new TextDecoder().decode(init.body);
  }
  const candidates = [init, input].filter((value): value is Request => {
    return typeof value === "object" && value !== null && "text" in value && typeof value.text === "function";
  });
  for (const source of candidates) {
    try {
      return await source.clone().text();
    } catch {
      try {
        return await source.text();
      } catch {
        continue;
      }
    }
  }
  return "";
}

async function key(label: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(label));
  return [...new Uint8Array(digest)].map((part) => part.toString(16).padStart(2, "0")).join("");
}

function mockOmkar(handler: (url: URL) => { status: number; body: unknown }): { calls: () => number; restore: () => void } {
  const original = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const raw = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const url = new URL(raw);
    if (url.hostname.endsWith("rapidapi.com")) {
      calls += 1;
      const result = handler(url);
      return new Response(JSON.stringify(result.body), {
        status: result.status,
        headers: { "content-type": "application/json" },
      });
    }
    return original(input, init);
  };
  return { calls: () => calls, restore: () => { globalThis.fetch = original; } };
}

test("telegram quota, cache, replay and stored reads use a real local D1", { timeout: 180000 }, async () => {
  const local = await localD1("quota");
  const fetchMock = mockOmkar((url) => {
    if (url.pathname.endsWith("/products/details") && url.searchParams.get("product") === "1001") {
      return {
        status: 200,
        body: { id: 1001, name: "Unpriced sample", store_id: "4166", is_available: true },
      };
    }
    if (url.pathname.endsWith("/products/details") && url.searchParams.get("product") === "9999") {
      return { status: 200, body: { ...MILK, id: 9999, store_id: "9999" } };
    }
    if (url.searchParams.get("product") === "404") {
      return { status: 404, body: null };
    }
    return { status: 200, body: url.pathname.endsWith("/products/search") ? { products: [MILK] } : MILK };
  });
  try {
    const env = envOf(local.db);
    const now = new Date("2026-11-27T12:30:00.000Z");
    const firstKey = await key("milk-1");
    const first = await runPriceQuery(env, { operation: "search", argument: "Milk", requestKey: firstKey }, now);
    assert.equal(first.status, "ok");
    assert.match(first.text, /\$3\.30/);
    assert.match(first.text, /不是 Coles 官方核验价/);
    assert.match(first.text, /1251527/);
    assert.match(first.text, /https:\/\/www\.coles\.com\.au\/product\/1251527/);
    assert.match(first.text, /Coles Test Milk 3L/);
    assert.equal(first.format, "telegram-html-v1");
    assert.match(first.html ?? "", /<b>Coles Test Milk 3L<\/b>/);
    assert.equal(first.text.includes("<b>"), false);
    assert.equal(fetchMock.calls(), 1);

    const cacheHitKey = await key("milk-2");
    const cached = await runPriceQuery(env, {
      operation: "search",
      argument: " milk ",
      requestKey: cacheHitKey,
    }, new Date(now.getTime() + 60_000));
    assert.match(cached.text, /缓存/);
    assert.match(cached.text, /\$3\.30/);
    assert.equal(fetchMock.calls(), 1);
    assert.equal(await count(local.db, `SELECT COUNT(*) AS n FROM telegram_query_reservations WHERE request_key = '${cacheHitKey}'`), 0);

    const replay = await runPriceQuery(env, {
      operation: "search",
      argument: "Milk",
      requestKey: firstKey,
    }, new Date("2026-11-27T13:30:00.000Z"));
    assert.match(replay.text, /已经处理过/);
    assert.equal(replay.text.includes("AUD 3.30"), false);
    assert.equal(fetchMock.calls(), 1);
    assert.equal(await count(local.db, "SELECT COUNT(*) AS n FROM telegram_query_reservations WHERE sydney_day = '2026-11-28'"), 0);
    const altered = await runPriceQuery(env, {
      operation: "search",
      argument: "other",
      requestKey: firstKey,
    }, new Date("2026-11-27T13:30:00.000Z"));
    assert.match(altered.text, /参数不一致/);
    assert.equal(fetchMock.calls(), 1);

    const unpriced = await runPriceQuery(env, {
      operation: "price",
      argument: "1001",
      requestKey: await key("unpriced"),
    }, now);
    assert.equal(unpriced.status, "unavailable");
    assert.equal(unpriced.text.includes("AUD"), false);

    const wrongStore = await runPriceQuery(env, {
      operation: "price",
      argument: "9999",
      requestKey: await key("wrong-store"),
    }, now);
    assert.equal(wrongStore.status, "rejected");
    assert.match(wrongStore.text, /4166/);
    assert.equal(wrongStore.text.includes("AUD 3.30"), false);

    const missing = await runPriceQuery(env, {
      operation: "price",
      argument: "404",
      requestKey: await key("missing"),
    }, now);
    assert.equal(missing.status, "not_found");
    assert.equal(fetchMock.calls(), 4);

    const fixture = await runPriceQuery(envOf(local.db, { OMKAR_API_KEY: "", EASYPWS_OMKAR_MODE: "fixture" }), {
      operation: "search",
      argument: "milk",
      requestKey: await key("fixture"),
    }, now);
    assert.equal(fixture.status, "rejected");
    assert.match(fixture.text, /示例价格/);
    assert.equal(fixture.text.includes("4.95"), false);

    const productionFixture = await runPriceQuery(envOf(local.db, {
      EASYPWS_RUNTIME: "production",
      EASYPWS_OMKAR_MODE: "fixture",
    }), {
      operation: "price",
      argument: "1251527",
      requestKey: await key("prod-fixture"),
    }, now);
    assert.equal(productionFixture.status, "rejected");
    assert.equal(fetchMock.calls(), 4);

    await local.db.prepare(
      `INSERT INTO watched_products (
        id, retailer_product_id, store_id, name, product_url, current_price, regular_price,
        promotion_type, promotion_kind, in_stock, availability_known, source_label, price_note,
        retrieved_at, monitoring_status, notification_eligible, created_at
      ) VALUES (?, ?, '4166', ?, ?, 3.3, 5.5, 'special', 'percent_off', 1, 1, ?, ?, ?, 'active', 0, ?)`,
    ).bind(
      "watch-1",
      "1251527",
      "Test Milk",
      "https://www.coles.com.au/product/test-milk-1251527",
      "Omkar Hosted API",
      "API 报告价，不是 Coles 官方核验价。",
      "2026-11-28T01:00:00.000Z",
      "2026-11-28T01:00:00.000Z",
    ).run();
    await local.db.prepare(
      "INSERT INTO price_observations (product_id, observed_at, price, promotion_type) VALUES (?, ?, ?, 'special')",
    ).bind("watch-1", "2026-11-28T01:00:00.000Z", 3.3).run();
    const before = await count(local.db, "SELECT COUNT(*) AS n FROM provider_calls");
    const productsBefore = await count(local.db, "SELECT COUNT(*) AS n FROM watched_products");
    const listed = await runPriceQuery(env, { operation: "watchlist" }, now);
    const past = await runPriceQuery(env, { operation: "history", argument: "1251527" }, now);
    const deal = await runPriceQuery(env, { operation: "deals" }, now);
    const absent = await runPriceQuery(env, { operation: "history", argument: "42" }, now);
    assert.match(listed.text, /收藏/);
    assert.match(listed.text, /\$3\.30/);
    assert.match(past.text, /\$3\.30/);
    assert.match(past.text, /已保存的历史记录/);
    assert.match(past.text, /不是当前价格/);
    assert.match(past.text, /不是 Coles 官方核验价/);
    assert.match(past.text, /记录时间/);
    assert.equal(past.text.includes("来源时间"), false);
    assert.match(deal.text, /节省 \$2\.20/);
    assert.match(deal.text, /不是 Coles 官方核验价/);
    assert.equal(absent.status, "not_found");
    assert.equal(await count(local.db, "SELECT COUNT(*) AS n FROM provider_calls"), before);
    assert.equal(await count(local.db, "SELECT COUNT(*) AS n FROM watched_products"), productsBefore);
    assert.equal(await count(local.db, "SELECT COUNT(*) AS n FROM price_observations"), 1);

    const used = await count(local.db, "SELECT COUNT(*) AS n FROM telegram_query_reservations WHERE sydney_day = '2026-11-27'");
    for (let index = used; index < TELEGRAM_QUERY_BUDGET; index += 1) {
      await local.db.prepare(
        "INSERT INTO telegram_query_reservations (request_key, sydney_day, operation, created_at) VALUES (?, '2026-11-27', 'search', ?)",
      ).bind(await key(`pad-${index}`), now.toISOString()).run();
    }
    await local.db.prepare(
      "UPDATE telegram_query_cache SET stored_at = ? WHERE cache_key IS NOT NULL",
    ).bind("2026-11-27T10:00:00.000Z").run();
    const cacheReplay = await runPriceQuery(env, {
      operation: "search",
      argument: "milk",
      requestKey: cacheHitKey,
    }, new Date("2026-11-27T13:30:00.000Z"));
    assert.match(cacheReplay.text, /已经处理过/);
    assert.equal(cacheReplay.text.includes("AUD 3.30"), false);
    assert.equal(fetchMock.calls(), 4);
    assert.equal(await count(local.db, `SELECT COUNT(*) AS n FROM telegram_query_reservations WHERE request_key = '${cacheHitKey}'`), 0);
    const blocked = await runPriceQuery(env, {
      operation: "search",
      argument: "milk",
      requestKey: await key("after-expiry"),
    }, now);
    assert.equal(blocked.status, "stale");
    assert.equal(blocked.text.includes("AUD 3.30"), false);
    assert.equal(fetchMock.calls(), 4);

    const callsBeforeBurst = fetchMock.calls();
    await local.db.prepare("DELETE FROM telegram_query_reservations").run();
    await local.db.prepare("DELETE FROM telegram_query_cache").run();
    const burstNow = new Date("2026-11-28T02:00:00.000Z");
    const burst = await Promise.all(Array.from({ length: 8 }, async (_unused, index) => runPriceQuery(env, {
      operation: "search",
      argument: `item${index}`,
      requestKey: await key(`burst-${index}`),
    }, burstNow)));
    const reserved = burst.filter((item) => item.status === "ok").length;
    const blockedBurst = burst.filter((item) => item.status === "quota").length;
    assert.equal(reserved, TELEGRAM_QUERY_BUDGET);
    assert.equal(blockedBurst, 3);
    assert.equal(fetchMock.calls() - callsBeforeBurst, TELEGRAM_QUERY_BUDGET);
    await local.db.prepare("DELETE FROM telegram_query_reservations").run();
    await local.db.prepare("DELETE FROM telegram_query_cache").run();
    for (let index = 0; index < 40; index += 1) {
      await local.db.prepare(
        "INSERT INTO telegram_query_cache (cache_key, payload, stored_at) VALUES (?, ?, ?)",
      ).bind(
        `pad-${index}`,
        JSON.stringify({ items: [{ sku: "1251527", name: "Pad", price: 1, regular: null, sourceTimestamp: null }] }),
        new Date().toISOString(),
      ).run();
    }
    const pruned = await runPriceQuery(env, {
      operation: "search",
      argument: "retention",
      requestKey: await key("retention"),
    }, burstNow);
    assert.equal(pruned.status, "ok");
    assert.equal(await count(local.db, "SELECT COUNT(*) AS n FROM telegram_query_cache"), 32);
  } finally {
    fetchMock.restore();
    await local.dispose();
  }
});

test("query replay, freshness and command bounds stay closed on a real local D1", { timeout: 180000 }, async () => {
  const local = await localD1("replay");
  const fetchMock = mockOmkar((url) => {
    const query = url.searchParams.get("query") ?? "";
    const product = { ...MILK, link: "https://www.coles.com.au/product/1251527" };
    if (query === "old") {
      return { status: 200, body: { products: [{ ...product, name: "Old Milk", last_updated: "2010-01-01T00:00:00Z" }] } };
    }
    if (query === "missing") {
      const rest: Record<string, unknown> = { ...product, name: "Missing Milk" };
      delete rest["last_updated"];
      return { status: 200, body: { products: [rest] } };
    }
    if (query === "broken") {
      return { status: 200, body: { products: [{ ...product, name: "Broken Milk", last_updated: "soon" }] } };
    }
    if (query === "future") {
      return { status: 200, body: { products: [{ ...product, name: "Future Milk", last_updated: "2099-01-01T00:00:00Z" }] } };
    }
    return { status: 200, body: { products: [product] } };
  });
  try {
    const env = envOf(local.db);
    const malformed = [
      { operation: "watchlist", argument: "junk", requestKey: await key("watch-junk") },
      { operation: "deals", argument: "now", requestKey: await key("deals-now") },
      { operation: "refresh", requestKey: await key("refresh") },
      { operation: "search", argument: 12, requestKey: await key("typed") },
      { operation: "search", argument: "milk", requestKey: await key("extra"), raw: true },
    ] as const;
    for (const input of malformed) {
      const value = input.operation === "search" && "raw" in input
        ? { operation: "search", argument: "milk", requestKey: input.requestKey, raw: true }
        : input;
      const result = await runPriceQuery(env, value, new Date("2026-11-27T12:30:00.000Z"));
      assert.equal(result.status, "invalid", input.operation);
      assert.equal(result.text.includes("AUD"), false);
    }
    assert.equal(fetchMock.calls(), 0);

    const now = new Date("2026-11-27T12:30:00.000Z");
    const old = await runPriceQuery(env, { operation: "search", argument: "old", requestKey: await key("old") }, now);
    assert.match(old.text, /已超过 24 小时/);
    assert.match(old.text, /历史报告价/);
    assert.match(old.text, /不是当前价格/);
    const missing = await runPriceQuery(env, { operation: "search", argument: "missing", requestKey: await key("missing") }, now);
    assert.match(missing.text, /来源时间缺失/);
    assert.match(missing.text, /新鲜度未知，不能视为最新价格/);
    assert.equal(missing.text.includes("历史报告价"), false);
    const broken = await runPriceQuery(env, { operation: "search", argument: "broken", requestKey: await key("broken") }, now);
    assert.match(broken.text, /来源时间无效/);
    assert.match(broken.text, /新鲜度未知/);
    const future = await runPriceQuery(env, { operation: "search", argument: "future", requestKey: await key("future") }, now);
    assert.match(future.text, /来源时效未知/);
    assert.match(future.text, /新鲜度未知/);
    assert.equal(future.text.includes("24 小时内"), false);
    assert.equal(future.text.includes("历史报告价"), false);
    assert.equal(fetchMock.calls(), 4);

    const clock = new Date("2020-01-01T00:00:00.000Z");
    const separated = await runPriceQuery(env, {
      operation: "search",
      argument: "milk",
      requestKey: await key("clock"),
    }, clock);
    assert.equal(separated.status, "ok");
    assert.equal(separated.text.includes("2020-01-01"), false);
    const reservation = await local.db.prepare(
      "SELECT sydney_day, created_at FROM telegram_query_reservations WHERE request_key = ?",
    ).bind(await key("clock")).first<{ sydney_day: string; created_at: string }>();
    assert.equal(reservation?.sydney_day, "2020-01-01");
    assert.equal(reservation?.created_at, clock.toISOString());
    const stored = await local.db.prepare(
      "SELECT payload, stored_at FROM telegram_query_cache ORDER BY stored_at DESC LIMIT 1",
    ).first<{ payload: string; stored_at: string }>();
    assert.equal(stored?.stored_at.startsWith("2020-01-01"), false);
    assert.equal(stored?.payload.includes("2020-01-01"), false);
    const identity = await local.db.prepare(
      "SELECT argument_digest, operation FROM telegram_query_identities WHERE request_key = ?",
    ).bind(await key("clock")).first<{ argument_digest: string; operation: string }>();
    assert.match(identity?.argument_digest ?? "", /^[0-9a-f]{64}$/);
    assert.equal((identity?.argument_digest ?? "").includes("milk"), false);
    assert.equal(identity?.operation, "search");

    for (let index = 0; index < TELEGRAM_QUERY_BUDGET; index += 1) {
      await local.db.prepare(
        "INSERT INTO telegram_query_reservations (request_key, sydney_day, operation, created_at) VALUES (?, '2026-11-27', 'search', ?)",
      ).bind(await key(`quota-pad-${index}`), now.toISOString()).run();
    }
    const deniedKey = await key("quota-denied");
    const denied = await runPriceQuery(env, {
      operation: "search",
      argument: "quota milk",
      requestKey: deniedKey,
    }, now);
    assert.equal(denied.status, "quota");
    assert.equal(fetchMock.calls(), 5);
    const deniedAgain = await runPriceQuery(env, {
      operation: "search",
      argument: "quota milk",
      requestKey: deniedKey,
    }, new Date("2026-11-28T13:30:00.000Z"));
    assert.match(deniedAgain.text, /已经处理过/);
    assert.equal(fetchMock.calls(), 5);
    assert.equal(await count(local.db, "SELECT COUNT(*) AS n FROM telegram_query_reservations WHERE request_key = ?", deniedKey), 0);
    assert.equal(await count(local.db, "SELECT COUNT(*) AS n FROM telegram_query_reservations WHERE sydney_day = '2026-11-29'"), 0);

    const beforePoison = fetchMock.calls();
    await local.db.prepare(
      "INSERT INTO telegram_query_cache (cache_key, payload, stored_at) VALUES (?, ?, ?)",
    ).bind(
      await key("search|4166|poison"),
      JSON.stringify({
        retrievedAt: new Date().toISOString(),
        items: [{ sku: "1251527", name: "Poison", price: 77.77, regular: null, sourceTimestamp: null }],
      }),
      "2099-01-01T00:00:00.000Z",
    ).run();
    const poisoned = await runPriceQuery(env, {
      operation: "search",
      argument: "poison",
      requestKey: await key("poison-cache"),
    }, new Date("2026-11-28T02:00:00.000Z"));
    assert.equal(poisoned.text.includes("77.77"), false);
    assert.equal(fetchMock.calls(), beforePoison + 1);
    await local.db.prepare(
      "INSERT INTO telegram_query_cache (cache_key, payload, stored_at) VALUES (?, ?, ?)",
    ).bind(
      await key("search|4166|bad payload"),
      JSON.stringify({ items: [{ sku: "nope", name: "Bad", price: -5, regular: null, sourceTimestamp: null }] }),
      new Date().toISOString(),
    ).run();
    const rejectedPayload = await runPriceQuery(env, {
      operation: "search",
      argument: "bad payload",
      requestKey: await key("bad-cache"),
    }, new Date("2026-11-28T02:10:00.000Z"));
    assert.equal(rejectedPayload.text.includes("nope"), false);
    assert.equal(rejectedPayload.text.includes("-5"), false);
    assert.equal(fetchMock.calls(), beforePoison + 2);

    const flaky = {
      prepare(sql: string) {
        const statement = local.db.prepare(sql);
        if (!sql.includes("INSERT INTO telegram_query_identities")) {
          return statement;
        }
        return {
          bind(...values: unknown[]) {
            const bound = statement.bind(...values);
            return {
              async run() {
                await bound.run();
                return { meta: { changes: 3 } };
              },
            };
          },
        };
      },
    } as unknown as D1Database;
    const before = fetchMock.calls();
    const uncertain = await runPriceQuery(envOf(flaky), {
      operation: "search",
      argument: "uncertain",
      requestKey: await key("uncertain"),
    }, now);
    assert.equal(uncertain.status, "provider_error");
    assert.equal(uncertain.text.includes("AUD"), false);
    assert.equal(fetchMock.calls(), before);
  } finally {
    fetchMock.restore();
    await local.dispose();
  }
});

test("local cache timestamps stay inside ten minutes and do not reuse source skew", { timeout: 180000 }, async () => {
  const local = await localD1("clock");
  const fetchMock = mockOmkar(() => ({ status: 200, body: { products: [MILK] } }));
  const ttl = 10 * 60 * 1000;
  const assessedMs = Date.parse("2026-11-29T12:00:00.000Z");
  const assessedAt = new Date(assessedMs);
  const day = new Date("2026-11-27T12:30:00.000Z");
  const laterDay = new Date("2026-11-28T02:00:00.000Z");
  async function plant(
    label: string,
    storedMs: number,
    retrievedMs: number,
    price: number,
    sourceTimestamp: string | null = "2026-11-28T00:00:00.000Z",
    sku = "1251527",
  ): Promise<void> {
    await local.db.prepare(
      "INSERT INTO telegram_query_cache (cache_key, payload, stored_at) VALUES (?, ?, ?)",
    ).bind(
      await key(`search|4166|${label}`),
      JSON.stringify({
        retrievedAt: new Date(retrievedMs).toISOString(),
        items: [{ sku, name: label, price, regular: null, sourceTimestamp }],
      }),
      new Date(storedMs).toISOString(),
    ).run();
  }
  try {
    const env = envOf(local.db);
    await plant("plus one", assessedMs + 1, assessedMs, 41.01);
    const plusOne = await runPriceQuery(env, {
      operation: "search",
      argument: "plus one",
      requestKey: await key("plus-one"),
    }, day, assessedAt);
    assert.equal(plusOne.text.includes("41.01"), false);
    assert.equal(fetchMock.calls(), 1);

    await plant("plus four", assessedMs + 4 * 60 * 1000, assessedMs, 44.04);
    const plusFour = await runPriceQuery(env, {
      operation: "search",
      argument: "plus four",
      requestKey: await key("plus-four"),
    }, day, assessedAt);
    assert.equal(plusFour.text.includes("44.04"), false);
    assert.equal(fetchMock.calls(), 2);

    await plant("old retrieval", assessedMs - 60_000, assessedMs - ttl - 60_000, 51.11);
    const oldRetrieval = await runPriceQuery(env, {
      operation: "search",
      argument: "old retrieval",
      requestKey: await key("old-retrieval"),
    }, day, assessedAt);
    assert.equal(oldRetrieval.text.includes("51.11"), false);
    assert.equal(fetchMock.calls(), 3);

    await plant("reversed", assessedMs - 2 * 60_000, assessedMs - 60_000, 52.22);
    const reversed = await runPriceQuery(env, {
      operation: "search",
      argument: "reversed",
      requestKey: await key("reversed"),
    }, day, assessedAt);
    assert.equal(reversed.text.includes("52.22"), false);
    assert.equal(fetchMock.calls(), 4);

    await plant("exact ttl", assessedMs - ttl, assessedMs - ttl, 12.34);
    const exact = await runPriceQuery(env, {
      operation: "search",
      argument: "exact ttl",
      requestKey: await key("exact-ttl"),
    }, day, assessedAt);
    assert.match(exact.text, /12\.34/);
    assert.match(exact.text, /缓存/);
    assert.equal(fetchMock.calls(), 4);
    const pastBoundary = await runPriceQuery(env, {
      operation: "search",
      argument: "exact ttl",
      requestKey: await key("past-ttl"),
    }, laterDay, new Date(assessedMs + 1));
    assert.equal(pastBoundary.text.includes("12.34"), false);
    assert.equal(fetchMock.calls(), 5);

    const source = assessedMs - 5 * 60_000 - SOURCE_CURRENT_WINDOW_MS + 60_000;
    await plant("crossed source", assessedMs - 5 * 60_000, assessedMs - 5 * 60_000, 13.13, new Date(source).toISOString());
    const crossed = await runPriceQuery(env, {
      operation: "search",
      argument: "crossed source",
      requestKey: await key("crossed-source"),
    }, laterDay, assessedAt);
    assert.match(crossed.text, /13\.13/);
    assert.match(crossed.text, /已超过 24 小时/);
    assert.match(crossed.text, /历史报告价/);
    assert.equal(crossed.text.includes("来源时效在 24 小时内"), false);
    assert.equal(crossed.text.includes("新鲜度已另行确认"), false);
    assert.equal(fetchMock.calls(), 5);

    for (let index = 0; index < TELEGRAM_QUERY_BUDGET; index += 1) {
      await local.db.prepare(
        "INSERT INTO telegram_query_reservations (request_key, sydney_day, operation, created_at) VALUES (?, '2026-11-26', 'search', ?)",
      ).bind(await key(`clock-pad-${index}`), "2026-11-25T13:00:00.000Z").run();
    }
    await plant("hidden quota", assessedMs + 1, assessedMs, 88.88);
    const hidden = await runPriceQuery(env, {
      operation: "search",
      argument: "hidden quota",
      requestKey: await key("hidden-quota"),
    }, new Date("2026-11-25T13:00:00.000Z"), assessedAt);
    assert.equal(hidden.status, "quota");
    assert.equal(hidden.text.includes("88.88"), false);
    assert.equal(fetchMock.calls(), 5);

    await plant("bad price", assessedMs - 60_000, assessedMs - 60_000, -1);
    const badPrice = await runPriceQuery(env, {
      operation: "search",
      argument: "bad price",
      requestKey: await key("bad-price"),
    }, laterDay, assessedAt);
    assert.equal(badPrice.text.includes("bad price"), false);
    assert.equal(fetchMock.calls(), 6);
    await plant("bad sku", assessedMs - 60_000, assessedMs - 60_000, 66.66, "2026-11-28T00:00:00.000Z", "nope");
    const badSku = await runPriceQuery(env, {
      operation: "search",
      argument: "bad sku",
      requestKey: await key("bad-sku"),
    }, laterDay, assessedAt);
    assert.equal(badSku.text.includes("66.66"), false);
    assert.equal(badSku.text.includes("nope"), false);
    assert.equal(fetchMock.calls(), 7);
  } finally {
    fetchMock.restore();
    await local.dispose();
  }
});

function runTsc(args: string[]): Promise<{ code: number; output: string }> {
  const tsc = require.resolve("typescript/bin/tsc");
  return new Promise((done, reject) => {
    const child = spawn(process.execPath, [tsc, ...args], { cwd: repoRoot, windowsHide: true });
    let output = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      output += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      output += chunk;
    });
    child.on("error", reject);
    child.on("close", (code) => done({ code: code ?? 1, output }));
  });
}

async function ensureAdapterDist(): Promise<void> {
  const entry = resolve(repoRoot, "packages/adapters/dist/provider/omkar-map.js");
  const project = resolve(repoRoot, "packages/adapters");
  try {
    await access(entry);
    return;
  } catch {
    // Fresh CI typechecks without the workspace build. The Worker bundle resolves dist.
  }
  const built = await runTsc(["-b", project]);
  assert.equal(built.code, 0, built.output.slice(-1500));
  try {
    await access(entry);
  } catch {
    const forced = await runTsc(["-b", project, "--force"]);
    assert.equal(forced.code, 0, forced.output.slice(-1500));
  }
}

test("both private RPC directions work across two local workers", { timeout: 180000 }, async () => {
  await ensureAdapterDist();
  const root = await mkdtemp(resolve(tmpdir(), "easypws-query-rpc-"));
  const server = createTestHarness({
    root,
    workers: [
      {
        config: {
          name: "easypws",
          main: resolve(liteRoot, "src/worker.ts"),
          compatibility_date: "2026-11-17",
          d1_databases: [{
            binding: "DB",
            database_name: "easypws-query-price",
            database_id: crypto.randomUUID(),
            migrations_dir: resolve(liteRoot, "migrations"),
          }],
          vars: { OMKAR_API_KEY: "local-test-key", EASYPWS_OMKAR_MODE: "live" },
          services: [{ binding: "TELEGRAM_ALERTS", service: "easypws-telegram", entrypoint: "AlertDelivery" }],
        },
      },
      {
        config: {
          name: "easypws-telegram",
          main: resolve(telegramRoot, "src/worker.ts"),
          compatibility_date: "2026-11-17",
          d1_databases: [{
            binding: "DB",
            database_name: "easypws-query-telegram",
            database_id: crypto.randomUUID(),
            migrations_dir: resolve(telegramRoot, "migrations"),
          }],
          vars: {
            TELEGRAM_BOT_TOKEN: "123456:THIS_IS_A_FAKE_LOCAL_TEST_TOKEN_abcdef",
            TELEGRAM_WEBHOOK_SECRET: "this_is_a_local_test_secret_1234567890",
            TELEGRAM_OWNER_USER_ID: "123456789",
            TELEGRAM_OWNER_CHAT_ID: "123456789",
          },
          services: [{ binding: "PRICE_QUERY", service: "easypws", entrypoint: "PriceQuery" }],
        },
      },
    ],
  });
  const original = globalThis.fetch;
  const sent: string[] = [];
  const hosts: string[] = [];
  let providerCalls = 0;
  try {
    await server.listen();
    const price = server.getWorker("easypws");
    const telegram = server.getWorker("easypws-telegram");
    await price.applyD1Migrations("DB");
    await telegram.applyD1Migrations("DB");
    globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      const raw = requestUrl(input);
      let host: string;
      try {
        host = new URL(raw).hostname;
      } catch {
        return original(input, init);
      }
      hosts.push(host);
      if (host.endsWith("rapidapi.com")) {
        providerCalls += 1;
        const url = new URL(raw);
        const requested = url.searchParams.get("product");
        const product = {
          ...MILK,
          ...(requested ? { id: Number(requested) } : {}),
          last_updated: new Date().toISOString(),
        };
        const body = url.pathname.includes("/products/search") ? { products: [product] } : product;
        return new Response(JSON.stringify(body), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (host === "api.telegram.org") {
        // The harness passes the workerd Request as the fetch init. clone().text()
        // reads that buffered body; consuming init.body directly waits until the
        // caller aborts and the delivery is stored as unknown.
        sent.push(await readOutboundBody(input, init));
        return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return original(input, init);
    };
    const denied = await telegram.fetch("https://easypws-telegram.yanze.me/query", { method: "POST" });
    assert.equal(denied.status, 404);
    const response = await telegram.fetch("https://easypws-telegram.yanze.me/webhook", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "X-Telegram-Bot-Api-Secret-Token": "this_is_a_local_test_secret_1234567890",
      },
      body: JSON.stringify({
        update_id: 501,
        message: {
          message_id: 1,
          date: 1,
          from: { id: 123456789, is_bot: false, first_name: "Owner" },
          chat: { id: 123456789, type: "private" },
          text: "/search milk",
        },
      }),
    });
    assert.equal(response.status, 200);
    const priceDb = (await price.getEnv())["DB"] as D1Database;
    const recorded = await priceDb.prepare("SELECT COUNT(*) AS n FROM provider_calls").first<{ n: number }>();
    const detail = `hosts=${hosts.join(",")} db=${recorded?.n ?? "none"} sent=${JSON.stringify(sent).slice(0, 400)}`;
    assert.equal(providerCalls, 1, detail);
    assert.equal(sent.length, 1, detail);
    assert.match(sent[0] ?? "", /\$3\.30/, detail);
    assert.match(sent[0] ?? "", /不是 Coles 官方核验价/);
    const priceEnv = await price.getEnv();
    assert.ok(priceEnv["TELEGRAM_ALERTS"], "reciprocal AlertDelivery binding is missing");
    const transitionId = crypto.randomUUID();
    const at = "2026-11-28T01:00:00.000Z";
    const day = sydneyDay();
    await priceDb.prepare(
      "UPDATE owner_alert_preference SET enabled = 1, epoch = 1, updated_at = ? WHERE id = 1",
    ).bind(at).run();
    await priceDb.prepare(
      `INSERT INTO watched_products (
        id, retailer_product_id, store_id, name, product_url, current_price, regular_price,
        promotion_type, promotion_kind, in_stock, availability_known, source_label, price_note,
        monitoring_status, notification_eligible, created_at
      ) VALUES ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', '1251527', '4166', 'Test Milk', ?, 3.3, 5.5, 'special', 'percent_off', 1, 1, ?, ?, 'active', 0, ?)`,
    ).bind(
      "https://www.coles.com.au/product/1251527",
      "Omkar Hosted API",
      "API 报告价，不是 Coles 官方核验价。",
      at,
    ).run();
    await priceDb.prepare(
      `INSERT INTO price_transitions (
        id, observation_key, product_id, store_id, product_name, product_url,
        previous_price, price, target_price, price_drop, target_crossed, observed_at, created_at
      ) VALUES (?, ?, 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', '4166', 'Test Milk', ?, 5.5, 3.3, NULL, 1, 0, ?, ?)`,
    ).bind(transitionId, transitionId, "https://www.coles.com.au/product/1251527", at, at).run();
    await priceDb.prepare(
      `INSERT INTO notification_outbox (transition_id, status, consent_epoch, created_at, updated_at)
       VALUES (?, 'queued', 1, ?, ?)`,
    ).bind(transitionId, at, at).run();
    for (let index = 0; index < 15; index += 1) {
      await priceDb.prepare(
        "INSERT INTO monitor_attempts (day, product_id, outcome, created_at) VALUES (?, 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'preserved', ?)",
      ).bind(day, at).run();
    }
    // Calling the binding from the Node test deadlocks the outbound response until
    // the 5s abort. The scheduled handler is the production caller and runs inside
    // the price worker, with the monitor budget already exhausted.
    const scheduled = price as typeof price & {
      scheduled(options?: { cron?: string }): Promise<unknown>;
    };
    await scheduled.scheduled({ cron: "0 22 * * *" });
    const outbox = await priceDb.prepare(
      "SELECT status FROM notification_outbox WHERE transition_id = ?",
    ).bind(transitionId).first<{ status: string }>();
    const telegramDb = (await telegram.getEnv())["DB"] as D1Database;
    const receipt = await telegramDb.prepare(
      "SELECT status FROM telegram_update_receipts WHERE update_id = 501",
    ).first<{ status: string }>();
    const deliveryRow = await telegramDb.prepare(
      "SELECT status FROM telegram_alert_deliveries WHERE transition_id = ?",
    ).bind(transitionId).first<{ status: string }>();
    assert.equal(outbox?.status, "sent", `outbox=${outbox?.status ?? "none"} delivery=${deliveryRow?.status ?? "none"} second=${(sent[1] ?? "").slice(0, 180)}`);
    assert.equal(deliveryRow?.status, "sent");
    assert.equal(receipt?.status, "sent");
    assert.equal(sent.length, 2);
    assert.match(sent[1] ?? "", /价格提醒/);
    assert.match(sent[1] ?? "", /报告价/);
    assert.equal(providerCalls, 1);
    const statusResponse = await telegram.fetch("https://easypws-telegram.yanze.me/webhook", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "X-Telegram-Bot-Api-Secret-Token": "this_is_a_local_test_secret_1234567890",
      },
      body: JSON.stringify({
        update_id: 777,
        message: {
          message_id: 3,
          date: 1,
          from: { id: 123456789, is_bot: false, first_name: "Owner" },
          chat: { id: 123456789, type: "private" },
          text: "/status",
        },
      }),
    });
    assert.equal(statusResponse.status, 200);
    assert.equal(providerCalls, 1);
    assert.equal(sent.length, 3);
    assert.match(sent[2] ?? "", /<b>状态<\/b>/);
    assert.match(sent[2] ?? "", /"parse_mode":"HTML"/);
    assert.match(sent[2] ?? "", /今日查询/);
    const alertsResponse = await telegram.fetch("https://easypws-telegram.yanze.me/webhook", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "X-Telegram-Bot-Api-Secret-Token": "this_is_a_local_test_secret_1234567890",
      },
      body: JSON.stringify({
        update_id: 778,
        message: {
          message_id: 4,
          date: 1,
          from: { id: 123456789, is_bot: false, first_name: "Owner" },
          chat: { id: 123456789, type: "private" },
          text: "/alerts",
        },
      }),
    });
    assert.equal(alertsResponse.status, 200);
    assert.equal(providerCalls, 1);
    assert.equal(sent.length, 4);
    assert.match(sent[3] ?? "", /<b>状态<\/b>/);
    assert.match(sent[3] ?? "", /"parse_mode":"HTML"/);

    const secret = "this_is_a_local_test_secret_1234567890";
    const productId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    async function postUpdate(updateId: number, payload: Record<string, unknown>): Promise<void> {
      const response = await telegram.fetch("https://easypws-telegram.yanze.me/webhook", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "X-Telegram-Bot-Api-Secret-Token": secret,
        },
        body: JSON.stringify({ update_id: updateId, ...payload }),
      });
      assert.equal(response.status, 200);
    }
    function ownerMessage(updateId: number, text: string, from = 123456789): Promise<void> {
      return postUpdate(updateId, {
        message: {
          message_id: updateId,
          date: 1,
          from: { id: from, is_bot: false, first_name: "Owner" },
          chat: { id: from, type: "private" },
          text,
        },
      });
    }
    function latestText(): string {
      for (let index = sent.length - 1; index >= 0; index -= 1) {
        try {
          const parsed = JSON.parse(sent[index] ?? "") as { text?: string };
          if (typeof parsed.text === "string") {
            return parsed.text;
          }
        } catch {
          continue;
        }
      }
      return "";
    }
    function confirmationToken(): string {
      const match = latestText().match(/确认码 ([A-Za-z0-9_-]{22})/);
      assert.ok(match?.[1], latestText());
      return match[1];
    }
    async function productRow(): Promise<{ revision: number; target_price: number | null; monitoring_status: string; current_price: number | null }> {
      const row = await priceDb.prepare(
        "SELECT revision, target_price, monitoring_status, current_price FROM watched_products WHERE id = ?",
      ).bind(productId).first<{ revision: number; target_price: number | null; monitoring_status: string; current_price: number | null }>();
      assert.ok(row);
      return row;
    }

    await ownerMessage(801, "/add 1251527");
    assert.match(latestText(), /已在收藏中/);
    assert.equal(providerCalls, 1);
    assert.equal((await productRow()).revision, 0);
    await ownerMessage(802, "/add https://www.coles.com.au/product/1251527");
    assert.match(latestText(), /已在收藏中/);
    assert.equal(providerCalls, 1);

    await ownerMessage(803, "/target 1251527 2.50");
    const targetToken = confirmationToken();
    await ownerMessage(804, `/confirm ${targetToken}`);
    assert.match(latestText(), /目标价|已/);
    let row = await productRow();
    assert.equal(row.target_price, 2.5);
    assert.equal(row.revision, 1);
    assert.equal(providerCalls, 1);
    await ownerMessage(805, `/confirm ${targetToken}`);
    row = await productRow();
    assert.equal(row.revision, 1);
    assert.equal(row.target_price, 2.5);

    await ownerMessage(806, "/pause 1251527");
    const pauseToken = confirmationToken();
    await ownerMessage(807, `/cancel ${pauseToken}`);
    assert.equal((await productRow()).monitoring_status, "active");

    await ownerMessage(808, "/target 1251527 2.00");
    const callbackToken = confirmationToken();
    await postUpdate(809, {
      callback_query: {
        id: "cb-confirm",
        from: { id: 123456789, is_bot: false, first_name: "Owner" },
        message: { message_id: 9, date: 1, chat: { id: 123456789, type: "private" } },
        data: `c:${callbackToken}`,
      },
    });
    row = await productRow();
    assert.equal(row.target_price, 2);
    assert.equal(row.revision, 2);
    const sentBeforeDuplicate = sent.length;
    await postUpdate(810, {
      callback_query: {
        id: "cb-duplicate",
        from: { id: 123456789, is_bot: false, first_name: "Owner" },
        message: { message_id: 10, date: 1, chat: { id: 123456789, type: "private" } },
        data: `c:${callbackToken}`,
      },
    });
    assert.equal((await productRow()).revision, 2);
    assert.ok(sent.length > sentBeforeDuplicate);

    const beforeStranger = sent.length;
    await ownerMessage(811, "/remove 1251527", 999);
    assert.equal(sent.length, beforeStranger);
    assert.equal((await productRow()).revision, 2);
    const beforeMalformed = sent.length;
    await postUpdate(812, {
      callback_query: {
        id: "cb-malformed",
        from: { id: 123456789, is_bot: false, first_name: "Owner" },
        message: { message_id: 11, date: 0, chat: { id: 123456789, type: "private" } },
        data: `c:${callbackToken}`,
      },
    });
    assert.equal(sent.length, beforeMalformed);
    assert.equal((await productRow()).revision, 2);

    await ownerMessage(813, "/refresh 1251527");
    const refreshToken = confirmationToken();
    const deliveriesBefore = await telegramDb.prepare("SELECT COUNT(*) AS n FROM telegram_alert_deliveries").first<{ n: number }>();
    await postUpdate(814, {
      callback_query: {
        id: "cb-refresh",
        from: { id: 123456789, is_bot: false, first_name: "Owner" },
        message: { message_id: 12, date: 1, chat: { id: 123456789, type: "private" } },
        data: `c:${refreshToken}`,
      },
    });
    assert.equal(providerCalls, 2);
    assert.match(latestText(), /已刷新|检索时间/);
    const deliveriesAfter = await telegramDb.prepare("SELECT COUNT(*) AS n FROM telegram_alert_deliveries").first<{ n: number }>();
    assert.equal(deliveriesAfter?.n, deliveriesBefore?.n);

    const quotaDay = (await priceDb.prepare(
      "SELECT sydney_day FROM telegram_query_reservations LIMIT 1",
    ).first<{ sydney_day: string }>())?.sydney_day;
    assert.equal(typeof quotaDay, "string");
    for (let index = 0; index < 2; index += 1) {
      await priceDb.prepare(
        "INSERT INTO telegram_query_reservations (request_key, sydney_day, operation, created_at) VALUES (?, ?, 'search', ?)",
      ).bind(`rpc-filler-${index}`, quotaDay, at).run();
    }
    assert.equal(await priceDb.prepare(
      "SELECT COUNT(*) AS n FROM telegram_query_reservations WHERE sydney_day = ?",
    ).bind(quotaDay).first<{ n: number }>().then((count) => count?.n), 4);
    await ownerMessage(815, "/refresh 1251527");
    const racedToken = confirmationToken();
    const callsBeforeRace = providerCalls;
    await Promise.all([
      ownerMessage(816, `/confirm ${racedToken}`),
      ownerMessage(817, "/price 1251527"),
    ]);
    assert.equal(providerCalls, callsBeforeRace + 1);
    const texts = sent.slice(sentBeforeDuplicate).join("\n");
    assert.match(texts, /今日 Telegram 未缓存请求已用完/);
  } finally {
    globalThis.fetch = original;
    await server.close().catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  }
});

test("a full stored list of escape-heavy names stays balanced and within 3500", { timeout: 120000 }, async () => {
  const local = await localD1("bounded");
  try {
    const now = new Date("2026-11-27T12:30:00.000Z");
    for (let index = 0; index < 8; index += 1) {
      await local.db.prepare(
        `INSERT INTO watched_products (
          id, retailer_product_id, store_id, name, product_url, current_price, regular_price,
          promotion_type, promotion_kind, in_stock, availability_known, source_label, price_note,
          retrieved_at, monitoring_status, notification_eligible, created_at
        ) VALUES (?, ?, '4166', ?, ?, 1, 2, 'special', 'percent_off', 1, 1, 'Omkar Hosted API',
          'API 报告价，不是 Coles 官方核验价。', ?, 'active', 0, ?)`,
      ).bind(
        `bound-${index}`,
        String(810000 + index),
        `${"&".repeat(120)}<b>`,
        `https://www.coles.com.au/product/${810000 + index}`,
        now.toISOString(),
        now.toISOString(),
      ).run();
    }
    const listed = await runPriceQuery(envOf(local.db), { operation: "watchlist" }, now);
    assert.equal(listed.status, "ok");
    assert.equal(listed.format, "telegram-html-v1");
    assert.ok((listed.text ?? "").length <= 3500);
    assert.ok((listed.html ?? "").length <= 3500);
    assert.equal(balancedHtml(listed.html ?? ""), true);
    assert.match(listed.text, /还有 \d+ 件未显示/);
    assert.equal(listed.text.includes("<"), false);
    assert.match(listed.html ?? "", /&amp;/);
    assert.equal((listed.html ?? "").includes("&amp;amp;"), false);
    assert.equal(await count(local.db, "SELECT COUNT(*) AS n FROM provider_calls"), 0);
  } finally {
    await local.dispose();
  }
});
