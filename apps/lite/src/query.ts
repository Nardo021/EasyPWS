import {
  classifyQuote,
  COLES_MARRICKVILLE_STORE_ID,
  trustedUtcMs,
  type FreshnessVerdict,
  type SourceAge,
  type SourceTimestampState,
} from "@easypws/adapters";
import {
  detailsReported,
  HttpError,
  omkarMode,
  searchReported,
  type Env,
} from "./catalogue.js";
import { DB_NOW_SQL, managementFenceOpen, type ManagementFence } from "./fence.js";
import { sydneyDay } from "./monitor.js";
import {
  balancedHtml,
  compactStamp,
  esc,
  fitListing,
  money,
  productCardPair,
  titledName,
} from "./present.js";

export const TELEGRAM_QUERY_BUDGET = 5;
const CACHE_TTL_MS = 10 * 60 * 1000;
const CACHE_MAX_ROWS = 32;
const SEARCH_LIMIT = 5;
const STORED_LIMIT = 8;
const MAX_TEXT = 3500;
const DISCLAIMER = "不是 Coles 官方核验价。";

export type QueryStatus =
  | "ok"
  | "unavailable"
  | "invalid"
  | "stale"
  | "provider_error"
  | "quota"
  | "not_found"
  | "rejected";

/**
 * telegram-html-v1. `text` is always plain so an older Telegram worker shows it literally.
 * Deploy Telegram before Price. Roll Price back before Telegram.
 * Do not roll back the rotated webhook secret.
 */
export const TELEGRAM_HTML_V1 = "telegram-html-v1";

export interface PriceQueryReply {
  status: QueryStatus;
  /** Plain text. Safe for a Telegram worker that does not understand format. */
  text: string;
  format?: typeof TELEGRAM_HTML_V1;
  html?: string;
}

type LiveOperation = "search" | "price";
type StoredOperation = "watchlist" | "history" | "deals";
type QueryOperation = LiveOperation | StoredOperation;
export type CountedTelegramOperation = LiveOperation | "add" | "refresh";

interface QueryInput {
  operation: QueryOperation;
  argument: string;
  requestKey: string;
}

interface CachedItem {
  sku: string;
  name: string;
  brand?: string;
  size?: string;
  price: number;
  regular: number | null;
  sourceTimestamp: string | null;
}

interface CachedPayload {
  retrievedAt: string;
  items: CachedItem[];
}

const STATUSES = new Set<QueryStatus>([
  "ok",
  "unavailable",
  "invalid",
  "stale",
  "provider_error",
  "quota",
  "not_found",
  "rejected",
]);

function reply(status: QueryStatus, text: string, html?: string): PriceQueryReply {
  const plainText = boundedPlain(text);
  const marked = html && balancedHtml(html, MAX_TEXT) ? html : undefined;
  return marked
    ? { status, text: plainText, format: TELEGRAM_HTML_V1, html: marked }
    : { status, text: plainText };
}

function boundedPlain(text: string): string {
  const trimmed = plain(text, text.length);
  if (trimmed.length === 0) {
    return "查询结果无法使用。";
  }
  if (trimmed.length <= MAX_TEXT) {
    return trimmed;
  }
  const cut = trimmed.slice(0, MAX_TEXT);
  const line = cut.lastIndexOf("\n");
  const bounded = (line > 0 ? cut.slice(0, line) : "查询结果无法使用。").trim();
  return bounded.length > 0 ? bounded : "查询结果无法使用。";
}

function plain(value: string, max: number): string {
  let cleaned = "";
  for (const char of value) {
    const code = char.charCodeAt(0);
    if (code === 10 || (code >= 32 && code !== 127)) {
      cleaned += char;
    }
  }
  const trimmed = cleaned.trim();
  return trimmed.length <= max ? trimmed : trimmed.slice(0, max).trim();
}


function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isReply(value: QueryInput | PriceQueryReply): value is PriceQueryReply {
  return "status" in value;
}

function parseInput(value: unknown): QueryInput | PriceQueryReply {
  if (!isRecord(value)) {
    return reply("invalid", "查询参数无法使用。");
  }
  for (const key of Object.keys(value)) {
    if (key !== "operation" && key !== "argument" && key !== "requestKey") {
      return reply("invalid", "查询参数无法使用。");
    }
  }
  if ("argument" in value && typeof value["argument"] !== "string") {
    return reply("invalid", "查询参数无法使用。");
  }
  if ("requestKey" in value && typeof value["requestKey"] !== "string") {
    return reply("invalid", "查询参数无法使用。");
  }
  const operation = value["operation"];
  if (operation !== "search" && operation !== "price" && operation !== "watchlist"
    && operation !== "history" && operation !== "deals") {
    return reply("invalid", "不支持这个查询。");
  }
  const argument = typeof value["argument"] === "string" ? value["argument"].trim() : "";
  const requestKey = typeof value["requestKey"] === "string" ? value["requestKey"] : "";
  if (argument.length > 80 || requestKey.length > 64) {
    return reply("invalid", "查询参数过长。");
  }
  if ((operation === "watchlist" || operation === "deals") && argument.length > 0) {
    return reply("invalid", "这个命令不接受参数。");
  }
  return { operation, argument, requestKey };
}

function liveArgument(operation: LiveOperation, argument: string): PriceQueryReply | string {
  if (operation === "search") {
    if (argument.length < 2 || argument.length > 80) {
      return reply("invalid", "搜索词需要 2 到 80 个字符。");
    }
    return argument.replace(/\s+/g, " ").toLowerCase();
  }
  if (!/^[1-9]\d{0,11}$/.test(argument)) {
    return reply("invalid", "SKU 必须是数字商品编号。");
  }
  return argument;
}

async function digest(value: string): Promise<string> {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return [...new Uint8Array(bytes)].map((part) => part.toString(16).padStart(2, "0")).join("");
}

export async function claimTelegramIdentity(
  env: Env,
  requestKey: string,
  operation: CountedTelegramOperation,
  argumentDigest: string,
  now: Date,
  admission?: ManagementFence,
): Promise<"claimed" | "replay" | "mismatch" | "ambiguous" | "fenced"> {
  const at = now.toISOString();
  const inserted = admission
    ? await env.DB.prepare(
      `INSERT INTO telegram_query_identities (request_key, argument_digest, operation, created_at)
       SELECT ?, ?, ?, ?
       WHERE NOT EXISTS (SELECT 1 FROM telegram_query_identities WHERE request_key = ?)
         AND EXISTS (
           SELECT 1 FROM telegram_management_intents
           WHERE token_digest = ?
             AND operation = ?
             AND status = 'claimed'
             AND execution_deadline > ${DB_NOW_SQL}
         )`,
    ).bind(
      requestKey,
      argumentDigest,
      operation,
      at,
      requestKey,
      admission.tokenDigest,
      admission.operation,
    ).run()
    : await env.DB.prepare(
      `INSERT INTO telegram_query_identities (request_key, argument_digest, operation, created_at)
       SELECT ?, ?, ?, ?
       WHERE NOT EXISTS (SELECT 1 FROM telegram_query_identities WHERE request_key = ?)`,
    ).bind(requestKey, argumentDigest, operation, at, requestKey).run();
  const changes = inserted.meta?.changes;
  if (changes !== 0 && changes !== 1) {
    return "ambiguous";
  }
  if (changes === 1) {
    return "claimed";
  }
  const existing = await env.DB.prepare(
    "SELECT argument_digest, operation FROM telegram_query_identities WHERE request_key = ?",
  ).bind(requestKey).first<{ argument_digest: string; operation: string }>();
  if (!existing) {
    if (!admission) {
      return "ambiguous";
    }
    return (await managementFenceOpen(env, admission)) ? "ambiguous" : "fenced";
  }
  if (existing.argument_digest === argumentDigest && existing.operation === operation) {
    return "replay";
  }
  return "mismatch";
}

export async function reserveTelegramAttempt(
  env: Env,
  requestKey: string,
  operation: CountedTelegramOperation,
  now: Date,
  admission?: ManagementFence,
): Promise<"reserved" | "replay" | "quota" | "ambiguous" | "fenced"> {
  if (!/^[0-9a-f]{64}$/.test(requestKey)) {
    return "ambiguous";
  }
  const day = sydneyDay(now);
  const at = now.toISOString();
  const inserted = admission
    ? await env.DB.prepare(
      `INSERT INTO telegram_query_reservations (request_key, sydney_day, operation, created_at)
       SELECT ?, ?, ?, ?
       WHERE NOT EXISTS (SELECT 1 FROM telegram_query_reservations WHERE request_key = ?)
         AND (SELECT COUNT(*) FROM telegram_query_reservations WHERE sydney_day = ?) < ?
         AND EXISTS (
           SELECT 1 FROM telegram_management_intents
           WHERE token_digest = ?
             AND operation = ?
             AND status = 'claimed'
             AND execution_deadline > ${DB_NOW_SQL}
         )`,
    ).bind(
      requestKey,
      day,
      operation,
      at,
      requestKey,
      day,
      TELEGRAM_QUERY_BUDGET,
      admission.tokenDigest,
      admission.operation,
    ).run()
    : await env.DB.prepare(
      `INSERT INTO telegram_query_reservations (request_key, sydney_day, operation, created_at)
       SELECT ?, ?, ?, ?
       WHERE NOT EXISTS (SELECT 1 FROM telegram_query_reservations WHERE request_key = ?)
         AND (SELECT COUNT(*) FROM telegram_query_reservations WHERE sydney_day = ?) < ?`,
    ).bind(requestKey, day, operation, at, requestKey, day, TELEGRAM_QUERY_BUDGET).run();
  const changes = inserted.meta?.changes;
  if (changes !== 0 && changes !== 1) {
    return "ambiguous";
  }
  if (changes === 1) {
    return "reserved";
  }
  const existing = await env.DB.prepare(
    "SELECT request_key FROM telegram_query_reservations WHERE request_key = ?",
  ).bind(requestKey).first<{ request_key: string }>();
  if (existing) {
    return "replay";
  }
  if (!admission) {
    return "quota";
  }
  return (await managementFenceOpen(env, admission)) ? "quota" : "fenced";
}

/**
 * Local retention clock. It does not use the upstream five-minute source skew.
 * One assessment instant T is captured for the read. A row is usable only when
 * retrievedAt and storedAt are valid UTC, retrievedAt <= storedAt <= T, and both
 * ages are <= CACHE_TTL_MS. Age equal to the TTL stays inside. One millisecond
 * past it does not. storedAt after T, or retrievedAt after storedAt, is an
 * invalid miss. Storage older than the TTL is expired.
 */
function localCacheVerdict(
  retrievedAt: string,
  storedAt: string,
  assessedMs: number,
): "ok" | "expired" | "invalid" {
  const storedMs = trustedUtcMs(storedAt);
  const retrievedMs = trustedUtcMs(retrievedAt);
  if (storedMs === null || retrievedMs === null || storedMs > assessedMs || retrievedMs > storedMs) {
    return "invalid";
  }
  if (assessedMs - storedMs > CACHE_TTL_MS) {
    return "expired";
  }
  if (assessedMs - retrievedMs > CACHE_TTL_MS) {
    return "invalid";
  }
  return "ok";
}

async function readCache(
  env: Env,
  cacheKey: string,
  assessedAt: Date,
): Promise<CachedPayload | "expired" | "invalid" | null> {
  const row = await env.DB.prepare(
    "SELECT payload, stored_at FROM telegram_query_cache WHERE cache_key = ?",
  ).bind(cacheKey).first<{ payload: string; stored_at: string }>();
  if (!row) {
    return null;
  }
  const assessedMs = assessedAt.getTime();
  const storedMs = trustedUtcMs(row.stored_at);
  if (storedMs === null || storedMs > assessedMs) {
    return "invalid";
  }
  if (assessedMs - storedMs > CACHE_TTL_MS) {
    return "expired";
  }
  const payload = parseCached(row.payload);
  if (!payload) {
    return "invalid";
  }
  const verdict = localCacheVerdict(payload.retrievedAt, row.stored_at, assessedMs);
  return verdict === "ok" ? payload : verdict;
}

function parseCached(payload: string): CachedPayload | null {
  if (payload.length === 0 || payload.length > 4000) {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(payload) as unknown;
  } catch {
    return null;
  }
  if (!isRecord(parsed) || typeof parsed["retrievedAt"] !== "string" || !Array.isArray(parsed["items"])) {
    return null;
  }
  if (parsed["items"].length < 1 || parsed["items"].length > SEARCH_LIMIT) {
    return null;
  }
  const items: CachedItem[] = [];
  for (const item of parsed["items"]) {
    if (!isRecord(item) || typeof item["sku"] !== "string" || typeof item["name"] !== "string") {
      return null;
    }
    if (!/^[1-9]\d{0,11}$/.test(item["sku"]) || item["name"].trim().length === 0 || item["name"].length > 80) {
      return null;
    }
    if (typeof item["price"] !== "number" || !Number.isFinite(item["price"]) || item["price"] < 0) {
      return null;
    }
    const regular = item["regular"];
    if (regular !== null && (typeof regular !== "number" || !Number.isFinite(regular) || regular < 0)) {
      return null;
    }
    const sourceTimestamp = item["sourceTimestamp"];
    if (sourceTimestamp !== null && typeof sourceTimestamp !== "string") {
      return null;
    }
    if (typeof sourceTimestamp === "string" && sourceTimestamp.length > 40) {
      return null;
    }
    const brand = typeof item["brand"] === "string" ? plain(item["brand"], 40) : "";
    const size = typeof item["size"] === "string" ? plain(item["size"], 40) : "";
    items.push({
      sku: item["sku"],
      name: plain(item["name"], 80),
      ...(brand ? { brand } : {}),
      ...(size ? { size } : {}),
      price: item["price"],
      regular,
      sourceTimestamp,
    });
  }
  return { retrievedAt: parsed["retrievedAt"], items };
}

async function writeCache(env: Env, cacheKey: string, payload: CachedPayload): Promise<void> {
  const body = JSON.stringify({ retrievedAt: payload.retrievedAt, items: payload.items });
  if (body.length > 4000) {
    return;
  }
  const writtenAt = new Date();
  const at = writtenAt.toISOString();
  const expiredBefore = new Date(writtenAt.getTime() - CACHE_TTL_MS).toISOString();
  await env.DB.batch([
    env.DB.prepare(
      "INSERT OR REPLACE INTO telegram_query_cache (cache_key, payload, stored_at) VALUES (?, ?, ?)",
    ).bind(cacheKey, body, at),
    env.DB.prepare("DELETE FROM telegram_query_cache WHERE stored_at < ?").bind(expiredBefore),
    env.DB.prepare(
      `DELETE FROM telegram_query_cache WHERE cache_key IN (
         SELECT cache_key FROM telegram_query_cache
         ORDER BY stored_at DESC, cache_key DESC
         LIMIT -1 OFFSET ?
       )`,
    ).bind(CACHE_MAX_ROWS),
  ]);
}

function sourceStateLabel(state: SourceTimestampState): string {
  switch (state) {
    case "present":
      return "来源时间已记录";
    case "missing":
      return "来源时间缺失";
    case "invalid":
      return "来源时间无效";
    default: {
      const unreachable: never = state;
      return unreachable;
    }
  }
}

function sourceAgeLabel(age: SourceAge): string {
  switch (age) {
    case "current":
      return "来源时效在 24 小时内";
    case "old":
      return "来源时效已超过 24 小时";
    case "unknown":
      return "来源时效未知";
    default: {
      const unreachable: never = age;
      return unreachable;
    }
  }
}

function freshnessLabel(freshness: FreshnessVerdict): string {
  switch (freshness) {
    case "fresh":
      return "新鲜度已另行确认";
    case "stale":
      return "这是历史报告价，不是当前价格";
    case "unknown":
      return "新鲜度未知，不能视为最新价格";
    default: {
      const unreachable: never = freshness;
      return unreachable;
    }
  }
}

function evidenceSentence(item: CachedItem, retrievedAt: string, assessedAt: string): string {
  const classified = classifyQuote({
    id: item.sku,
    name: item.name,
    currency: "AUD",
    price: item.price,
    isAvailable: true,
    isOnSpecial: false,
    retrievedAt,
    sourceTimestamp: item.sourceTimestamp,
    assessedAt,
  });
  const source = classified.sourceTimestampState === "present" && item.sourceTimestamp
    && trustedUtcMs(item.sourceTimestamp) !== null
    ? `来源时间 ${compactStamp(item.sourceTimestamp)}`
    : sourceStateLabel(classified.sourceTimestampState);
  return `${source}。${sourceAgeLabel(classified.sourceAge)}。${freshnessLabel(classified.freshness)}。`;
}

function formatLive(
  items: CachedItem[],
  retrievedAt: string,
  cached: boolean,
  assessedAt: string,
  operation: LiveOperation,
): { text: string; html: string } {
  const shown = items.slice(0, SEARCH_LIMIT);
  const evidences = shown.map((item) => evidenceSentence(item, retrievedAt, assessedAt));
  const shared = evidences.length > 0 && evidences.every((item) => item === evidences[0]) ? evidences[0] ?? "" : "";
  const taken = cached ? "10 分钟内缓存，不代表仍是最新价格" : "刚刚取回";
  const note = [`${compactStamp(retrievedAt)} 取回 · ${taken}`, DISCLAIMER, shared].filter((part) => part.length > 0).join("\n");
  const cards = shown.map((item, index) => productCardPair({
    name: titledName(item.name, item.brand, item.size),
    sku: item.sku,
    price: item.price,
    regular: item.regular,
    when: null,
    whenLabel: "",
    detail: shared ? null : evidences[index] ?? null,
  }));
  const title = operation === "search" ? (count: number) => `搜索 · ${count} 件` : () => "价格";
  return fitListing(title, note, cards, MAX_TEXT);
}

function toCachedItem(product: {
  retailerProductId: string;
  name: string;
  brand?: string | null;
  size?: string | null;
  currentPrice: number | null;
  regularPrice: number | null;
  sourceTimestamp: string | null;
  quoteUse: string;
}): CachedItem | null {
  if (product.quoteUse !== "review_only" || typeof product.currentPrice !== "number"
    || !Number.isFinite(product.currentPrice) || product.currentPrice < 0) {
    return null;
  }
  if (!/^[1-9]\d{0,11}$/.test(product.retailerProductId)) {
    return null;
  }
  const brand = product.brand ? plain(product.brand, 40) : "";
  const size = product.size ? plain(product.size, 40) : "";
  return {
    sku: product.retailerProductId,
    name: plain(product.name, 80),
    ...(brand ? { brand } : {}),
    ...(size ? { size } : {}),
    price: product.currentPrice,
    regular: typeof product.regularPrice === "number" && Number.isFinite(product.regularPrice)
      && product.regularPrice >= 0
      ? product.regularPrice
      : null,
    sourceTimestamp: product.sourceTimestamp,
  };
}

async function liveQuery(env: Env, input: QueryInput, now: Date, cacheAssessedAt?: Date): Promise<PriceQueryReply> {
  const operation = input.operation === "price" ? "price" : "search";
  const argument = liveArgument(operation, input.argument);
  if (typeof argument !== "string") {
    return argument;
  }
  if (!/^[0-9a-f]{64}$/.test(input.requestKey)) {
    return reply("invalid", "查询身份无法使用。");
  }
  const mode = omkarMode(env);
  if (mode !== "live") {
    return reply("rejected", "已拒绝示例价格。没有把示例数据当作当前 Coles 价格，也没有把它写入缓存。");
  }
  const argumentDigest = await digest(`${operation}|${argument}`);
  let claim: "claimed" | "replay" | "mismatch" | "ambiguous" | "fenced";
  try {
    claim = await claimTelegramIdentity(env, input.requestKey, operation, argumentDigest, now);
  } catch {
    return reply("provider_error", "查询身份没有确认，已停止。没有自动重试。");
  }
  if (claim === "replay") {
    return reply("rejected", "这条查询已经处理过。没有把旧缓存当作新的当前价格。");
  }
  if (claim === "mismatch") {
    return reply("rejected", "这条查询身份和参数不一致，已拒绝。");
  }
  if (claim === "ambiguous" || claim === "fenced") {
    return reply("provider_error", "查询身份没有确认，已停止。没有自动重试。");
  }
  if (claim !== "claimed") {
    const unreachable: never = claim;
    return unreachable;
  }
  const assessedAt = cacheAssessedAt ?? new Date();
  const cacheKey = await digest(`${operation}|${COLES_MARRICKVILLE_STORE_ID}|${argument}`);
  const cached = await readCache(env, cacheKey, assessedAt);
  if (cached && cached !== "expired" && cached !== "invalid") {
    const rendered = formatLive(cached.items, cached.retrievedAt, true, assessedAt.toISOString(), operation);
    return reply("ok", rendered.text, rendered.html);
  }
  let gate: "reserved" | "replay" | "quota" | "ambiguous" | "fenced";
  try {
    gate = await reserveTelegramAttempt(env, input.requestKey, operation, now);
  } catch {
    return reply("provider_error", "查询额度没有确认，已停止。没有自动重试。");
  }
  if (gate === "replay") {
    return reply("rejected", "这条查询已经处理过。没有把旧缓存当作新的当前价格。");
  }
  if (gate === "quota") {
    if (cached === "expired") {
      return reply("stale", "缓存已过期，今日未缓存查询额度已用完。没有把旧价格当作当前价格。");
    }
    return reply("quota", "今日 Telegram 未缓存请求已用完 5 次。搜索、价格、确认后的加入和刷新共用这次数。这不是全局供应商额度上限。");
  }
  if (gate === "ambiguous" || gate === "fenced") {
    return reply("provider_error", "查询额度没有确认，已停止。没有自动重试。");
  }
  if (gate !== "reserved") {
    const unreachable: never = gate;
    return unreachable;
  }
  try {
    const items: CachedItem[] = [];
    if (operation === "search") {
      const products = await searchReported(env, argument);
      const retrievedAt = new Date().toISOString();
      for (const product of products) {
        const item = toCachedItem(product);
        if (item) {
          items.push(item);
        }
        if (items.length >= SEARCH_LIMIT) {
          break;
        }
      }
      if (items.length === 0) {
        return reply("unavailable", "没有可用的商品报价。这次查询已计入今日次数，没有自动重试。");
      }
      const payload = { retrievedAt, items };
      await writeCache(env, cacheKey, payload);
      const rendered = formatLive(items, retrievedAt, false, retrievedAt, operation);
      return reply("ok", rendered.text, rendered.html);
    } else {
      const loaded = await detailsReported(env, argument);
      const retrievedAt = new Date().toISOString();
      if (!loaded.live) {
        return reply("rejected", "已拒绝示例价格。没有把示例数据当作当前 Coles 价格。");
      }
      const item = toCachedItem(loaded.product);
      if (item) {
        items.push(item);
      } else if (loaded.product.quoteUse === "unpriced") {
        return reply("unavailable", `SKU ${argument} 没有可用价格。${DISCLAIMER}这次失败或空结果已计入今日查询次数。`);
      }
      if (items.length === 0) {
        return reply("unavailable", "没有可用的商品报价。这次查询已计入今日次数，没有自动重试。");
      }
      const payload = { retrievedAt, items };
      await writeCache(env, cacheKey, payload);
      const rendered = formatLive(items, retrievedAt, false, retrievedAt, operation);
      return reply("ok", rendered.text, rendered.html);
    }
  } catch (error) {
    if (error instanceof HttpError) {
      if (error.status === 404) {
        return reply("not_found", "没有找到这个商品。没有自动重试。这次查询已计入今日次数。");
      }
      if (error.message.includes("门店不是")) {
        return reply("rejected", "返回的门店不是 4166，已拒绝。没有把它当作价格。这次查询已计入今日次数。");
      }
      if (error.status === 429) {
        return reply("provider_error", "价格源额度受限。这次失败已计入今日查询次数，没有自动重试。这不是 Telegram 的 5 次本地额度。");
      }
      return reply("provider_error", "价格源没有返回可用结果。这次失败已计入今日查询次数，没有自动重试。");
    }
    return reply("provider_error", "价格查询没有完成。没有自动重试。若额度已预留，这次会计入今日次数。");
  }
}

interface StoredRow {
  retailer_product_id: string;
  name: string;
  brand: string | null;
  size: string | null;
  product_url: string;
  current_price: number | null;
  regular_price: number | null;
  source_label: string;
  price_note: string;
  retrieved_at: string | null;
}

function storedCard(row: StoredRow, whenLabel: string) {
  return productCardPair({
    name: titledName(row.name, row.brand, row.size),
    sku: row.retailer_product_id,
    price: typeof row.current_price === "number" ? row.current_price : null,
    regular: typeof row.regular_price === "number" ? row.regular_price : null,
    when: row.retrieved_at,
    whenLabel,
  });
}

async function watchlist(env: Env): Promise<PriceQueryReply> {
  const rows = await env.DB.prepare(
    `SELECT retailer_product_id, name, brand, size, product_url, current_price, regular_price,
            source_label, price_note, retrieved_at
     FROM watched_products WHERE store_id = ?
     ORDER BY created_at DESC LIMIT ?`,
  ).bind(COLES_MARRICKVILLE_STORE_ID, STORED_LIMIT).all<StoredRow>();
  if (rows.results.length === 0) {
    return reply("ok", "收藏是空的。");
  }
  const rendered = fitListing(
    (shown) => `收藏 · ${shown} 件`,
    DISCLAIMER,
    rows.results.map((row) => storedCard(row, "已记录报价")),
    MAX_TEXT,
  );
  return reply("ok", rendered.text, rendered.html);
}

async function history(env: Env, argument: string): Promise<PriceQueryReply> {
  if (!/^[1-9]\d{0,11}$/.test(argument)) {
    return reply("invalid", "历史查询需要数字 SKU。");
  }
  const product = await env.DB.prepare(
    `SELECT id, name FROM watched_products WHERE retailer_product_id = ? AND store_id = ?`,
  ).bind(argument, COLES_MARRICKVILLE_STORE_ID).first<{ id: string; name: string }>();
  if (!product) {
    return reply("not_found", "收藏里没有这个商品。");
  }
  const rows = await env.DB.prepare(
    `SELECT observed_at, price FROM price_observations
     WHERE product_id = ? AND price IS NOT NULL
     ORDER BY id DESC LIMIT ?`,
  ).bind(product.id, STORED_LIMIT).all<{ observed_at: string; price: number }>();
  const points = [...rows.results].reverse();
  if (points.length === 0) {
    return reply("unavailable", `SKU ${argument} 没有已保存的价格记录。`);
  }
  const name = titledName(product.name);
  const head = [
    name,
    `SKU ${argument}`,
    `已保存的历史记录。${DISCLAIMER}`,
    "这些是已保存的观察，不是当前价格。",
  ];
  const htmlHead = [
    `<b>${esc(name.length > 0 ? name : "未命名商品")}</b>`,
    `SKU ${esc(argument)}`,
    `已保存的历史记录。${DISCLAIMER}`,
    "这些是已保存的观察，不是当前价格。",
  ];
  const lines = points.map((point) => `记录时间 ${compactStamp(point.observed_at)} · ${money(point.price)}`);
  let kept = lines.length;
  let text = "";
  let html = "";
  while (kept >= 0) {
    const omitted = lines.length - kept;
    const tail = omitted > 0 ? [`还有 ${omitted} 条更早的记录未显示。`] : [];
    text = [...head, ...lines.slice(lines.length - kept), ...tail].join("\n");
    html = [...htmlHead, ...lines.slice(lines.length - kept), ...tail].join("\n");
    if (text.length <= MAX_TEXT && balancedHtml(html, MAX_TEXT)) {
      break;
    }
    kept -= 1;
  }
  if (kept < 0 || text.length > MAX_TEXT || !balancedHtml(html, MAX_TEXT)) {
    return reply("ok", "结果太长，无法完整显示。");
  }
  return reply("ok", text, html);
}

async function deals(env: Env): Promise<PriceQueryReply> {
  const rows = await env.DB.prepare(
    `SELECT retailer_product_id, name, brand, size, product_url, current_price, regular_price,
            source_label, price_note, retrieved_at
     FROM watched_products
     WHERE store_id = ?
       AND current_price IS NOT NULL
       AND regular_price IS NOT NULL
       AND current_price < regular_price
     ORDER BY created_at DESC LIMIT ?`,
  ).bind(COLES_MARRICKVILLE_STORE_ID, STORED_LIMIT).all<StoredRow>();
  if (rows.results.length === 0) {
    return reply("ok", "收藏里没有已记录的折扣。");
  }
  const rendered = fitListing(
    (shown) => `🔥 收藏优惠 · ${shown} 件`,
    DISCLAIMER,
    rows.results.map((row) => storedCard(row, "已记录报价")),
    MAX_TEXT,
  );
  return reply("ok", rendered.text, rendered.html);
}

export function acceptQueryReply(value: unknown): PriceQueryReply | null {
  if (!isRecord(value)) {
    return null;
  }
  const status = value["status"];
  const text = value["text"];
  if (typeof status !== "string" || !STATUSES.has(status as QueryStatus) || typeof text !== "string") {
    return null;
  }
  if (text.length === 0 || text.length > MAX_TEXT) {
    return null;
  }
  for (const char of text) {
    const code = char.charCodeAt(0);
    if (code !== 10 && (code < 32 || code === 127)) {
      return null;
    }
  }
  const format = value["format"];
  const html = value["html"];
  if (format === undefined && html === undefined) {
    return { status: status as QueryStatus, text };
  }
  if (format === TELEGRAM_HTML_V1 && typeof html === "string" && balancedHtml(html, MAX_TEXT)) {
    return { status: status as QueryStatus, text, format: TELEGRAM_HTML_V1, html };
  }
  return { status: status as QueryStatus, text };
}

/** Read-only Telegram query. Search and price may call Omkar once; stored commands never do. */
export async function runPriceQuery(
  env: Env,
  input: unknown,
  now = new Date(),
  cacheAssessedAt?: Date,
): Promise<PriceQueryReply> {
  const parsed = parseInput(input);
  if (isReply(parsed)) {
    return parsed;
  }
  const query = parsed;
  switch (query.operation) {
    case "search":
    case "price":
      return liveQuery(env, query, now, cacheAssessedAt);
    case "watchlist":
      return watchlist(env);
    case "history":
      return history(env, query.argument);
    case "deals":
      return deals(env);
    default: {
      const unreachable: never = query.operation;
      return unreachable;
    }
  }
}
