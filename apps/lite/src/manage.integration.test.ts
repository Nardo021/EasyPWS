import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import type { Env } from "./catalogue.js";
import {
  cancelManagement,
  confirmManagement,
  prepareManagement,
  readManagementStatus,
} from "./manage.js";
import { sydneyDay } from "./monitor.js";
import { runPriceQuery } from "./query.js";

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

function mockOmkar(initial = milk()): {
  calls: () => number;
  restore: () => void;
  use: (product: ReturnType<typeof milk>, status?: number) => void;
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
    ) VALUES ('milk', '1251527', '4166', 'Stored Milk', 'https://www.coles.com.au/product/1251527',
      ?, 6, 'none', 'regular', 1, 1, 'Omkar Hosted API', 'API 报告价，不是 Coles 官方核验价。', ?, 0, ?, ?)`,
  ).bind(price, status, NOW.toISOString(), revision).run();
  await db.prepare(
    `INSERT INTO price_observations (product_id, observed_at, price, regular_price, promotion_type)
     VALUES ('milk', ?, ?, 6, 'none')`,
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
      ) VALUES ('transition-1', 'transition-1', 'milk', '4166', 'Stored Milk',
        'https://www.coles.com.au/product/1251527', 6, 5.5, 1, 0, ?, ?)`,
    ).bind(NOW.toISOString(), NOW.toISOString()).run();
    await local.db.prepare(
      `INSERT INTO notification_outbox (transition_id, status, consent_epoch, created_at, updated_at)
       VALUES ('transition-1', 'queued', 1, ?, ?)`,
    ).bind(NOW.toISOString(), NOW.toISOString()).run();
    await local.db.prepare(
      `INSERT INTO alert_events (id, product_id, kind, price, dedupe_key, created_at)
       VALUES ('event-1', 'milk', 'price_drop', 5.5, 'event-1', ?)`,
    ).bind(NOW.toISOString()).run();
    const status = await readManagementStatus(env, {}, NOW);
    assert.equal(status.status, "ok");
    assert.match(status.text, /没有请求价格源/);
    assert.equal(fetched.calls(), 0);
    const existing = await prepareManagement(env, { operation: "add", argument: "1251527" }, NOW);
    assert.equal(existing.status, "conflict");
    assert.equal(existing.token, undefined);
    const removal = await prepareManagement(env, { operation: "remove", argument: "1251527" }, NOW);
    assert.match(removal.text, /价格历史/);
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
      ) VALUES ('readded', '1251527', '4166', 'Readded', 'https://www.coles.com.au/product/1251527',
        'none', 'regular', 1, 1, 'Omkar Hosted API', 'API 报告价，不是 Coles 官方核验价。', 'active', 0, ?, 0)`,
    ).bind(later.toISOString()).run();
    const aba = await confirmManagement(env, { token: await tokenOf(removePreview) }, later);
    assert.equal(aba.status, "conflict");
    const survivor = await local.db.prepare("SELECT id, name FROM watched_products").first<{ id: string; name: string }>();
    assert.equal(survivor?.id, "readded");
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
