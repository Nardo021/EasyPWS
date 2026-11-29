import type { MappedOmkarProduct } from "@easypws/adapters/omkar";
import { COLES_MARRICKVILLE_STORE_ID } from "@easypws/adapters/omkar";
import { STORE_NAME, type Env } from "./catalogue.js";
import { commitWatchedPrice } from "./commit.js";
import { closeManagementFence, openManagementFence, type ManagementFence } from "./fence.js";
import { alertText, sydneyDay } from "./monitor.js";

export interface WatchItem {
  watchlistItemId: string;
  listingId: string;
  productName: string;
  brand?: string;
  size?: string;
  sku?: string;
  retailer: "coles";
  productUrl: string;
  currentPrice?: number;
  regularPrice?: number;
  discountPercentage?: number;
  historicalLow?: number;
  inStock: boolean;
  promotionType: string;
  monitoringStatus: string;
  targetPrice?: number;
  lastCheckedAt?: string;
  imageUrl?: string;
  sourceLabel: string;
  storeId: string;
  storeName: string;
  priceNote: string;
  availabilityLabel: string;
  notificationEligible: false;
  alertCount: number;
  alerts?: string[];
}

interface ProductRow {
  id: string;
  retailer_product_id: string;
  name: string;
  brand: string | null;
  size: string | null;
  product_url: string;
  image_url: string | null;
  current_price: number | null;
  regular_price: number | null;
  promotion_type: string;
  in_stock: number;
  availability_known: number;
  source_label: string;
  price_note: string;
  retrieved_at: string | null;
  target_price: number | null;
  monitoring_status: string;
}

function optionalNumber(value: number | null): number | undefined {
  return typeof value === "number" ? value : undefined;
}

function discount(regular: number | null, current: number | null): number | undefined {
  if (regular === null || current === null || regular <= 0 || current >= regular) {
    return undefined;
  }
  return Math.round((1 - current / regular) * 100);
}

async function historicalLow(env: Env, productId: string): Promise<number | undefined> {
  const row = await env.DB.prepare(
    "SELECT MIN(price) AS low FROM price_observations WHERE product_id = ? AND price IS NOT NULL",
  )
    .bind(productId)
    .first<{ low: number | null }>();
  return optionalNumber(row?.low ?? null);
}

async function alertsFor(env: Env, productId: string): Promise<{ count: number; alerts: string[] }> {
  const countRow = await env.DB.prepare("SELECT COUNT(*) AS n FROM alert_events WHERE product_id = ?")
    .bind(productId)
    .first<{ n: number }>();
  const rows = await env.DB.prepare(
    `SELECT kind, previous_price, price, target_price
     FROM alert_events WHERE product_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 3`,
  )
    .bind(productId)
    .all<{ kind: string; previous_price: number | null; price: number; target_price: number | null }>();
  return {
    count: countRow?.n ?? 0,
    alerts: rows.results.map((alert) => alertText(alert.kind, alert.previous_price, alert.price, alert.target_price)),
  };
}

export async function toWatchItem(env: Env, row: ProductRow): Promise<WatchItem> {
  const current = optionalNumber(row.current_price);
  const regular = optionalNumber(row.regular_price);
  const low = await historicalLow(env, row.id);
  const alerts = await alertsFor(env, row.id);
  return {
    watchlistItemId: row.id,
    listingId: row.id,
    productName: row.name,
    ...(row.brand ? { brand: row.brand } : {}),
    ...(row.size ? { size: row.size } : {}),
    sku: row.retailer_product_id,
    retailer: "coles",
    productUrl: row.product_url,
    ...(current !== undefined ? { currentPrice: current } : {}),
    ...(regular !== undefined ? { regularPrice: regular } : {}),
    ...(discount(row.regular_price, row.current_price) !== undefined
      ? { discountPercentage: discount(row.regular_price, row.current_price) }
      : {}),
    ...(low !== undefined ? { historicalLow: low } : {}),
    inStock: row.in_stock === 1,
    promotionType: row.promotion_type,
    monitoringStatus: row.monitoring_status,
    ...(optionalNumber(row.target_price) !== undefined ? { targetPrice: row.target_price ?? undefined } : {}),
    ...(row.retrieved_at ? { lastCheckedAt: row.retrieved_at } : {}),
    ...(row.image_url ? { imageUrl: row.image_url } : {}),
    sourceLabel: row.source_label,
    storeId: COLES_MARRICKVILLE_STORE_ID,
    storeName: STORE_NAME,
    priceNote: row.price_note,
    availabilityLabel:
      row.availability_known === 1 ? (row.in_stock === 1 ? "有货" : "无货") : "库存未返回",
    notificationEligible: false,
    alertCount: alerts.count,
    ...(alerts.alerts.length > 0 ? { alerts: alerts.alerts } : {}),
  };
}

const SELECT_ROW = `SELECT id, retailer_product_id, name, brand, size, product_url, image_url, current_price,
  regular_price, promotion_type, in_stock, availability_known, source_label, price_note,
  retrieved_at, target_price, monitoring_status FROM watched_products`;

export async function listItems(env: Env): Promise<WatchItem[]> {
  const rows = await env.DB.prepare(`${SELECT_ROW} ORDER BY created_at DESC`).all<ProductRow>();
  const items: WatchItem[] = [];
  for (const row of rows.results) {
    items.push(await toWatchItem(env, row));
  }
  return items;
}

export async function getItem(env: Env, id: string): Promise<WatchItem | null> {
  const row = await env.DB.prepare(`${SELECT_ROW} WHERE id = ?`).bind(id).first<ProductRow>();
  return row ? toWatchItem(env, row) : null;
}

export type ManualOutcome = "committed" | "stale" | "preserved" | "missing";

interface StoredWatch {
  id: string;
  revision: number;
  target_price: number | null;
  current_price: number | null;
  monitoring_status: string;
  name: string;
}

export interface RefreshSnapshot {
  id: string;
  retailerProductId: string;
  revision: number;
  currentPrice: number | null;
  targetPrice: number | null;
  monitoringStatus: string;
}

function usablePrice(product: MappedOmkarProduct): number | null {
  if (product.quoteUse !== "review_only") {
    return null;
  }
  if (typeof product.currentPrice !== "number" || !Number.isFinite(product.currentPrice) || product.currentPrice < 0) {
    return null;
  }
  return product.currentPrice;
}

export async function readSkuSnapshot(env: Env, retailerProductId: string): Promise<StoredWatch | null> {
  return env.DB.prepare(
    `SELECT id, revision, target_price, current_price, monitoring_status, name
     FROM watched_products WHERE retailer_product_id = ? AND store_id = ?`,
  )
    .bind(retailerProductId, COLES_MARRICKVILLE_STORE_ID)
    .first<StoredWatch>();
}

async function commitExisting(
  env: Env,
  existing: StoredWatch,
  product: MappedOmkarProduct,
  copy: { sourceLabel: string; priceNote: string },
  targetPrice: number | null | undefined,
  live: boolean,
  at: string,
): Promise<ManualOutcome> {
  const price = usablePrice(product);
  if (price === null) {
    return "preserved";
  }
  if (existing.monitoring_status !== "active") {
    return "preserved";
  }
  const target = targetPrice === undefined ? existing.target_price : targetPrice;
  return commitWatchedPrice(env, {
    productId: existing.id,
    storeId: COLES_MARRICKVILLE_STORE_ID,
    name: product.name,
    brand: product.brand,
    size: product.size,
    productUrl: product.productUrl,
    imageUrl: product.imageUrl,
    previousPrice: typeof existing.current_price === "number" ? existing.current_price : null,
    price,
    regularPrice: product.regularPrice,
    promotionType: product.promotionType,
    promotionKind: product.promotionKind,
    inStock: product.inStock,
    availabilityKnown: product.availabilityKnown,
    sourceLabel: copy.sourceLabel,
    priceNote: copy.priceNote,
    sourceTimestamp: product.sourceTimestamp,
    targetPrice: target,
    expectedTarget: existing.target_price,
    expectedRevision: existing.revision,
    writeTarget: targetPrice !== undefined,
    countAttempt: false,
    live,
    at,
    observationKey: crypto.randomUUID(),
    day: sydneyDay(new Date(at)),
  });
}

export async function readRefreshSnapshot(env: Env, id: string): Promise<RefreshSnapshot | null> {
  const row = await env.DB.prepare(
    `SELECT id, retailer_product_id, revision, current_price, target_price, monitoring_status
     FROM watched_products WHERE id = ?`,
  )
    .bind(id)
    .first<{
      id: string;
      retailer_product_id: string;
      revision: number;
      current_price: number | null;
      target_price: number | null;
      monitoring_status: string;
    }>();
  if (!row) {
    return null;
  }
  return {
    id: row.id,
    retailerProductId: row.retailer_product_id,
    revision: row.revision,
    currentPrice: row.current_price,
    targetPrice: row.target_price,
    monitoringStatus: row.monitoring_status,
  };
}

export async function applyRefresh(
  env: Env,
  snapshot: RefreshSnapshot,
  product: MappedOmkarProduct,
  copy: { sourceLabel: string; priceNote: string },
  live: boolean,
): Promise<ManualOutcome> {
  const still = await env.DB.prepare("SELECT id FROM watched_products WHERE id = ?")
    .bind(snapshot.id)
    .first<{ id: string }>();
  if (!still) {
    return "missing";
  }
  const price = usablePrice(product);
  if (price === null) {
    return "preserved";
  }
  return commitWatchedPrice(env, {
    productId: snapshot.id,
    storeId: COLES_MARRICKVILLE_STORE_ID,
    name: product.name,
    brand: product.brand,
    size: product.size,
    productUrl: product.productUrl,
    imageUrl: product.imageUrl,
    previousPrice: snapshot.currentPrice,
    price,
    regularPrice: product.regularPrice,
    promotionType: product.promotionType,
    promotionKind: product.promotionKind,
    inStock: product.inStock,
    availabilityKnown: product.availabilityKnown,
    sourceLabel: copy.sourceLabel,
    priceNote: copy.priceNote,
    sourceTimestamp: product.sourceTimestamp,
    targetPrice: snapshot.targetPrice,
    expectedTarget: snapshot.targetPrice,
    expectedRevision: snapshot.revision,
    writeTarget: false,
    countAttempt: false,
    live,
    at: new Date().toISOString(),
    observationKey: crypto.randomUUID(),
    day: sydneyDay(),
  });
}

export async function saveProduct(
  env: Env,
  product: MappedOmkarProduct,
  copy: { sourceLabel: string; priceNote: string },
  targetPrice?: number,
  live = false,
  known?: StoredWatch | null,
): Promise<{ id: string; outcome: ManualOutcome }> {
  const now = new Date().toISOString();
  const existing = known === undefined ? await readSkuSnapshot(env, product.retailerProductId) : known;
  if (existing) {
    const outcome = await commitExisting(env, existing, product, copy, targetPrice, live, now);
    return { id: existing.id, outcome };
  }
  const id = crypto.randomUUID();
  const price = usablePrice(product);
  const statements = [
    env.DB.prepare(
      `INSERT INTO watched_products (
        id, retailer_product_id, store_id, name, brand, size, product_url, image_url,
        current_price, regular_price, promotion_type, promotion_kind, in_stock, availability_known,
        source_label, price_note, source_timestamp, retrieved_at, target_price, monitoring_status,
        notification_eligible, created_at, revision
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', 0, ?, 0)
      ON CONFLICT(retailer_product_id, store_id) DO NOTHING`,
    )
      .bind(
        id,
        product.retailerProductId,
        COLES_MARRICKVILLE_STORE_ID,
        product.name,
        product.brand,
        product.size,
        product.productUrl,
        product.imageUrl,
        price,
        product.regularPrice,
        product.promotionType,
        product.promotionKind,
        product.inStock ? 1 : 0,
        product.availabilityKnown ? 1 : 0,
        copy.sourceLabel,
        copy.priceNote,
        product.sourceTimestamp,
        now,
        targetPrice ?? null,
        now,
      ),
  ];
  if (price !== null) {
    statements.push(env.DB.prepare(
      `INSERT INTO price_observations (product_id, observed_at, price, regular_price, promotion_type)
       SELECT ?, ?, ?, ?, ?
       WHERE changes() = 1
         AND EXISTS (SELECT 1 FROM watched_products WHERE id = ?)`,
    ).bind(id, now, price, product.regularPrice, product.promotionType, id));
  }
  const inserted = await env.DB.batch(statements);
  if ((inserted[0]?.meta?.changes ?? 0) !== 1) {
    const winner = await readSkuSnapshot(env, product.retailerProductId);
    if (!winner) {
      return { id, outcome: "missing" };
    }
    const moved = winner.revision !== 0
      || (typeof winner.current_price === "number" && winner.current_price !== price);
    if (moved) {
      return { id: winner.id, outcome: "stale" };
    }
    const outcome = await commitExisting(env, winner, product, copy, targetPrice, live, now);
    return { id: winner.id, outcome };
  }
  return { id, outcome: "committed" };
}

export async function removeItem(env: Env, id: string): Promise<boolean> {
  const at = new Date().toISOString();
  const results = await env.DB.batch([
    env.DB.prepare(
      `UPDATE notification_outbox
       SET status = 'suppressed', updated_at = ?
       WHERE status = 'queued' AND transition_id IN (
         SELECT id FROM price_transitions WHERE product_id = ?
       )`,
    ).bind(at, id),
    env.DB.prepare("DELETE FROM price_observations WHERE product_id = ?").bind(id),
    env.DB.prepare("DELETE FROM alert_events WHERE product_id = ?").bind(id),
    env.DB.prepare("DELETE FROM watched_products WHERE id = ?").bind(id),
  ]);
  return (results[3]?.meta?.changes ?? 0) > 0;
}

export async function setStatus(env: Env, id: string, status: "active" | "paused"): Promise<boolean> {
  const at = new Date().toISOString();
  const results = await env.DB.batch([
    env.DB.prepare(
      "UPDATE watched_products SET monitoring_status = ?, revision = revision + 1 WHERE id = ?",
    ).bind(status, id),
    env.DB.prepare(
      `UPDATE notification_outbox
       SET status = 'suppressed', updated_at = ?
       WHERE ? = 'paused' AND changes() = 1 AND status = 'queued' AND transition_id IN (
         SELECT id FROM price_transitions WHERE product_id = ?
       )`,
    ).bind(at, status, id),
  ]);
  return (results[0]?.meta?.changes ?? 0) > 0;
}

export async function setTarget(env: Env, id: string, targetPrice: number): Promise<boolean> {
  const result = await env.DB.prepare(
    "UPDATE watched_products SET target_price = ?, revision = revision + 1 WHERE id = ?",
  )
    .bind(targetPrice, id)
    .run();
  return (result.meta.changes ?? 0) > 0;
}

export type GuardedWrite = "updated" | "unchanged" | "conflict" | "ambiguous" | "fenced";

function changed(result: { meta?: { changes?: number } } | undefined): number | null {
  const changes = result?.meta?.changes;
  return typeof changes === "number" ? changes : null;
}

export async function setStatusAtRevision(
  env: Env,
  id: string,
  expectedRevision: number,
  status: "active" | "paused",
  fence?: ManagementFence,
): Promise<GuardedWrite> {
  const at = new Date().toISOString();
  const marker = fence ? crypto.randomUUID() : null;
  const statements = [
    env.DB.prepare(
      `UPDATE watched_products
       SET monitoring_status = ?, revision = revision + 1
       WHERE id = ? AND revision = ? AND monitoring_status != ?${marker ? " AND EXISTS (SELECT 1 FROM commit_tokens WHERE token = ?)" : ""}`,
    ).bind(status, id, expectedRevision, status, ...(marker ? [marker] : [])),
    env.DB.prepare(
      `UPDATE notification_outbox
       SET status = 'suppressed', updated_at = ?
       WHERE changes() = 1 AND ? = 'paused' AND status = 'queued' AND transition_id IN (
         SELECT id FROM price_transitions WHERE product_id = ?
       )`,
    ).bind(at, status, id),
  ];
  if (fence && marker) {
    statements.unshift(openManagementFence(env, fence, marker));
    statements.push(closeManagementFence(env, marker));
  }
  const results = await env.DB.batch(statements);
  if (marker && changed(results[0]) !== 1) {
    return "fenced";
  }
  const writes = changed(results[marker ? 1 : 0]);
  if (writes === 1) {
    return "updated";
  }
  if (writes !== 0) {
    return "ambiguous";
  }
  const row = await env.DB.prepare(
    "SELECT monitoring_status, revision FROM watched_products WHERE id = ?",
  ).bind(id).first<{ monitoring_status: string; revision: number }>();
  if (row && row.revision === expectedRevision && row.monitoring_status === status) {
    return "unchanged";
  }
  return "conflict";
}

export async function setTargetAtRevision(
  env: Env,
  id: string,
  expectedRevision: number,
  targetPrice: number | null,
  fence?: ManagementFence,
): Promise<GuardedWrite> {
  const marker = fence ? crypto.randomUUID() : null;
  const statements = [
    env.DB.prepare(
      `UPDATE watched_products
       SET target_price = ?, revision = revision + 1
       WHERE id = ? AND revision = ?
         AND target_price IS NOT ?${marker ? " AND EXISTS (SELECT 1 FROM commit_tokens WHERE token = ?)" : ""}`,
    ).bind(targetPrice, id, expectedRevision, targetPrice, ...(marker ? [marker] : [])),
  ];
  if (fence && marker) {
    statements.unshift(openManagementFence(env, fence, marker));
    statements.push(closeManagementFence(env, marker));
  }
  const results = await env.DB.batch(statements);
  if (marker && changed(results[0]) !== 1) {
    return "fenced";
  }
  const writes = changed(results[marker ? 1 : 0]);
  if (writes === 1) {
    return "updated";
  }
  if (writes !== 0) {
    return "ambiguous";
  }
  const row = await env.DB.prepare(
    "SELECT target_price, revision FROM watched_products WHERE id = ?",
  ).bind(id).first<{ target_price: number | null; revision: number }>();
  if (row && row.revision === expectedRevision && sameTarget(row.target_price, targetPrice)) {
    return "unchanged";
  }
  return "conflict";
}

function sameTarget(stored: number | null, next: number | null): boolean {
  if (stored === null || next === null) {
    return stored === next;
  }
  return stored === next;
}

export function watchedRemovalStatements(
  env: Env,
  id: string,
  expectedRevision: number,
  token: string,
  at: string,
  fence?: ManagementFence,
): D1PreparedStatement[] {
  const marker = fence ? crypto.randomUUID() : null;
  const deletion = marker
    ? env.DB.prepare(
      "DELETE FROM watched_products WHERE id = ? AND revision = ? AND EXISTS (SELECT 1 FROM commit_tokens WHERE token = ?)",
    ).bind(id, expectedRevision, marker)
    : env.DB.prepare("DELETE FROM watched_products WHERE id = ? AND revision = ?").bind(id, expectedRevision);
  const statements = [
    deletion,
    env.DB.prepare("INSERT INTO commit_tokens (token) SELECT ? WHERE changes() = 1").bind(token),
    env.DB.prepare(
      `UPDATE notification_outbox
       SET status = 'suppressed', updated_at = ?
       WHERE status = 'queued'
         AND transition_id IN (SELECT id FROM price_transitions WHERE product_id = ?)
         AND EXISTS (SELECT 1 FROM commit_tokens WHERE token = ?)`,
    ).bind(at, id, token),
    env.DB.prepare(
      `DELETE FROM price_observations
       WHERE product_id = ? AND EXISTS (SELECT 1 FROM commit_tokens WHERE token = ?)`,
    ).bind(id, token),
    env.DB.prepare(
      `DELETE FROM alert_events
       WHERE product_id = ? AND EXISTS (SELECT 1 FROM commit_tokens WHERE token = ?)`,
    ).bind(id, token),
    env.DB.prepare("DELETE FROM commit_tokens WHERE token = ?").bind(token),
  ];
  if (fence && marker) {
    return [openManagementFence(env, fence, marker), ...statements, closeManagementFence(env, marker)];
  }
  return statements;
}

export async function removeItemAtRevision(
  env: Env,
  id: string,
  expectedRevision: number,
  fence?: ManagementFence,
): Promise<"removed" | "conflict" | "ambiguous" | "fenced"> {
  const at = new Date().toISOString();
  const token = crypto.randomUUID();
  let results: D1Result[];
  try {
    results = await env.DB.batch(watchedRemovalStatements(env, id, expectedRevision, token, at, fence));
  } catch {
    return "ambiguous";
  }
  if (fence && changed(results[0]) !== 1) {
    return "fenced";
  }
  const writes = changed(results[fence ? 1 : 0]);
  if (writes === 1) {
    return "removed";
  }
  if (writes === 0) {
    return "conflict";
  }
  return "ambiguous";
}

export async function insertWatchedOnly(
  env: Env,
  product: MappedOmkarProduct,
  copy: { sourceLabel: string; priceNote: string },
  at: string,
  fence?: ManagementFence,
): Promise<"committed" | "conflict" | "ambiguous" | "fenced"> {
  const id = crypto.randomUUID();
  const price = usablePrice(product);
  if (price === null) {
    return "conflict";
  }
  const marker = fence ? crypto.randomUUID() : null;
  const values = [
    id,
    product.retailerProductId,
    COLES_MARRICKVILLE_STORE_ID,
    product.name,
    product.brand,
    product.size,
    product.productUrl,
    product.imageUrl,
    price,
    product.regularPrice,
    product.promotionType,
    product.promotionKind,
    product.inStock ? 1 : 0,
    product.availabilityKnown ? 1 : 0,
    copy.sourceLabel,
    copy.priceNote,
    product.sourceTimestamp,
    at,
    at,
  ];
  const insertSql = `INSERT INTO watched_products (
        id, retailer_product_id, store_id, name, brand, size, product_url, image_url,
        current_price, regular_price, promotion_type, promotion_kind, in_stock, availability_known,
        source_label, price_note, source_timestamp, retrieved_at, target_price, monitoring_status,
        notification_eligible, created_at, revision
      ) ${marker
        ? `SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 'active', 0, ?, 0
           WHERE EXISTS (SELECT 1 FROM commit_tokens WHERE token = ?)
           ON CONFLICT(retailer_product_id, store_id) DO NOTHING`
        : `VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 'active', 0, ?, 0)
           ON CONFLICT(retailer_product_id, store_id) DO NOTHING`}`;
  const statements = [
    env.DB.prepare(insertSql).bind(...values, ...(marker ? [marker] : [])),
    env.DB.prepare(
      `INSERT INTO price_observations (product_id, observed_at, price, regular_price, promotion_type)
       SELECT ?, ?, ?, ?, ?
       WHERE changes() = 1
         AND EXISTS (SELECT 1 FROM watched_products WHERE id = ?)`,
    ).bind(id, at, price, product.regularPrice, product.promotionType, id),
  ];
  if (fence && marker) {
    statements.unshift(openManagementFence(env, fence, marker));
    statements.push(closeManagementFence(env, marker));
  }
  const results = await env.DB.batch(statements);
  if (marker && changed(results[0]) !== 1) {
    return "fenced";
  }
  const writes = changed(results[marker ? 1 : 0]);
  if (writes === 1) {
    return "committed";
  }
  if (writes === 0) {
    return "conflict";
  }
  return "ambiguous";
}

export async function history(env: Env, id: string): Promise<{ observedAt: string; price: number; regularPrice?: number; promotionType: string }[]> {
  const rows = await env.DB.prepare(
    `SELECT observed_at, price, regular_price, promotion_type
     FROM price_observations WHERE product_id = ? AND price IS NOT NULL ORDER BY id ASC`,
  )
    .bind(id)
    .all<{ observed_at: string; price: number; regular_price: number | null; promotion_type: string }>();
  return rows.results.map((row) => ({
    observedAt: row.observed_at,
    price: row.price,
    ...(typeof row.regular_price === "number" ? { regularPrice: row.regular_price } : {}),
    promotionType: row.promotion_type,
  }));
}
