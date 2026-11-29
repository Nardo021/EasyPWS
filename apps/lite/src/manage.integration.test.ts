import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { mapOmkarProduct, SOURCE_CURRENT_WINDOW_MS } from "@easypws/adapters";
import { setTelegramAlerts, setTelegramAlertsAtEpoch } from "./alerts.js";
import type { Env } from "./catalogue.js";
import { commitWatchedPrice } from "./commit.js";
import { DB_NOW_SQL, setAuthoritativeClock, type ManagementFence } from "./fence.js";
import {
  cancelManagement,
  confirmManagement,
  prepareManagement,
  readManagementStatus,
} from "./manage.js";
import { sydneyDay } from "./monitor.js";
import { reserveTelegramAttempt, runPriceQuery } from "./query.js";
import {
  insertWatchedOnly,
  removeItemAtRevision,
  setStatusAtRevision,
  setTargetAtRevision,
  watchedRemovalStatements,
} from "./watch.js";

const require = createRequire(import.meta.url);
const { getPlatformProxy } = require("wrangler") as {
  getPlatformProxy: (options: {
    configPath: string;
    persist: { path: string };
  }) => Promise<{ env: { DB: D1Database }; dispose: () => Promise<void> }>;
};

const here = dirname(fileURLToPath(import.meta.url));
const migrations = [
  "0001_watch.sql",
  "0002_monitor.sql",
  "0003_alert_outbox.sql",
  "0004_alert_consistency.sql",
  "0005_telegram_queries.sql",
  "0006_management_intents.sql",
];
const NOW = new Date("2026-11-28T02:00:00.000Z");

function envOf(db: D1Database, extra: Partial<Env> = {}): Env {
  return {
    DB: db,
    ASSETS: {} as Fetcher,
    OMKAR_API_KEY: "local-test-key",
    EASYPWS_OMKAR_MODE: "live",
    ...extra,
  };
}

function milk(price = 3.3, lastUpdated = NOW.toISOString()) {
  return {
    id: 1251527,
    name: "Test Milk",
    brand: "Coles",
    size: "3L",
    link: "https://www.coles.com.au/product/1251527",
    is_available: true,
    store_id: "4166",
    last_updated: lastUpdated,
    pricing: { currency: "AUD", price, was_price: 5.5, is_on_special: true, promotion_type: "special" },
  };
}

async function localD1(name: string) {
  const root = await mkdtemp(resolve(tmpdir(), `easypws-manage-${name}-`));
  await writeFile(resolve(root, "worker.ts"), "export default { fetch() { return new Response('ok'); } };\n");
  await writeFile(resolve(root, "wrangler.json"), JSON.stringify({
    name: `easypws-manage-${name}`,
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

function mockOmkar(initial: object = milk()): {
  calls: () => number;
  restore: () => void;
  use: (product: object, status?: number) => void;
} {
  const original = globalThis.fetch;
  let calls = 0;
  let product = initial;
  let status = 200;
  globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const raw = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const url = new URL(raw);
    if (url.hostname.endsWith("rapidapi.com")) {
      calls += 1;
      const requested = url.searchParams.get("product");
      const details = requested ? { ...product, id: Number(requested) } : product;
      const body = url.pathname.includes("search") ? { products: [product] } : details;
      return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
    }
    return original(input, init);
  };
  return {
    calls: () => calls,
    restore: () => { globalThis.fetch = original; },
    use: (next, nextStatus = 200) => {
      product = next;
      status = nextStatus;
    },
  };
}

async function seed(db: D1Database, revision = 0, status = "active", price = 5.5): Promise<void> {
  await db.prepare(
    `INSERT INTO watched_products (
      id, retailer_product_id, store_id, name, product_url, current_price, regular_price,
      promotion_type, promotion_kind, in_stock, availability_known, source_label, price_note,
      monitoring_status, notification_eligible, created_at, revision
    ) VALUES ('11111111-1111-4111-8111-111111111111', '1251527', '4166', 'Stored Milk', 'https://www.coles.com.au/product/1251527',
      ?, 6, 'none', 'regular', 1, 1, 'Omkar Hosted API', 'API 报告价，不是 Coles 官方核验价。', ?, 0, ?, ?)`,
  ).bind(price, status, NOW.toISOString(), revision).run();
  await db.prepare(
    `INSERT INTO price_observations (product_id, observed_at, price, regular_price, promotion_type)
     VALUES ('11111111-1111-4111-8111-111111111111', ?, ?, 6, 'none')`,
  ).bind(NOW.toISOString(), price).run();
}

async function tokenOf(preview: { token?: string }): Promise<string> {
  assert.equal(typeof preview.token, "string");
  return preview.token ?? "";
}

test("previews, cancellation and guarded mutations do not call the provider", { timeout: 180000 }, async () => {
  const local = await localD1("guards");
  const fetched = mockOmkar(milk());
  try {
    const env = envOf(local.db);
    await seed(local.db);
    await local.db.prepare(
      `INSERT INTO price_transitions (
        id, observation_key, product_id, store_id, product_name, product_url,
        previous_price, price, price_drop, target_crossed, observed_at, created_at
      ) VALUES ('transition-1', 'transition-1', '11111111-1111-4111-8111-111111111111', '4166', 'Stored Milk',
        'https://www.coles.com.au/product/1251527', 6, 5.5, 1, 0, ?, ?)`,
    ).bind(NOW.toISOString(), NOW.toISOString()).run();
    await local.db.prepare(
      `INSERT INTO notification_outbox (transition_id, status, consent_epoch, created_at, updated_at)
       VALUES ('transition-1', 'queued', 1, ?, ?)`,
    ).bind(NOW.toISOString(), NOW.toISOString()).run();
    await local.db.prepare(
      `INSERT INTO alert_events (id, product_id, kind, price, dedupe_key, created_at)
       VALUES ('event-1', '11111111-1111-4111-8111-111111111111', 'price_drop', 5.5, 'event-1', ?)`,
    ).bind(NOW.toISOString()).run();
    const status = await readManagementStatus(env, {}, NOW);
    assert.equal(status.status, "ok");
    assert.match(status.text, /^状态\n提醒 /);
    assert.match(status.text, /今日查询/);
    assert.equal(status.text.includes("<"), false);
    assert.equal(status.format, "telegram-html-v1");
    assert.match(status.html ?? "", /<b>状态<\/b>/);
    assert.match(status.html ?? "", /今日查询/);
    assert.equal(fetched.calls(), 0);
    const existing = await prepareManagement(env, { operation: "add", argument: "1251527" }, NOW);
    assert.equal(existing.status, "conflict");
    assert.equal(existing.token, undefined);
    const removal = await prepareManagement(env, { operation: "remove", argument: "1251527" }, NOW);
    assert.match(removal.text, /价格历史/);
    assert.match(removal.text, /Stored Milk/);
    assert.match(removal.text, /SKU 1251527/);
    assert.match(removal.text, /已经领取的仍可能发出/);
    assert.equal(removal.text.includes("<b>"), false);
    assert.equal(removal.format, "telegram-html-v1");
    assert.match(removal.html ?? "", /Stored Milk/);
    assert.equal(removal.buttons?.[0]?.text, "取消");
    assert.equal(removal.buttons?.[1]?.text, "确认删除");
    assert.equal(fetched.calls(), 0);
    const removed = await confirmManagement(env, { token: await tokenOf(removal) }, NOW);
    assert.equal(removed.status, "ok");
    assert.equal(await count(local.db, "SELECT COUNT(*) AS n FROM watched_products"), 0);
    assert.equal(await count(local.db, "SELECT COUNT(*) AS n FROM price_observations"), 0);
    assert.equal(await count(local.db, "SELECT COUNT(*) AS n FROM alert_events"), 0);
    assert.equal(await count(local.db, "SELECT COUNT(*) AS n FROM price_transitions"), 1);
    assert.equal(await count(local.db, "SELECT COUNT(*) AS n FROM notification_outbox WHERE status = 'suppressed'"), 1);
    assert.equal(fetched.calls(), 0);
    const cancelled = await prepareManagement(env, { operation: "add", argument: "https://www.coles.com.au/product/1251527" }, NOW);
    assert.equal((await cancelManagement(env, { token: await tokenOf(cancelled) }, NOW)).status, "cancelled");
    assert.equal(await count(local.db, "SELECT COUNT(*) AS n FROM watched_products"), 0);
    assert.equal(fetched.calls(), 0);
    const added = await confirmManagement(env, { token: await tokenOf(cancelled) }, NOW);
    assert.equal(added.status, "cancelled");
    assert.equal(fetched.calls(), 0);
  } finally {
    fetched.restore();
    await local.dispose();
  }
});

test("confirmed add and refresh share the Telegram allowance and fail closed", { timeout: 180000 }, async () => {
  const local = await localD1("provider");
  const fetched = mockOmkar(milk(3.3));
  try {
    const env = envOf(local.db);
    const preview = await prepareManagement(env, { operation: "add", argument: "1251527" }, NOW);
    assert.equal(fetched.calls(), 0);
    const added = await confirmManagement(env, { token: await tokenOf(preview) }, NOW);
    assert.equal(added.status, "ok", added.text);
    assert.match(added.text, /来源时间在 24 小时内/);
    assert.match(added.text, /来源新鲜度是未知/);
    assert.doesNotMatch(added.text, /来源时间未知/);
    assert.equal(fetched.calls(), 1);
    assert.equal(await count(local.db, "SELECT COUNT(*) AS n FROM notification_outbox"), 0);
    assert.equal(await count(local.db, "SELECT COUNT(*) AS n FROM alert_events"), 0);
    assert.equal(await count(local.db, "SELECT COUNT(*) AS n FROM price_observations"), 1);
    const replay = await confirmManagement(env, { token: await tokenOf(preview) }, NOW);
    assert.equal(replay.status, "ok");
    assert.match(replay.text, /已经执行过/);
    assert.equal(fetched.calls(), 1);
    const altered = await confirmManagement(env, { token: `${(preview.token ?? "").slice(0, 21)}A`, extra: true }, NOW);
    assert.equal(altered.status, "invalid");
    const expiredPreview = await prepareManagement(env, {
      operation: "add",
      argument: "https://coles.com.au/product/8150288",
    }, NOW);
    const expired = await confirmManagement(env, { token: await tokenOf(expiredPreview) }, new Date(NOW.getTime() + (5 * 60 * 1000) + 1));
    assert.equal(expired.status, "expired");
    assert.equal(fetched.calls(), 1);
    await local.db.prepare(
      "UPDATE owner_alert_preference SET enabled = 1, epoch = 1, updated_at = ? WHERE id = 1",
    ).bind(NOW.toISOString()).run();
    await local.db.prepare(
      "UPDATE watched_products SET current_price = 5.5, revision = 0 WHERE id = (SELECT id FROM watched_products)",
    ).run();
    const refreshPreview = await prepareManagement(env, { operation: "refresh", argument: "1251527" }, NOW);
    const refreshed = await confirmManagement(env, { token: await tokenOf(refreshPreview) }, NOW);
    assert.equal(refreshed.status, "ok", refreshed.text);
    assert.match(refreshed.text, /来源时间在 24 小时内/);
    assert.match(refreshed.text, /来源新鲜度是未知/);
    assert.equal(fetched.calls(), 2);
    assert.equal(await count(local.db, "SELECT COUNT(*) AS n FROM monitor_attempts"), 0);
    const queued = await count(local.db, "SELECT COUNT(*) AS n FROM notification_outbox WHERE status = 'queued'");
    assert.equal(queued, 1);
    const stalePreview = await prepareManagement(env, { operation: "refresh", argument: "1251527" }, NOW);
    await local.db.prepare("UPDATE watched_products SET revision = revision + 1").run();
    const stale = await confirmManagement(env, { token: await tokenOf(stalePreview) }, NOW);
    assert.equal(stale.status, "conflict");
    assert.equal(fetched.calls(), 2);
    fetched.use(milk(3.3, "2026-11-26T00:00:00.000Z"));
    const staleQuote = await prepareManagement(env, { operation: "refresh", argument: "1251527" }, NOW);
    const rejected = await confirmManagement(env, { token: await tokenOf(staleQuote) }, NOW);
    assert.equal(rejected.status, "rejected");
    assert.match(rejected.text, /24 小时/);
    assert.equal(fetched.calls(), 3);
    fetched.use(milk(), 502);
    const failedPreview = await prepareManagement(env, { operation: "refresh", argument: "1251527" }, NOW);
    const failed = await confirmManagement(env, { token: await tokenOf(failedPreview) }, NOW);
    assert.equal(failed.status, "provider_error");
    const afterFailure = fetched.calls();
    const failedAgain = await confirmManagement(env, { token: await tokenOf(failedPreview) }, NOW);
    assert.notEqual(failedAgain.status, "ok");
    assert.equal(fetched.calls(), afterFailure);
    const fixture = envOf(local.db, { EASYPWS_OMKAR_MODE: "fixture", OMKAR_API_KEY: "" });
    const fixturePreview = await prepareManagement(fixture, { operation: "add", argument: "42" }, NOW);
    const fixtureResult = await confirmManagement(fixture, { token: await tokenOf(fixturePreview) }, NOW);
    assert.equal(fixtureResult.status, "rejected");
    assert.equal(fetched.calls(), afterFailure);
    assert.equal(await count(local.db, "SELECT COUNT(*) AS n FROM watched_products WHERE retailer_product_id = '42'"), 0);
    fetched.use(milk());
    const raceA = await prepareManagement(env, { operation: "add", argument: "8150288" }, NOW);
    const raceB = await prepareManagement(env, { operation: "add", argument: "8150288" }, NOW);
    const [addA, addB] = await Promise.all([
      confirmManagement(env, { token: await tokenOf(raceA) }, NOW),
      confirmManagement(env, { token: await tokenOf(raceB) }, NOW),
    ]);
    assert.equal([addA.status, addB.status].filter((status) => status === "ok").length, 1);
    assert.equal(await count(local.db, "SELECT COUNT(*) AS n FROM watched_products WHERE retailer_product_id = '8150288'"), 1);
    const ambiguous = await prepareManagement(env, { operation: "target", argument: "1251527 4.50" }, NOW);
    const ambiguousToken = await tokenOf(ambiguous);
    const ambiguousDigest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(ambiguousToken));
    const digestHex = [...new Uint8Array(ambiguousDigest)].map((part) => part.toString(16).padStart(2, "0")).join("");
    await local.db.prepare(
      "UPDATE telegram_management_intents SET status = 'claimed' WHERE token_digest = ?",
    ).bind(digestHex).run();
    const unknown = await confirmManagement(env, { token: ambiguousToken }, NOW);
    assert.equal(unknown.status, "unknown");
    const raceCalls = fetched.calls() - afterFailure;
    assert.ok(raceCalls === 1 || raceCalls === 2, `provider calls ${raceCalls}`);
  } finally {
    fetched.restore();
    await local.dispose();
  }
});

test("quota, races, consent and additive migration stay bounded", { timeout: 180000 }, async () => {
  const local = await localD1("races");
  const fetched = mockOmkar(milk());
  try {
    const env = envOf(local.db);
    const day = sydneyDay(NOW);
    for (let index = 0; index < 5; index += 1) {
      const key = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`seed-${index}`));
      const requestKey = [...new Uint8Array(key)].map((part) => part.toString(16).padStart(2, "0")).join("");
      await local.db.prepare(
        `INSERT INTO telegram_query_reservations (request_key, sydney_day, operation, created_at)
         VALUES (?, ?, 'search', ?)`,
      ).bind(requestKey, day, NOW.toISOString()).run();
    }
    const blockedPreview = await prepareManagement(env, { operation: "add", argument: "1251527" }, NOW);
    const blocked = await confirmManagement(env, { token: await tokenOf(blockedPreview) }, NOW);
    assert.equal(blocked.status, "quota");
    assert.equal(fetched.calls(), 0);
    const later = new Date("2026-11-28T14:00:00.000Z");
    const rolled = await prepareManagement(env, { operation: "add", argument: "1251527" }, later);
    const added = await confirmManagement(env, { token: await tokenOf(rolled) }, later);
    assert.equal(added.status, "ok", added.text);
    assert.equal(fetched.calls(), 1);
    const first = await prepareManagement(env, { operation: "pause", argument: "1251527" }, later);
    const second = await prepareManagement(env, { operation: "pause", argument: "1251527" }, later);
    const [pauseA, pauseB] = await Promise.all([
      confirmManagement(env, { token: await tokenOf(first) }, later),
      confirmManagement(env, { token: await tokenOf(second) }, later),
    ]);
    const pauseStatuses = [pauseA.status, pauseB.status].sort();
    assert.deepEqual(pauseStatuses, ["conflict", "ok"]);
    assert.equal(fetched.calls(), 1);
    const paused = await local.db.prepare(
      "SELECT monitoring_status, revision FROM watched_products WHERE retailer_product_id = '1251527'",
    ).first<{ monitoring_status: string; revision: number }>();
    assert.equal(paused?.monitoring_status, "paused");
    const resume = await prepareManagement(env, { operation: "resume", argument: "1251527" }, later);
    assert.equal((await confirmManagement(env, { token: await tokenOf(resume) }, later)).status, "ok");
    assert.equal(fetched.calls(), 1);
    const same = await prepareManagement(env, { operation: "resume", argument: "1251527" }, later);
    const revisionBefore = await local.db.prepare("SELECT revision FROM watched_products").first<{ revision: number }>();
    assert.equal((await confirmManagement(env, { token: await tokenOf(same) }, later)).status, "ok");
    const revisionAfter = await local.db.prepare("SELECT revision FROM watched_products").first<{ revision: number }>();
    assert.equal(revisionAfter?.revision, revisionBefore?.revision);
    const contested = await prepareManagement(env, { operation: "pause", argument: "1251527" }, later);
    const contestedToken = await tokenOf(contested);
    const callsBeforeContest = fetched.calls();
    const [contestedConfirm, contestedCancel] = await Promise.all([
      confirmManagement(env, { token: contestedToken }, later),
      cancelManagement(env, { token: contestedToken }, later),
    ]);
    assert.equal(fetched.calls(), callsBeforeContest);
    const contestedRow = await local.db.prepare(
      "SELECT monitoring_status, revision FROM watched_products WHERE retailer_product_id = '1251527'",
    ).first<{ monitoring_status: string; revision: number }>();
    if (contestedConfirm.status === "ok") {
      assert.equal(contestedCancel.status, "unknown");
      assert.equal(contestedRow?.monitoring_status, "paused");
      const restore = await prepareManagement(env, { operation: "resume", argument: "1251527" }, later);
      assert.equal((await confirmManagement(env, { token: await tokenOf(restore) }, later)).status, "ok");
    } else {
      assert.equal(contestedConfirm.status, "cancelled");
      assert.equal(contestedCancel.status, "cancelled");
      assert.equal(contestedRow?.monitoring_status, "active");
      assert.equal(contestedRow?.revision, revisionAfter?.revision);
    }
    assert.equal(fetched.calls(), callsBeforeContest);
    const epochBefore = await local.db.prepare("SELECT epoch FROM owner_alert_preference WHERE id = 1").first<{ epoch: number }>();
    const enable = await prepareManagement(env, { operation: "alerts", argument: "on" }, later);
    assert.equal((await confirmManagement(env, { token: await tokenOf(enable) }, later)).status, "ok");
    const epochAfter = await local.db.prepare("SELECT epoch, enabled FROM owner_alert_preference WHERE id = 1").first<{ epoch: number; enabled: number }>();
    assert.equal(epochAfter?.enabled, 1);
    assert.equal(epochAfter?.epoch, (epochBefore?.epoch ?? 0) + 1);
    const again = await prepareManagement(env, { operation: "alerts", argument: "on" }, later);
    assert.equal((await confirmManagement(env, { token: await tokenOf(again) }, later)).status, "ok");
    const epochSame = await local.db.prepare("SELECT epoch FROM owner_alert_preference WHERE id = 1").first<{ epoch: number }>();
    assert.equal(epochSame?.epoch, epochAfter?.epoch);
    await local.db.prepare(
      `INSERT INTO notification_outbox (transition_id, status, consent_epoch, created_at, updated_at)
       VALUES ('still-queued', 'queued', ?, ?, ?)`,
    ).bind(epochSame?.epoch ?? 0, later.toISOString(), later.toISOString()).run();
    const disable = await prepareManagement(env, { operation: "alerts", argument: "off" }, later);
    assert.equal((await confirmManagement(env, { token: await tokenOf(disable) }, later)).status, "ok");
    assert.equal(await count(local.db, "SELECT COUNT(*) AS n FROM notification_outbox WHERE status = 'queued'"), 0);
    assert.equal(fetched.calls(), 1);
    const productId = (await local.db.prepare("SELECT id FROM watched_products").first<{ id: string }>())?.id;
    const removePreview = await prepareManagement(env, { operation: "remove", argument: "1251527" }, later);
    await local.db.prepare("DELETE FROM watched_products WHERE id = ?").bind(productId).run();
    await local.db.prepare(
      `INSERT INTO watched_products (
        id, retailer_product_id, store_id, name, product_url, promotion_type, promotion_kind,
        in_stock, availability_known, source_label, price_note, monitoring_status,
        notification_eligible, created_at, revision
      ) VALUES ('22222222-2222-4222-8222-222222222222', '1251527', '4166', 'Readded', 'https://www.coles.com.au/product/1251527',
        'none', 'regular', 1, 1, 'Omkar Hosted API', 'API 报告价，不是 Coles 官方核验价。', 'active', 0, ?, 0)`,
    ).bind(later.toISOString()).run();
    const aba = await confirmManagement(env, { token: await tokenOf(removePreview) }, later);
    assert.equal(aba.status, "conflict");
    const survivor = await local.db.prepare("SELECT id, name FROM watched_products").first<{ id: string; name: string }>();
    assert.equal(survivor?.id, "22222222-2222-4222-8222-222222222222");
    assert.equal(survivor?.name, "Readded");
    const sql = (await readFile(resolve(here, "../migrations/0006_management_intents.sql"), "utf8")).replaceAll("\r", "");
    for (const part of sql.split(";").map((item) => item.trim()).filter((item) => item.length > 0)) {
      const statement = part.split("\n").filter((line) => !line.trim().startsWith("--")).join(" ");
      if (statement.trim().length > 0) {
        await local.db.exec(statement);
      }
    }
    assert.equal((await local.db.prepare("SELECT name FROM watched_products").first<{ name: string }>())?.name, "Readded");
    const searchKey = await crypto.subtle.digest("SHA-256", new TextEncoder().encode("cache-search"));
    const requestKey = [...new Uint8Array(searchKey)].map((part) => part.toString(16).padStart(2, "0")).join("");
    const searchNow = later;
    const firstSearch = await runPriceQuery(env, { operation: "search", argument: "milk", requestKey }, searchNow);
    assert.equal(firstSearch.status, "ok");
    const secondKeyBytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode("cache-search-2"));
    const secondKey = [...new Uint8Array(secondKeyBytes)].map((part) => part.toString(16).padStart(2, "0")).join("");
    const cached = await runPriceQuery(env, { operation: "search", argument: "milk", requestKey: secondKey }, searchNow);
    assert.equal(cached.status, "ok");
    const reservations = await count(
      local.db,
      "SELECT COUNT(*) AS n FROM telegram_query_reservations WHERE request_key IN (?, ?)",
      requestKey,
      secondKey,
    );
    assert.equal(reservations, 1);
    assert.equal(fetched.calls(), 2);
  } finally {
    fetched.restore();
    await local.dispose();
  }
});

test("R1 guards null targets, deletion, clocks and confirmation bounds", { timeout: 180000 }, async () => {
  const local = await localD1("r1");
  const fetched = mockOmkar(milk());
  const productId = "33333333-3333-4333-8333-333333333333";
  try {
    const env = envOf(local.db);
    await local.db.prepare(
      `INSERT INTO watched_products (
        id, retailer_product_id, store_id, name, product_url, promotion_type, promotion_kind,
        in_stock, availability_known, source_label, price_note, monitoring_status,
        notification_eligible, created_at, revision, target_price
      ) VALUES (?, '300', '4166', 'Target Milk', 'https://www.coles.com.au/product/300',
        'none', 'regular', 1, 1, 'Omkar Hosted API', 'API 报告价，不是 Coles 官方核验价。', 'active', 0, ?, 0, NULL)`,
    ).bind(productId, NOW.toISOString()).run();
    assert.equal(await setTargetAtRevision(env, productId, 0, 4.5), "updated");
    assert.equal(await setTargetAtRevision(env, productId, 1, 4.5), "unchanged");
    assert.equal(await setTargetAtRevision(env, productId, 1, 2), "updated");
    assert.equal(await setTargetAtRevision(env, productId, 2, null), "updated");
    assert.equal(await setTargetAtRevision(env, productId, 3, null), "unchanged");
    assert.equal(await setTargetAtRevision(env, productId, 0, 9), "conflict");
    const target = await local.db.prepare(
      "SELECT target_price, revision FROM watched_products WHERE id = ?",
    ).bind(productId).first<{ target_price: number | null; revision: number }>();
    assert.equal(target?.target_price, null);
    assert.equal(target?.revision, 3);
    assert.equal(await count(local.db, "SELECT COUNT(*) AS n FROM alert_events"), 0);
    assert.equal(fetched.calls(), 0);

    const removalId = "44444444-4444-4444-8444-444444444444";
    await local.db.prepare(
      `INSERT INTO watched_products (
        id, retailer_product_id, store_id, name, product_url, promotion_type, promotion_kind,
        in_stock, availability_known, source_label, price_note, monitoring_status,
        notification_eligible, created_at, revision
      ) VALUES (?, '301', '4166', 'Delete Milk', 'https://www.coles.com.au/product/301',
        'none', 'regular', 1, 1, 'Omkar Hosted API', 'API 报告价，不是 Coles 官方核验价。', 'active', 0, ?, 4)`,
    ).bind(removalId, NOW.toISOString()).run();
    for (let index = 0; index < 6; index += 1) {
      await local.db.prepare(
        "INSERT INTO price_observations (product_id, observed_at, price, promotion_type) VALUES (?, ?, ?, 'none')",
      ).bind(removalId, NOW.toISOString(), 1 + index).run();
    }
    for (let index = 0; index < 3; index += 1) {
      await local.db.prepare(
        "INSERT INTO alert_events (id, product_id, kind, price, dedupe_key, created_at) VALUES (?, ?, 'price_drop', 1, ?, ?)",
      ).bind(`event-${index}`, removalId, `dedupe-${index}`, NOW.toISOString()).run();
    }
    for (const status of ["queued", "queued", "sending", "sent"] as const) {
      const transition = `transition-${status}-${status === "queued" ? crypto.randomUUID() : status}`;
      await local.db.prepare(
        `INSERT INTO price_transitions (
          id, observation_key, product_id, store_id, product_name, product_url,
          previous_price, price, price_drop, target_crossed, observed_at, created_at
        ) VALUES (?, ?, ?, '4166', 'Delete Milk', 'https://www.coles.com.au/product/301', 2, 1, 1, 0, ?, ?)`,
      ).bind(transition, transition, removalId, NOW.toISOString(), NOW.toISOString()).run();
      await local.db.prepare(
        "INSERT INTO notification_outbox (transition_id, status, created_at, updated_at) VALUES (?, ?, ?, ?)",
      ).bind(transition, status, NOW.toISOString(), NOW.toISOString()).run();
    }
    assert.equal(await removeItemAtRevision(env, removalId, 3), "conflict");
    assert.equal(await count(local.db, "SELECT COUNT(*) AS n FROM price_observations WHERE product_id = ?", removalId), 6);
    assert.equal(await removeItemAtRevision(env, removalId, 4), "removed");
    assert.equal(await count(local.db, "SELECT COUNT(*) AS n FROM watched_products WHERE id = ?", removalId), 0);
    assert.equal(await count(local.db, "SELECT COUNT(*) AS n FROM price_observations WHERE product_id = ?", removalId), 0);
    assert.equal(await count(local.db, "SELECT COUNT(*) AS n FROM alert_events WHERE product_id = ?", removalId), 0);
    assert.equal(await count(local.db, "SELECT COUNT(*) AS n FROM price_transitions WHERE product_id = ?", removalId), 4);
    assert.equal(await count(local.db, "SELECT COUNT(*) AS n FROM notification_outbox WHERE status = 'queued'"), 0);
    assert.equal(await count(local.db, "SELECT COUNT(*) AS n FROM notification_outbox WHERE status = 'sending'"), 1);
    assert.equal(await count(local.db, "SELECT COUNT(*) AS n FROM notification_outbox WHERE status = 'sent'"), 1);
    assert.equal(await count(local.db, "SELECT COUNT(*) AS n FROM notification_outbox WHERE status = 'suppressed'"), 2);

    const keptId = "55555555-5555-4555-8555-555555555555";
    await local.db.prepare(
      `INSERT INTO watched_products (
        id, retailer_product_id, store_id, name, product_url, promotion_type, promotion_kind,
        in_stock, availability_known, source_label, price_note, monitoring_status,
        notification_eligible, created_at, revision
      ) VALUES (?, '302', '4166', 'Kept', 'https://www.coles.com.au/product/302',
        'none', 'regular', 1, 1, 'Omkar Hosted API', 'note', 'active', 0, ?, 1)`,
    ).bind(keptId, NOW.toISOString()).run();
    await local.db.prepare(
      "INSERT INTO price_observations (product_id, observed_at, price, promotion_type) VALUES (?, ?, 1, 'none')",
    ).bind(keptId, NOW.toISOString()).run();
    await assert.rejects(() => local.db.batch([
      ...watchedRemovalStatements(env, keptId, 1, crypto.randomUUID(), NOW.toISOString()),
      local.db.prepare("INSERT INTO watched_products (id, retailer_product_id) VALUES ('bad', NULL)"),
    ]));
    assert.equal(await count(local.db, "SELECT COUNT(*) AS n FROM watched_products WHERE id = ?", keptId), 1);
    assert.equal(await count(local.db, "SELECT COUNT(*) AS n FROM price_observations WHERE product_id = ?", keptId), 1);

    const emptyId = "66666666-6666-4666-8666-666666666666";
    await local.db.prepare(
      `INSERT INTO watched_products (
        id, retailer_product_id, store_id, name, product_url, promotion_type, promotion_kind,
        in_stock, availability_known, source_label, price_note, monitoring_status,
        notification_eligible, created_at, revision
      ) VALUES (?, '310', '4166', 'Empty', 'https://www.coles.com.au/product/310',
        'none', 'regular', 1, 1, 'Omkar Hosted API', 'note', 'active', 0, ?, 0)`,
    ).bind(emptyId, NOW.toISOString()).run();
    assert.equal(await removeItemAtRevision(env, emptyId, 0), "removed");
    assert.equal(await count(local.db, "SELECT COUNT(*) AS n FROM watched_products WHERE id = ?", emptyId), 0);

    const replacedId = "77777777-7777-4777-8777-777777777777";
    const newerId = "88888888-8888-4888-8888-888888888888";
    await local.db.prepare(
      `INSERT INTO watched_products (
        id, retailer_product_id, store_id, name, product_url, promotion_type, promotion_kind,
        in_stock, availability_known, source_label, price_note, monitoring_status,
        notification_eligible, created_at, revision
      ) VALUES (?, '309', '4166', 'Old', 'https://www.coles.com.au/product/309',
        'none', 'regular', 1, 1, 'Omkar Hosted API', 'note', 'active', 0, ?, 1)`,
    ).bind(replacedId, NOW.toISOString()).run();
    await local.db.prepare(
      "INSERT INTO price_observations (product_id, observed_at, price, promotion_type) VALUES (?, ?, 1, 'none')",
    ).bind(replacedId, NOW.toISOString()).run();
    assert.equal(await removeItemAtRevision(env, replacedId, 1), "removed");
    await local.db.prepare(
      `INSERT INTO watched_products (
        id, retailer_product_id, store_id, name, product_url, promotion_type, promotion_kind,
        in_stock, availability_known, source_label, price_note, monitoring_status,
        notification_eligible, created_at, revision
      ) VALUES (?, '309', '4166', 'Newer', 'https://www.coles.com.au/product/309',
        'none', 'regular', 1, 1, 'Omkar Hosted API', 'note', 'active', 0, ?, 0)`,
    ).bind(newerId, NOW.toISOString()).run();
    await local.db.prepare(
      "INSERT INTO price_observations (product_id, observed_at, price, promotion_type) VALUES (?, ?, 2, 'none')",
    ).bind(newerId, NOW.toISOString()).run();
    assert.equal(await removeItemAtRevision(env, replacedId, 1), "conflict");
    assert.equal(await count(local.db, "SELECT COUNT(*) AS n FROM watched_products WHERE id = ?", newerId), 1);
    assert.equal(await count(local.db, "SELECT COUNT(*) AS n FROM price_observations WHERE product_id = ?", newerId), 1);

    let responded = false;
    let throwOnce = false;
    let thrown = 0;
    const claimAt = NOW;
    const retrievedAt = new Date(claimAt.getTime() + 10_000);
    const staleSource = new Date(claimAt.getTime() - SOURCE_CURRENT_WINDOW_MS + 5_000).toISOString();
    fetched.use({ ...milk(3.3, staleSource), id: 303 });
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (input, init) => {
      if (throwOnce) {
        throwOnce = false;
        thrown += 1;
        responded = true;
        throw new Error("timeout");
      }
      responded = true;
      return originalFetch(input, init);
    };
    const clock = () => (responded ? retrievedAt : claimAt);
    const stalePreview = await prepareManagement(env, { operation: "add", argument: "303" }, claimAt);
    const stale = await confirmManagement(env, { token: await tokenOf(stalePreview) }, clock);
    assert.equal(stale.status, "rejected", stale.text);
    assert.equal(await count(local.db, "SELECT COUNT(*) AS n FROM watched_products WHERE retailer_product_id = '303'"), 0);
    assert.equal(fetched.calls(), 1);
    const callsAfterStale = fetched.calls();
    const again = await confirmManagement(env, { token: await tokenOf(stalePreview) }, claimAt);
    assert.notEqual(again.status, "ok");
    assert.equal(fetched.calls(), callsAfterStale);

    responded = false;
    fetched.use({ ...milk(3.3), id: 304, last_updated: undefined });
    const unknownPreview = await prepareManagement(env, { operation: "add", argument: "304" }, claimAt);
    const unknownSource = await confirmManagement(env, { token: await tokenOf(unknownPreview) }, clock);
    assert.equal(unknownSource.status, "ok", unknownSource.text);
    assert.match(unknownSource.text, /来源时间未知/);
    assert.match(unknownSource.text, /来源新鲜度是未知/);
    assert.doesNotMatch(unknownSource.text, /来源时间在 24 小时内/);
    const storedRetrieval = await local.db.prepare(
      "SELECT retrieved_at FROM watched_products WHERE retailer_product_id = '304'",
    ).first<{ retrieved_at: string }>();
    assert.equal(storedRetrieval?.retrieved_at, retrievedAt.toISOString());

    responded = false;
    fetched.use({
      ...milk(3.3),
      id: 305,
      pricing: { currency: "AUD", price: "nope", was_price: null, is_on_special: false },
    });
    const invalidPreview = await prepareManagement(env, { operation: "add", argument: "305" }, claimAt);
    const invalidPrice = await confirmManagement(env, { token: await tokenOf(invalidPreview) }, clock);
    assert.equal(invalidPrice.status, "rejected", invalidPrice.text);
    assert.doesNotMatch(invalidPrice.text, /已加入/);
    assert.equal(await count(local.db, "SELECT COUNT(*) AS n FROM watched_products WHERE retailer_product_id = '305'"), 0);

    responded = false;
    throwOnce = true;
    fetched.use({ ...milk(3.3, retrievedAt.toISOString()), id: 306 });
    const crashPreview = await prepareManagement(env, { operation: "add", argument: "306" }, claimAt);
    const crashed = await confirmManagement(env, { token: await tokenOf(crashPreview) }, clock);
    assert.equal(crashed.status, "provider_error", crashed.text);
    assert.equal(thrown, 1);
    assert.equal(await count(local.db, "SELECT COUNT(*) AS n FROM watched_products WHERE retailer_product_id = '306'"), 0);
    const callsAfterCrash = fetched.calls();
    const crashedAgain = await confirmManagement(env, { token: await tokenOf(crashPreview) }, claimAt);
    assert.notEqual(crashedAgain.status, "ok");
    assert.equal(thrown, 1);
    assert.equal(fetched.calls(), callsAfterCrash);

    responded = false;
    fetched.use({
      ...milk(3.3, new Date(retrievedAt.getTime() + 6 * 60 * 1000).toISOString()),
      id: 308,
    });
    const futurePreview = await prepareManagement(env, { operation: "add", argument: "308" }, claimAt);
    const futureSource = await confirmManagement(env, { token: await tokenOf(futurePreview) }, clock);
    assert.equal(futureSource.status, "ok", futureSource.text);
    assert.match(futureSource.text, /来源时间未知/);
    assert.match(futureSource.text, /来源新鲜度是未知/);

    let expiryReads = 0;
    const expiryPreview = await prepareManagement(env, { operation: "target", argument: "300 1.25" }, NOW);
    const expired = await confirmManagement(env, { token: await tokenOf(expiryPreview) }, () => {
      expiryReads += 1;
      return expiryReads === 1 ? NOW : new Date(NOW.getTime() + 5 * 60 * 1000 + 1);
    });
    assert.equal(expired.status, "expired", expired.text);
    assert.equal((await local.db.prepare(
      "SELECT revision, target_price FROM watched_products WHERE id = ?",
    ).bind(productId).first<{ revision: number; target_price: number | null }>())?.revision, 3);

    const beforeRace = fetched.calls();
    const racePreview = await prepareManagement(env, { operation: "target", argument: "300 4.50" }, NOW);
    const raceToken = await tokenOf(racePreview);
    const [left, right] = await Promise.all([
      confirmManagement(env, { token: raceToken }, NOW),
      confirmManagement(env, { token: raceToken }, NOW),
    ]);
    const executed = [left, right].filter((item) => item.text.includes("目标价已更新"));
    const replayed = [left, right].filter((item) => item.text.includes("已经执行过") || item.text.includes("请先查看"));
    assert.equal(executed.length, 1);
    assert.equal(replayed.length, 1);
    const raced = await local.db.prepare(
      "SELECT revision, target_price FROM watched_products WHERE id = ?",
    ).bind(productId).first<{ revision: number; target_price: number }>();
    assert.equal(raced?.revision, 4);
    assert.equal(raced?.target_price, 4.5);
    assert.equal(fetched.calls(), beforeRace);

    const full = await local.db.prepare(
      "SELECT COUNT(*) AS n FROM telegram_management_intents WHERE status = 'pending' AND expires_at > ?",
    ).bind(NOW.toISOString()).first<{ n: number }>();
    for (let index = full?.n ?? 0; index < 7; index += 1) {
      await local.db.prepare(
        `INSERT INTO telegram_management_intents (
          token_digest, operation, argument_digest, payload, store_id, status, created_at, expires_at
        ) VALUES (?, 'pause', ?, '{}', '4166', 'pending', ?, ?)`,
      ).bind(`digest-${index}`, `argument-${index}`, NOW.toISOString(), new Date(NOW.getTime() + 60_000).toISOString()).run();
    }
    const [firstCap, secondCap] = await Promise.all([
      prepareManagement(env, { operation: "pause", argument: "300" }, NOW),
      prepareManagement(env, { operation: "pause", argument: "300" }, NOW),
    ]);
    const created = [firstCap, secondCap].filter((item) => item.status === "preview");
    assert.equal(created.length, 1);
    assert.equal(await count(local.db, "SELECT COUNT(*) AS n FROM telegram_management_intents WHERE status = 'pending' AND expires_at > ?", NOW.toISOString()), 8);
    const blocked = await prepareManagement(env, { operation: "pause", argument: "300" }, NOW);
    assert.equal(blocked.status, "rejected");
    assert.equal(blocked.token, undefined);

    const oldClaim = new Date(NOW.getTime() - 16 * 60 * 1000).toISOString();
    await local.db.prepare(
      `INSERT INTO telegram_management_intents (
        token_digest, operation, argument_digest, payload, store_id, status, created_at, expires_at, claimed_at
      ) VALUES ('abandoned-digest', 'pause', 'abandoned', '{}', '4166', 'claimed', ?, ?, ?)`,
    ).bind(oldClaim, new Date(NOW.getTime() + 60_000).toISOString(), oldClaim).run();
    const recentClaim = NOW.toISOString();
    await local.db.prepare(
      `INSERT INTO telegram_management_intents (
        token_digest, operation, argument_digest, payload, store_id, status, created_at, expires_at, claimed_at
      ) VALUES ('recent-claim', 'pause', 'recent', '{}', '4166', 'claimed', ?, ?, ?)`,
    ).bind(recentClaim, new Date(NOW.getTime() + 60_000).toISOString(), recentClaim).run();
    await prepareManagement(env, { operation: "pause", argument: "999" }, NOW);
    const abandoned = await local.db.prepare(
      "SELECT status, finished_at FROM telegram_management_intents WHERE token_digest = 'abandoned-digest'",
    ).first<{ status: string; finished_at: string | null }>();
    assert.equal(abandoned?.status, "unknown");
    assert.equal(typeof abandoned?.finished_at, "string");
    const recent = await local.db.prepare(
      "SELECT status, finished_at FROM telegram_management_intents WHERE token_digest = 'recent-claim'",
    ).first<{ status: string; finished_at: string | null }>();
    assert.equal(recent?.status, "claimed");
    assert.equal(recent?.finished_at, null);
  } finally {
    fetched.restore();
    await local.dispose();
  }
});

test("ambiguous confirmation results do not issue a token or repeat a claim", async () => {
  const steps: string[] = [];
  const db = {
    prepare(sql: string) {
      const statement = {
        bind() {
          return statement;
        },
        async run() {
          steps.push(sql);
          const changes = sql.includes("SET status = 'claimed'") ? 2 : sql.startsWith("INSERT") ? 2 : 0;
          return { meta: { changes } };
        },
        async first() {
          if (sql.includes("FROM watched_products")) {
            return {
              id: "33333333-3333-4333-8333-333333333333",
              revision: 0,
              target_price: null,
              current_price: 1,
              monitoring_status: "active",
            };
          }
          return {
            status: "claimed",
            operation: "pause",
            argument_digest: "x",
            payload: "{}",
            store_id: "4166",
            expected_product_id: null,
            expected_revision: null,
            expected_consent_epoch: null,
            outcome: null,
          };
        },
        async all() {
          return { results: [] };
        },
      };
      return statement;
    },
    async batch() {
      return [{ meta: { changes: 0 } }, { meta: { changes: 0 } }, { meta: { changes: 0 } }];
    },
  } as unknown as D1Database;
  const prepared = await prepareManagement(envOf(db), { operation: "pause", argument: "300" }, NOW);
  assert.equal(prepared.status, "unknown");
  assert.equal(prepared.token, undefined);
  assert.match(prepared.text, /请先查看/);
  const claimed = await confirmManagement(envOf(db), { token: "abcdefghijklmnopqrstuv" }, NOW);
  assert.equal(claimed.status, "unknown");
  assert.match(claimed.text, /请先查看/);
  assert.equal(steps.some((sql) => sql.includes("SET target_price")), false);
});

const ABANDON_WINDOW_MS = 15 * 60 * 1000;
const REJECTED_URLS = [
  "http://www.coles.com.au/product/1251527",
  "https://user:pass@www.coles.com.au/product/1251527",
  "https://www.coles.com.au:8443/product/1251527",
  "https://evil.coles.com.au/product/1251527",
  "https://www.coles.com.au/product/1251527?store=584",
  "https://www.coles.com.au/product/1251527#frag",
  "javascript:alert(1)",
  "https://www.coles.com.au/product/0123",
];

function wrapDb(
  db: D1Database,
  intercept: {
    afterFirst?: (sql: string) => Promise<void>;
    afterRun?: (sql: string, result: D1Result) => D1Result | undefined;
  },
): D1Database {
  const inner = new WeakMap<object, D1PreparedStatement>();
  let firstArmed = true;
  let runArmed = true;
  const wrap = (sql: string, statement: D1PreparedStatement): D1PreparedStatement => {
    const proxy = new Proxy(statement, {
      get(target, prop, receiver) {
        if (prop === "bind") {
          return (...args: unknown[]) => wrap(sql, target.bind(...(args as never[])));
        }
        if (prop === "first") {
          return async (...args: unknown[]) => {
            const result = await target.first(...(args as []));
            if (
              firstArmed
              && intercept.afterFirst
              && sql.includes("FROM telegram_management_intents WHERE token_digest")
            ) {
              firstArmed = false;
              await intercept.afterFirst(sql);
            }
            return result;
          };
        }
        if (prop === "run") {
          return async () => {
            const result = await target.run();
            if (runArmed && intercept.afterRun) {
              const replacement = intercept.afterRun(sql, result);
              if (replacement) {
                runArmed = false;
                return replacement;
              }
            }
            return result;
          };
        }
        const value: unknown = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    inner.set(proxy, statement);
    return proxy as D1PreparedStatement;
  };
  return {
    prepare(sql: string) {
      return wrap(sql, db.prepare(sql));
    },
    batch(statements: D1PreparedStatement[]) {
      return db.batch(statements.map((statement) => inner.get(statement) ?? statement));
    },
    exec(sql: string) {
      return db.exec(sql);
    },
  } as D1Database;
}

async function sha256(value: string): Promise<string> {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return [...new Uint8Array(bytes)].map((part) => part.toString(16).padStart(2, "0")).join("");
}

async function watchProduct(db: D1Database, id: string, sku: string, price = 5.5): Promise<void> {
  await db.prepare(
    `INSERT INTO watched_products (
      id, retailer_product_id, store_id, name, product_url, current_price, promotion_type, promotion_kind,
      in_stock, availability_known, source_label, price_note, monitoring_status,
      notification_eligible, created_at, revision
    ) VALUES (?, ?, '4166', 'Fence', ?, ?, 'none', 'regular', 1, 1, 'Omkar Hosted API', 'note', 'active', 0, ?, 0)`,
  ).bind(id, sku, `https://www.coles.com.au/product/${sku}`, price, NOW.toISOString()).run();
  await db.prepare(
    "INSERT INTO price_observations (product_id, observed_at, price, promotion_type) VALUES (?, ?, ?, 'none')",
  ).bind(id, NOW.toISOString(), price).run();
}

async function plantIntent(
  db: D1Database,
  digest: string,
  operation: string,
  status: string,
  deadline: string | null,
): Promise<void> {
  await db.prepare(
    `INSERT INTO telegram_management_intents (
      token_digest, operation, argument_digest, payload, store_id,
      status, created_at, expires_at, claimed_at, execution_deadline
    ) VALUES (?, ?, 'digest', '{}', '4166', ?, ?, ?, ?, ?)`,
  ).bind(
    digest,
    operation,
    status,
    NOW.toISOString(),
    new Date(NOW.getTime() + 60_000).toISOString(),
    NOW.toISOString(),
    deadline,
  ).run();
}

test("R2 rechecks source age at the write and rejects a malformed Coles URL", { timeout: 180000 }, async () => {
  const local = await localD1("r2-age");
  const fetched = mockOmkar(milk());
  try {
    const env = envOf(local.db);
    for (const argument of REJECTED_URLS) {
      const preview = await prepareManagement(env, { operation: "add", argument }, NOW);
      assert.equal(preview.status, "invalid", argument);
      assert.equal(preview.token, undefined);
    }
    const accepted = await prepareManagement(env, {
      operation: "add",
      argument: "https://www.coles.com.au/product/v-energy-1251527/",
    }, NOW);
    assert.equal(accepted.status, "preview", accepted.text);
    assert.equal(fetched.calls(), 0);
    await cancelManagement(env, { token: await tokenOf(accepted) }, NOW);

    let responded = false;
    let afterFetch = 0;
    const writeAt = new Date(NOW.getTime() + 10_000);
    const source = new Date(NOW.getTime() - SOURCE_CURRENT_WINDOW_MS + 1_000).toISOString();
    const mocked = globalThis.fetch;
    globalThis.fetch = async (input, init) => {
      const raw = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (new URL(raw).hostname.endsWith("rapidapi.com")) {
        responded = true;
      }
      return mocked(input, init);
    };
    const clock = () => {
      if (!responded) {
        return NOW;
      }
      afterFetch += 1;
      return afterFetch === 1 ? NOW : writeAt;
    };
    fetched.use({ ...milk(3.3, source), id: 401 });
    const addPreview = await prepareManagement(env, { operation: "add", argument: "401" }, NOW);
    const crossed = await confirmManagement(env, { token: await tokenOf(addPreview) }, clock);
    assert.equal(crossed.status, "rejected", crossed.text);
    assert.match(crossed.text, /超过 24 小时/);
    assert.equal(afterFetch >= 2, true);
    assert.equal(await count(local.db, "SELECT COUNT(*) AS n FROM watched_products WHERE retailer_product_id = '401'"), 0);
    assert.equal(await count(local.db, "SELECT COUNT(*) AS n FROM price_observations WHERE product_id IN (SELECT id FROM watched_products WHERE retailer_product_id = '401')"), 0);
    assert.equal(await count(local.db, "SELECT COUNT(*) AS n FROM telegram_query_reservations"), 1);
    const callsAfterAdd = fetched.calls();
    const repeated = await confirmManagement(env, { token: await tokenOf(addPreview) }, NOW);
    assert.notEqual(repeated.status, "ok");
    assert.equal(fetched.calls(), callsAfterAdd);
    assert.equal(await count(local.db, "SELECT COUNT(*) AS n FROM telegram_query_reservations"), 1);

    const refreshId = "40240240-2402-4402-8402-402402402402";
    await watchProduct(local.db, refreshId, "402");
    responded = false;
    afterFetch = 0;
    fetched.use({ ...milk(3.3, source), id: 402 });
    const refreshPreview = await prepareManagement(env, { operation: "refresh", argument: "402" }, NOW);
    const refreshCrossed = await confirmManagement(env, { token: await tokenOf(refreshPreview) }, clock);
    assert.equal(refreshCrossed.status, "rejected", refreshCrossed.text);
    assert.match(refreshCrossed.text, /超过 24 小时/);
    const stored = await local.db.prepare(
      "SELECT current_price, revision FROM watched_products WHERE id = ?",
    ).bind(refreshId).first<{ current_price: number; revision: number }>();
    assert.equal(stored?.current_price, 5.5);
    assert.equal(stored?.revision, 0);
    assert.equal(await count(local.db, "SELECT COUNT(*) AS n FROM price_observations WHERE product_id = ?", refreshId), 1);
    assert.equal(await count(local.db, "SELECT COUNT(*) AS n FROM alert_events"), 0);
    assert.equal(await count(local.db, "SELECT COUNT(*) AS n FROM telegram_query_reservations"), 2);
    const callsAfterRefresh = fetched.calls();
    const refreshAgain = await confirmManagement(env, { token: await tokenOf(refreshPreview) }, NOW);
    assert.notEqual(refreshAgain.status, "ok");
    assert.equal(fetched.calls(), callsAfterRefresh);
  } finally {
    fetched.restore();
    await local.dispose();
  }
});

test("R2 fences a resumed claim and an ambiguous finish", { timeout: 180000 }, async () => {
  const local = await localD1("r2-fence");
  const fetched = mockOmkar(milk());
  const env = envOf(local.db);
  let holdGate: Promise<void> | null = null;
  let holdEntered: (() => void) | null = null;
  const mocked = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const raw = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (holdGate && new URL(raw).hostname.endsWith("rapidapi.com")) {
      const pending = mocked(input, init);
      holdEntered?.();
      await holdGate;
      return pending;
    }
    return mocked(input, init);
  };
  const advanced = new Date(NOW.getTime() + ABANDON_WINDOW_MS + 1);
  let sweepSku = 910000;
  async function confirmWhileSuspended(token: string) {
    let release = () => {};
    holdGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const entered = new Promise<void>((resolve, reject) => {
      holdEntered = resolve;
      setTimeout(() => reject(new Error("provider admission did not start")), 8000);
    });
    const pending = confirmManagement(env, { token }, NOW);
    try {
      await entered;
      sweepSku += 1;
      await prepareManagement(envOf(local.db), { operation: "add", argument: String(sweepSku) }, advanced);
      release();
      holdGate = null;
      return await pending;
    } catch (error) {
      release();
      holdGate = null;
      throw error;
    }
  }
  try {
    const addPreview = await prepareManagement(env, { operation: "add", argument: "403" }, NOW);
    const abandonedAdd = await confirmWhileSuspended(await tokenOf(addPreview));
    assert.equal(abandonedAdd.status, "unknown", abandonedAdd.text);
    assert.match(abandonedAdd.text, /请先查看/);
    assert.doesNotMatch(abandonedAdd.text, /已加入/);
    assert.equal(fetched.calls(), 1);
    assert.equal(await count(local.db, "SELECT COUNT(*) AS n FROM watched_products WHERE retailer_product_id = '403'"), 0);
    assert.equal(await count(local.db, "SELECT COUNT(*) AS n FROM alert_events"), 0);
    assert.equal(await count(local.db, "SELECT COUNT(*) AS n FROM telegram_query_reservations"), 1);
    const addAgain = await confirmManagement(env, { token: await tokenOf(addPreview) }, NOW);
    assert.equal(addAgain.status, "unknown");
    assert.equal(fetched.calls(), 1);
    assert.equal(await count(local.db, "SELECT COUNT(*) AS n FROM telegram_query_reservations"), 1);

    const refreshId = "40440440-4404-4404-8404-404404404404";
    await watchProduct(local.db, refreshId, "404");
    const refreshPreview = await prepareManagement(env, { operation: "refresh", argument: "404" }, NOW);
    const abandonedRefresh = await confirmWhileSuspended(await tokenOf(refreshPreview));
    assert.equal(abandonedRefresh.status, "unknown", abandonedRefresh.text);
    assert.doesNotMatch(abandonedRefresh.text, /已刷新/);
    const refreshed = await local.db.prepare(
      "SELECT current_price, revision FROM watched_products WHERE id = ?",
    ).bind(refreshId).first<{ current_price: number; revision: number }>();
    assert.equal(refreshed?.current_price, 5.5);
    assert.equal(refreshed?.revision, 0);
    assert.equal(await count(local.db, "SELECT COUNT(*) AS n FROM price_observations WHERE product_id = ?", refreshId), 1);
    assert.equal(await count(local.db, "SELECT COUNT(*) AS n FROM alert_events"), 0);
    assert.equal(fetched.calls(), 2);
    const refreshAgain = await confirmManagement(env, { token: await tokenOf(refreshPreview) }, NOW);
    assert.equal(refreshAgain.status, "unknown");
    assert.equal(fetched.calls(), 2);

    const targetId = "40540540-5405-4405-8405-405405405405";
    await watchProduct(local.db, targetId, "405", 4);
    const targetPreview = await prepareManagement(env, { operation: "target", argument: "405 2.50" }, NOW);
    const wrapped = wrapDb(local.db, {
      afterFirst: async () => {
        sweepSku += 1;
        await prepareManagement(envOf(local.db), { operation: "add", argument: String(sweepSku) }, advanced);
      },
    });
    const abandonedTarget = await confirmManagement(envOf(wrapped), { token: await tokenOf(targetPreview) }, NOW);
    assert.equal(abandonedTarget.status, "unknown", abandonedTarget.text);
    assert.doesNotMatch(abandonedTarget.text, /目标价已更新/);
    const target = await local.db.prepare(
      "SELECT target_price, revision FROM watched_products WHERE id = ?",
    ).bind(targetId).first<{ target_price: number | null; revision: number }>();
    assert.equal(target?.target_price, null);
    assert.equal(target?.revision, 0);
    assert.equal(fetched.calls(), 2);

    const finishId = "40640640-6406-4406-8406-406406406406";
    await watchProduct(local.db, finishId, "406", 4);
    const finishPreview = await prepareManagement(env, { operation: "target", argument: "406 1.25" }, NOW);
    const ambiguousDb = wrapDb(local.db, {
      afterRun: (sql, result) => {
        if (sql.includes("SET status = ?") && sql.includes("status = 'claimed'")) {
          return { ...result, meta: { ...result.meta, changes: 2 } };
        }
        return undefined;
      },
    });
    const ambiguous = await confirmManagement(envOf(ambiguousDb), { token: await tokenOf(finishPreview) }, NOW);
    assert.equal(ambiguous.status, "unknown", ambiguous.text);
    assert.match(ambiguous.text, /请先查看/);
    assert.doesNotMatch(ambiguous.text, /没有修改/);
    const finished = await local.db.prepare(
      "SELECT target_price, revision FROM watched_products WHERE id = ?",
    ).bind(finishId).first<{ target_price: number; revision: number }>();
    assert.equal(finished?.target_price, 1.25);
    assert.equal(finished?.revision, 1);
    const replay = await confirmManagement(env, { token: await tokenOf(finishPreview) }, NOW);
    assert.equal(replay.status, "ok", replay.text);
    assert.match(replay.text, /已经执行过/);
    const replayed = await local.db.prepare(
      "SELECT revision FROM watched_products WHERE id = ?",
    ).bind(finishId).first<{ revision: number }>();
    assert.equal(replayed?.revision, 1);
    assert.equal(fetched.calls(), 2);
    const replayAgain = await confirmManagement(env, { token: await tokenOf(finishPreview) }, NOW);
    assert.match(replayAgain.text, /已经执行过/);
    assert.equal((await local.db.prepare(
      "SELECT revision FROM watched_products WHERE id = ?",
    ).bind(finishId).first<{ revision: number }>())?.revision, 1);

    const mismatchId = "40740740-7407-4407-8407-407407407407";
    await watchProduct(local.db, mismatchId, "407", 4);
    const mismatchPreview = await prepareManagement(env, { operation: "target", argument: "407 3" }, NOW);
    await local.db.prepare(
      "UPDATE telegram_management_intents SET operation = 'remove' WHERE token_digest = ?",
    ).bind(await sha256(await tokenOf(mismatchPreview))).run();
    const mismatch = await confirmManagement(env, { token: await tokenOf(mismatchPreview) }, NOW);
    assert.equal(mismatch.status, "unknown", mismatch.text);
    assert.match(mismatch.text, /请先查看/);
    const mismatched = await local.db.prepare(
      "SELECT target_price, revision FROM watched_products WHERE id = ?",
    ).bind(mismatchId).first<{ target_price: number | null; revision: number }>();
    assert.equal(mismatched?.target_price, null);
    assert.equal(mismatched?.revision, 0);
    assert.equal(fetched.calls(), 2);

    const guardedId = "40840840-8408-4408-8408-408408408408";
    await watchProduct(local.db, guardedId, "408", 5.5);
    await local.db.prepare(
      `INSERT INTO price_transitions (
        id, observation_key, product_id, store_id, product_name, product_url,
        previous_price, price, price_drop, target_crossed, observed_at, created_at
      ) VALUES ('fence-transition', 'fence-transition', ?, '4166', 'Fence', 'https://www.coles.com.au/product/408',
        6, 5.5, 1, 0, ?, ?)`,
    ).bind(guardedId, NOW.toISOString(), NOW.toISOString()).run();
    await local.db.prepare(
      `INSERT INTO notification_outbox (transition_id, status, consent_epoch, created_at, updated_at)
       VALUES ('fence-transition', 'queued', 1, ?, ?)`,
    ).bind(NOW.toISOString(), NOW.toISOString()).run();
    const future = new Date(NOW.getTime() + 60_000).toISOString();
    await setAuthoritativeClock(env, NOW.toISOString());
    const closed = { tokenDigest: "closed-intent", operation: "target" };
    await plantIntent(local.db, "closed-intent", "target", "unknown", future);
    assert.equal(await setTargetAtRevision(env, guardedId, 0, 9, closed), "fenced");
    assert.equal(await setStatusAtRevision(env, guardedId, 0, "paused", {
      tokenDigest: "closed-intent",
      operation: "pause",
    }), "fenced");
    assert.equal(await removeItemAtRevision(env, guardedId, 0, {
      tokenDigest: "closed-intent",
      operation: "remove",
    }), "fenced");
    const mapped = mapOmkarProduct({ ...milk(3.3), id: 450 }, "450", NOW.toISOString());
    assert.equal(mapped.ok, true);
    if (mapped.ok) {
      assert.equal(await insertWatchedOnly(env, mapped.product, {
        sourceLabel: "Omkar Hosted API",
        priceNote: "note",
      }, NOW.toISOString(), {
        tokenDigest: "closed-intent",
        operation: "add",
      }), "fenced");
    }
    assert.equal(await commitWatchedPrice(env, {
      productId: guardedId,
      storeId: "4166",
      name: "Fence",
      brand: null,
      size: null,
      productUrl: "https://www.coles.com.au/product/408",
      imageUrl: null,
      previousPrice: 5.5,
      price: 4,
      regularPrice: 6,
      promotionType: "none",
      promotionKind: "regular",
      inStock: true,
      availabilityKnown: true,
      sourceLabel: "Omkar Hosted API",
      priceNote: "note",
      sourceTimestamp: NOW.toISOString(),
      targetPrice: null,
      expectedRevision: 0,
      countAttempt: false,
      live: true,
      at: NOW.toISOString(),
      observationKey: "fence-observation",
      day: "2026-11-28",
    }, {
      tokenDigest: "closed-intent",
      operation: "refresh",
    }), "fenced");
    assert.equal(await setTelegramAlertsAtEpoch(env, true, 1, NOW.toISOString(), {
      tokenDigest: "closed-intent",
      operation: "alerts",
    }), "fenced");
    const guarded = await local.db.prepare(
      "SELECT monitoring_status, revision, current_price, target_price FROM watched_products WHERE id = ?",
    ).bind(guardedId).first<{
      monitoring_status: string;
      revision: number;
      current_price: number;
      target_price: number | null;
    }>();
    assert.equal(guarded?.monitoring_status, "active");
    assert.equal(guarded?.revision, 0);
    assert.equal(guarded?.current_price, 5.5);
    assert.equal(guarded?.target_price, null);
    assert.equal(await count(local.db, "SELECT COUNT(*) AS n FROM watched_products WHERE retailer_product_id = '450'"), 0);
    assert.equal(await count(local.db, "SELECT COUNT(*) AS n FROM price_observations WHERE observation_key = 'fence-observation'"), 0);
    assert.equal(await count(local.db, "SELECT COUNT(*) AS n FROM alert_events"), 0);
    assert.equal(await count(local.db, "SELECT COUNT(*) AS n FROM notification_outbox WHERE status = 'queued'"), 1);
    const consent = await local.db.prepare(
      "SELECT enabled, epoch FROM owner_alert_preference WHERE id = 1",
    ).first<{ enabled: number; epoch: number }>();
    assert.equal(consent?.enabled, 0);
    assert.equal(consent?.epoch, 1);

    const variantId = "40940940-9409-4409-8409-409409409409";
    await watchProduct(local.db, variantId, "409", 5);
    await plantIntent(local.db, "past-deadline", "target", "claimed", new Date(NOW.getTime() - 1000).toISOString());
    await plantIntent(local.db, "null-deadline", "target", "claimed", null);
    await plantIntent(local.db, "wrong-operation", "pause", "claimed", future);
    assert.equal(await setTargetAtRevision(env, variantId, 0, 8, {
      tokenDigest: "past-deadline",
      operation: "target",
    }), "fenced");
    assert.equal(await setTargetAtRevision(env, variantId, 0, 8, {
      tokenDigest: "null-deadline",
      operation: "target",
    }), "fenced");
    assert.equal(await setTargetAtRevision(env, variantId, 0, 8, {
      tokenDigest: "wrong-operation",
      operation: "target",
    }), "fenced");
    assert.equal((await local.db.prepare(
      "SELECT revision, target_price FROM watched_products WHERE id = ?",
    ).bind(variantId).first<{ revision: number; target_price: number | null }>())?.revision, 0);

    const openId = "41041041-0410-4410-8410-410410410410";
    await watchProduct(local.db, openId, "410", 5);
    await plantIntent(local.db, "open-target", "target", "claimed", future);
    assert.equal(await setTargetAtRevision(env, openId, 0, 3, {
      tokenDigest: "open-target",
      operation: "target",
    }), "updated");
    assert.equal((await local.db.prepare(
      "SELECT target_price, revision FROM watched_products WHERE id = ?",
    ).bind(openId).first<{ target_price: number; revision: number }>())?.revision, 1);
    assert.equal(await count(local.db, "SELECT COUNT(*) AS n FROM commit_tokens"), 0);

    await setTelegramAlerts(env, true, NOW.toISOString());
    assert.equal(await setTelegramAlertsAtEpoch(env, false, 2, NOW.toISOString(), {
      tokenDigest: "closed-intent",
      operation: "alerts",
    }), "fenced");
    const stillOn = await local.db.prepare(
      "SELECT enabled, epoch FROM owner_alert_preference WHERE id = 1",
    ).first<{ enabled: number; epoch: number }>();
    assert.equal(stillOn?.enabled, 1);
    assert.equal(stillOn?.epoch, 2);
    assert.equal(await count(local.db, "SELECT COUNT(*) AS n FROM notification_outbox WHERE status = 'queued'"), 1);
    assert.equal(await count(local.db, "SELECT COUNT(*) AS n FROM commit_tokens"), 0);
  } finally {
    fetched.restore();
    await local.dispose();
  }
});

function controlDb(
  db: D1Database,
  hooks: {
    beforeRun?: (sql: string) => Promise<void>;
    afterRun?: (sql: string) => Promise<void>;
    beforeBatch?: (sql: string[]) => Promise<void>;
  },
): D1Database {
  const inner = new WeakMap<object, D1PreparedStatement>();
  const sqlOf = new WeakMap<object, string>();
  const wrap = (sql: string, statement: D1PreparedStatement): D1PreparedStatement => {
    const proxy = new Proxy(statement, {
      get(target, prop, receiver) {
        if (prop === "bind") {
          return (...args: unknown[]) => wrap(sql, target.bind(...(args as never[])));
        }
        if (prop === "run") {
          return async () => {
            if (hooks.beforeRun) {
              await hooks.beforeRun(sql);
            }
            const result = await target.run();
            if (hooks.afterRun) {
              await hooks.afterRun(sql);
            }
            return result;
          };
        }
        const value: unknown = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    inner.set(proxy, statement);
    sqlOf.set(proxy, sql);
    return proxy as D1PreparedStatement;
  };
  return {
    prepare(sql: string) {
      return wrap(sql, db.prepare(sql));
    },
    batch(statements: D1PreparedStatement[]) {
      const sql = statements.map((statement) => sqlOf.get(statement) ?? "");
      const run = async () => {
        if (hooks.beforeBatch) {
          await hooks.beforeBatch(sql);
        }
        return db.batch(statements.map((statement) => inner.get(statement) ?? statement));
      };
      return run();
    },
    exec(sql: string) {
      return db.exec(sql);
    },
  } as D1Database;
}

test("R3 uses the database clock and admits provider attempts atomically", { timeout: 180000 }, async () => {
  const local = await localD1("r3-clock");
  const fetched = mockOmkar(milk());
  const env = envOf(local.db);
  const deadline = "2026-11-28T04:00:00.000Z";
  const stale = "2026-11-28T03:59:59.999Z";
  const executed = "2026-11-28T04:00:01.000Z";
  const guardedId = "51151151-1511-4511-8511-511511511511";
  const validId = "51251251-2512-4512-8512-512512512512";
  try {
    const format = await local.db.prepare(
      `SELECT ${DB_NOW_SQL} AS wall,
              strftime('%Y-%m-%dT%H:%M:%fZ', '2026-11-28T02:00:00.000Z', '+15 minutes') AS plus,
              ('2026-11-28T04:00:00.000Z' > '2026-11-28T04:00:00.000Z') AS exact,
              ('2026-11-28T04:00:00.000Z' > '2026-11-28T03:59:59.999Z') AS after`,
    ).first<{ wall: string; plus: string; exact: number; after: number }>();
    assert.match(format?.wall ?? "", /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    assert.equal(format?.plus, "2026-11-28T02:15:00.000Z");
    assert.equal(Number(format?.exact), 0);
    assert.equal(Number(format?.after), 1);

    await watchProduct(local.db, guardedId, "511", 5.5);
    await watchProduct(local.db, validId, "512", 5.5);
    await local.db.prepare(
      `INSERT INTO price_transitions (
        id, observation_key, product_id, store_id, product_name, product_url,
        previous_price, price, price_drop, target_crossed, observed_at, created_at
      ) VALUES ('r3-transition', 'r3-transition', ?, '4166', 'Fence', 'https://www.coles.com.au/product/511',
        6, 5.5, 1, 0, ?, ?)`,
    ).bind(guardedId, NOW.toISOString(), NOW.toISOString()).run();
    await local.db.prepare(
      `INSERT INTO notification_outbox (transition_id, status, consent_epoch, created_at, updated_at)
       VALUES ('r3-transition', 'queued', 1, ?, ?)`,
    ).bind(NOW.toISOString(), NOW.toISOString()).run();
    await local.db.prepare(
      "INSERT INTO alert_events (id, product_id, kind, price, dedupe_key, created_at) VALUES ('r3-event', ?, 'price_drop', 5.5, 'r3-event', ?)",
    ).bind(guardedId, NOW.toISOString()).run();
    const mapped = mapOmkarProduct({ ...milk(3.3), id: 650 }, "650", NOW.toISOString());
    assert.equal(mapped.ok, true);
    if (!mapped.ok) {
      return;
    }
    const guarded = mapped.product;

    async function effects() {
      const guardedRow = await local.db.prepare(
        "SELECT revision, monitoring_status, target_price FROM watched_products WHERE id = ?",
      ).bind(guardedId).first<{
        revision: number;
        monitoring_status: string;
        target_price: number | null;
      }>();
      return {
        products: await count(local.db, "SELECT COUNT(*) AS n FROM watched_products"),
        observations: await count(local.db, "SELECT COUNT(*) AS n FROM price_observations"),
        events: await count(local.db, "SELECT COUNT(*) AS n FROM alert_events"),
        outbox: await count(local.db, "SELECT COUNT(*) AS n FROM notification_outbox"),
        queued: await count(local.db, "SELECT COUNT(*) AS n FROM notification_outbox WHERE status = 'queued'"),
        reservations: await count(local.db, "SELECT COUNT(*) AS n FROM telegram_query_reservations"),
        tokens: await count(local.db, "SELECT COUNT(*) AS n FROM commit_tokens"),
        revision: guardedRow?.revision,
        status: guardedRow?.monitoring_status,
        target: guardedRow?.target_price,
      };
    }

    async function rejectSeven(db: D1Database, label: string): Promise<void> {
      const target = envOf(db);
      const attempts: Array<[string, () => Promise<string>]> = [
        ["target", () => setTargetAtRevision(target, guardedId, 0, 9, fence(`${label}-target`, "target")).then(String)],
        ["pause", () => setStatusAtRevision(target, guardedId, 0, "paused", fence(`${label}-pause`, "pause")).then(String)],
        ["resume", () => setStatusAtRevision(target, guardedId, 0, "active", fence(`${label}-resume`, "resume")).then(String)],
        ["remove", () => removeItemAtRevision(target, guardedId, 0, fence(`${label}-remove`, "remove")).then(String)],
        ["add", () => insertWatchedOnly(target, guarded, {
          sourceLabel: "Omkar Hosted API",
          priceNote: "note",
        }, NOW.toISOString(), fence(`${label}-add`, "add")).then(String)],
        ["refresh", () => commitWatchedPrice(target, {
          productId: guardedId,
          storeId: "4166",
          name: "Fence",
          brand: null,
          size: null,
          productUrl: "https://www.coles.com.au/product/511",
          imageUrl: null,
          previousPrice: 5.5,
          price: 4,
          regularPrice: 6,
          promotionType: "none",
          promotionKind: "regular",
          inStock: true,
          availabilityKnown: true,
          sourceLabel: "Omkar Hosted API",
          priceNote: "note",
          sourceTimestamp: NOW.toISOString(),
          targetPrice: null,
          expectedRevision: 0,
          countAttempt: false,
          live: true,
          at: NOW.toISOString(),
          observationKey: `${label}-observation`,
          day: "2026-11-28",
        }, fence(`${label}-refresh`, "refresh")).then(String)],
        ["alerts", () => setTelegramAlertsAtEpoch(target, true, 1, NOW.toISOString(), fence(`${label}-alerts`, "alerts")).then(String)],
      ];
      for (const [operation, run] of attempts) {
        await plantIntent(local.db, `${label}-${operation}`, operation, label === "swept" ? "unknown" : "claimed", deadline);
        assert.equal(await run(), "fenced", operation);
      }
    }

    function fence(tokenDigest: string, operation: string): ManagementFence {
      return { tokenDigest, operation };
    }

    await setAuthoritativeClock(env, stale);
    await plantIntent(local.db, "valid-target", "target", "claimed", deadline);
    assert.equal(await setTargetAtRevision(env, validId, 0, 3, fence("valid-target", "target")), "updated");
    assert.equal((await local.db.prepare(
      "SELECT revision FROM watched_products WHERE id = ?",
    ).bind(validId).first<{ revision: number }>())?.revision, 1);

    const before = await effects();
    await setAuthoritativeClock(env, deadline);
    await rejectSeven(local.db, "exact");
    assert.deepEqual(await effects(), before);

    let armStale = false;
    const staleDb = controlDb(local.db, {
      beforeBatch: async (sql) => {
        if (!armStale || !sql.some((item) => item.includes("INSERT INTO commit_tokens"))) {
          return;
        }
        armStale = false;
        await setAuthoritativeClock(env, executed);
      },
    });
    for (const operation of ["target", "pause", "resume", "remove", "add", "refresh", "alerts"]) {
      await setAuthoritativeClock(env, stale);
      armStale = true;
      await plantIntent(local.db, `stale-${operation}`, operation, "claimed", deadline);
    }
    const staleAttempts: Array<[string, () => Promise<string>]> = [
      ["target", () => setTargetAtRevision(envOf(staleDb), guardedId, 0, 8, fence("stale-target", "target")).then(String)],
      ["pause", () => setStatusAtRevision(envOf(staleDb), guardedId, 0, "paused", fence("stale-pause", "pause")).then(String)],
      ["resume", () => setStatusAtRevision(envOf(staleDb), guardedId, 0, "active", fence("stale-resume", "resume")).then(String)],
      ["remove", () => removeItemAtRevision(envOf(staleDb), guardedId, 0, fence("stale-remove", "remove")).then(String)],
      ["add", () => insertWatchedOnly(envOf(staleDb), guarded, {
        sourceLabel: "Omkar Hosted API",
        priceNote: "note",
      }, NOW.toISOString(), fence("stale-add", "add")).then(String)],
      ["refresh", () => commitWatchedPrice(envOf(staleDb), {
        productId: guardedId,
        storeId: "4166",
        name: "Fence",
        brand: null,
        size: null,
        productUrl: "https://www.coles.com.au/product/511",
        imageUrl: null,
        previousPrice: 5.5,
        price: 4,
        regularPrice: 6,
        promotionType: "none",
        promotionKind: "regular",
        inStock: true,
        availabilityKnown: true,
        sourceLabel: "Omkar Hosted API",
        priceNote: "note",
        sourceTimestamp: NOW.toISOString(),
        targetPrice: null,
        expectedRevision: 0,
        countAttempt: false,
        live: true,
        at: NOW.toISOString(),
        observationKey: "stale-observation",
        day: "2026-11-28",
      }, fence("stale-refresh", "refresh")).then(String)],
      ["alerts", () => setTelegramAlertsAtEpoch(envOf(staleDb), true, 1, NOW.toISOString(), fence("stale-alerts", "alerts")).then(String)],
    ];
    for (const [operation, run] of staleAttempts) {
      await setAuthoritativeClock(env, stale);
      armStale = true;
      assert.equal(await run(), "fenced", operation);
    }
    assert.deepEqual(await effects(), before);

    await setAuthoritativeClock(env, stale);
    await rejectSeven(local.db, "swept");
    assert.deepEqual(await effects(), before);
    assert.equal(await count(local.db, "SELECT COUNT(*) AS n FROM watched_products WHERE retailer_product_id = '650'"), 0);
    const consent = await local.db.prepare(
      "SELECT enabled, epoch FROM owner_alert_preference WHERE id = 1",
    ).first<{ enabled: number; epoch: number }>();
    assert.equal(consent?.enabled, 0);
    assert.equal(consent?.epoch, 1);

    const beforeAdmission = fetched.calls();
    const reservationsBefore = before.reservations;
    const earlyPreview = await prepareManagement(env, { operation: "add", argument: "651" }, NOW);
    const earlyToken = await tokenOf(earlyPreview);
    const earlyDigest = await sha256(earlyToken);
    let armedEarly = true;
    const earlyDb = controlDb(local.db, {
      beforeRun: async (sql) => {
        if (!armedEarly || !sql.includes("INSERT INTO telegram_query_reservations")) {
          return;
        }
        armedEarly = false;
        const row = await local.db.prepare(
          "SELECT execution_deadline, status FROM telegram_management_intents WHERE token_digest = ?",
        ).bind(earlyDigest).first<{ execution_deadline: string; status: string }>();
        assert.equal(row?.status, "claimed");
        assert.equal(row?.execution_deadline, new Date(NOW.getTime() + 15 * 60 * 1000).toISOString());
        await setAuthoritativeClock(env, row?.execution_deadline ?? deadline);
      },
    });
    const early = await confirmManagement(envOf(earlyDb), { token: earlyToken }, NOW);
    assert.equal(early.status, "unknown", early.text);
    assert.match(early.text, /请先查看/);
    assert.doesNotMatch(early.text, /额度/);
    assert.equal(fetched.calls(), beforeAdmission);
    assert.equal(await count(local.db, "SELECT COUNT(*) AS n FROM telegram_query_reservations"), reservationsBefore);
    assert.equal(await count(local.db, "SELECT COUNT(*) AS n FROM watched_products WHERE retailer_product_id = '651'"), 0);

    const searchKey = "ab".repeat(32);
    assert.equal(await reserveTelegramAttempt(env, searchKey, "search", NOW), "reserved");
    assert.equal(await count(local.db, "SELECT COUNT(*) AS n FROM telegram_query_reservations"), reservationsBefore + 1);

    const latePreview = await prepareManagement(env, { operation: "add", argument: "652" }, NOW);
    const lateToken = await tokenOf(latePreview);
    const lateDigest = await sha256(lateToken);
    let armedLate = true;
    const lateDb = controlDb(local.db, {
      afterRun: async (sql) => {
        if (!armedLate || !sql.includes("INSERT INTO telegram_query_reservations")) {
          return;
        }
        armedLate = false;
        await local.db.prepare(
          `UPDATE telegram_management_intents
           SET status = 'unknown', outcome = 'abandoned', finished_at = ?
           WHERE token_digest = ? AND status = 'claimed'`,
        ).bind(executed, lateDigest).run();
      },
    });
    const late = await confirmManagement(envOf(lateDb), { token: lateToken }, NOW);
    assert.equal(late.status, "unknown", late.text);
    assert.doesNotMatch(late.text, /已加入/);
    assert.equal(fetched.calls(), beforeAdmission);
    assert.equal(await count(local.db, "SELECT COUNT(*) AS n FROM telegram_query_reservations"), reservationsBefore + 2);
    assert.equal(await count(local.db, "SELECT COUNT(*) AS n FROM watched_products WHERE retailer_product_id = '652'"), 0);
    const lateAgain = await confirmManagement(env, { token: lateToken }, NOW);
    assert.notEqual(lateAgain.status, "ok");
    assert.equal(fetched.calls(), beforeAdmission);
    assert.equal(await count(local.db, "SELECT COUNT(*) AS n FROM telegram_query_reservations"), reservationsBefore + 2);
    const afterLate = await effects();
    assert.equal(afterLate.products, before.products);
    assert.equal(afterLate.observations, before.observations);
    assert.equal(afterLate.events, before.events);
    assert.equal(afterLate.outbox, before.outbox);
    assert.equal(afterLate.queued, before.queued);
    assert.equal(afterLate.tokens, before.tokens);
    assert.equal(afterLate.revision, before.revision);
    assert.equal(afterLate.status, before.status);
    assert.equal(afterLate.target, before.target);

    const day = sydneyDay(NOW);
    for (let index = 0; index < 3; index += 1) {
      await local.db.prepare(
        `INSERT INTO telegram_query_reservations (request_key, sydney_day, operation, created_at)
         VALUES (?, ?, 'search', ?)`,
      ).bind(`quota-r3-${index}`, day, NOW.toISOString()).run();
    }
    assert.equal(await count(local.db, "SELECT COUNT(*) AS n FROM telegram_query_reservations WHERE sydney_day = ?", day), 5);
    const quotaPreview = await prepareManagement(env, { operation: "add", argument: "653" }, NOW);
    const quota = await confirmManagement(env, { token: await tokenOf(quotaPreview) }, NOW);
    assert.equal(quota.status, "quota", quota.text);
    assert.match(quota.text, /额度/);
    assert.doesNotMatch(quota.text, /请先查看/);
    assert.equal(await count(local.db, "SELECT COUNT(*) AS n FROM telegram_query_reservations WHERE sydney_day = ?", day), 5);
    assert.equal(fetched.calls(), beforeAdmission);
    assert.equal(await count(local.db, "SELECT COUNT(*) AS n FROM watched_products WHERE retailer_product_id = '653'"), 0);
  } finally {
    fetched.restore();
    await local.dispose();
  }
});
