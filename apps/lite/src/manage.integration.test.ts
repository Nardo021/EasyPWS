import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { SOURCE_CURRENT_WINDOW_MS } from "@easypws/adapters";
import type { Env } from "./catalogue.js";
import {
  cancelManagement,
  confirmManagement,
  prepareManagement,
  readManagementStatus,
} from "./manage.js";
import { sydneyDay } from "./monitor.js";
import { runPriceQuery } from "./query.js";
import { removeItemAtRevision, setTargetAtRevision, watchedRemovalStatements } from "./watch.js";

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
    assert.match(unknownSource.text, /来源时效是未知/);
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
    assert.match(futureSource.text, /来源时效是未知/);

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
    assert.equal([left, right].filter((item) => item.status === "ok").length, 1);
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
