import { classifyQuote, COLES_MARRICKVILLE_STORE_ID, parseColesProductId } from "@easypws/adapters";
import type { MappedOmkarProduct } from "@easypws/adapters/omkar";
import { setTelegramAlertsAtEpoch } from "./alerts.js";
import { detailsReported, HttpError, omkarMode, sourceCopy, type Env } from "./catalogue.js";
import { commitWatchedPrice } from "./commit.js";
import { monitorUsage, sydneyDay } from "./monitor.js";
import {
  claimTelegramIdentity,
  reserveTelegramAttempt,
  TELEGRAM_QUERY_BUDGET,
  type CountedTelegramOperation,
} from "./query.js";
import {
  insertWatchedOnly,
  readSkuSnapshot,
  removeItemAtRevision,
  setStatusAtRevision,
  setTargetAtRevision,
} from "./watch.js";

const CONFIRM_TTL_MS = 5 * 60 * 1000;
const MAX_PENDING = 8;
const RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_TEXT = 3500;

export type ManagementStatus =
  | "preview"
  | "ok"
  | "cancelled"
  | "conflict"
  | "expired"
  | "invalid"
  | "quota"
  | "rejected"
  | "provider_error"
  | "unknown"
  | "unavailable";

export interface ManagementButton {
  text: string;
  data: string;
}

export interface ManagementReply {
  status: ManagementStatus;
  text: string;
  token?: string;
  buttons?: ManagementButton[];
}

interface AddPayload {
  operation: "add";
  sku: string;
}

interface ProductPayload {
  operation: "remove" | "target" | "pause" | "resume" | "refresh";
  sku: string;
  productId: string;
  revision: number;
  target: number | null;
}

interface AlertPayload {
  operation: "alerts";
  enabled: boolean;
  epoch: number;
}

type Payload = AddPayload | ProductPayload | AlertPayload;

interface IntentRow {
  operation: string;
  argument_digest: string;
  payload: string;
  store_id: string;
  expected_product_id: string | null;
  expected_revision: number | null;
  expected_consent_epoch: number | null;
  status: string;
  outcome: string | null;
}

function reply(status: ManagementStatus, text: string, extra: Partial<ManagementReply> = {}): ManagementReply {
  const clean = clip(text);
  return { status, text: clean, ...extra };
}

function clip(text: string): string {
  const trimmed = text.replace(/[^\S\n]+/g, " ").trim();
  return trimmed.length <= MAX_TEXT ? trimmed : `${trimmed.slice(0, MAX_TEXT)}…`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function digest(value: string): Promise<string> {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return [...new Uint8Array(bytes)].map((part) => part.toString(16).padStart(2, "0")).join("");
}

function newToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

function validToken(token: string): boolean {
  return /^[A-Za-z0-9_-]{22}$/.test(token);
}

function buttonsFor(token: string): ManagementButton[] {
  const confirm = `c:${token}`;
  const cancel = `x:${token}`;
  if (new TextEncoder().encode(confirm).byteLength > 64 || new TextEncoder().encode(cancel).byteLength > 64) {
    return [];
  }
  return [
    { text: "确认", data: confirm },
    { text: "取消", data: cancel },
  ];
}

function changesOf(result: { meta?: { changes?: number } } | undefined): number | null {
  const changes = result?.meta?.changes;
  return typeof changes === "number" ? changes : null;
}

function parseSku(value: string): string | null {
  const trimmed = value.trim();
  if (/^[1-9]\d{0,11}$/.test(trimmed)) {
    return trimmed;
  }
  return parseColesProductId(trimmed);
}

function parseAmount(value: string): number | null | "invalid" {
  if (value === "off") {
    return null;
  }
  if (!/^(?:0|[1-9]\d{0,3})(?:\.\d{1,2})?$/.test(value)) {
    return "invalid";
  }
  const amount = Number(value);
  if (!Number.isFinite(amount) || amount < 0 || amount > 9999.99) {
    return "invalid";
  }
  return amount;
}

function aud(value: number): string {
  return `AUD ${value.toFixed(2)}`;
}

async function sweep(env: Env, now: Date): Promise<void> {
  const at = now.toISOString();
  const keepAfter = new Date(now.getTime() - RETENTION_MS).toISOString();
  await env.DB.batch([
    env.DB.prepare(
      `UPDATE telegram_management_intents
       SET status = 'expired', outcome = 'expired', finished_at = ?
       WHERE status = 'pending' AND expires_at <= ?`,
    ).bind(at, at),
    env.DB.prepare(
      `DELETE FROM telegram_management_intents
       WHERE status IN ('confirmed', 'cancelled', 'expired', 'conflict', 'failed', 'rejected')
         AND finished_at IS NOT NULL AND finished_at < ?`,
    ).bind(keepAfter),
  ]);
}

async function pendingCount(env: Env, now: Date): Promise<number> {
  const row = await env.DB.prepare(
    `SELECT COUNT(*) AS n FROM telegram_management_intents
     WHERE status = 'pending' AND expires_at > ?`,
  ).bind(now.toISOString()).first<{ n: number }>();
  return row?.n ?? 0;
}

async function insertIntent(
  env: Env,
  tokenDigest: string,
  payload: Payload,
  expected: { productId: string | null; revision: number | null; epoch: number | null },
  now: Date,
): Promise<void> {
  const encoded = JSON.stringify(payload);
  const at = now.toISOString();
  const expires = new Date(now.getTime() + CONFIRM_TTL_MS).toISOString();
  await env.DB.prepare(
    `INSERT INTO telegram_management_intents (
      token_digest, operation, argument_digest, payload, store_id,
      expected_product_id, expected_revision, expected_consent_epoch,
      status, created_at, expires_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
  ).bind(
    tokenDigest,
    payload.operation,
    await digest(encoded),
    encoded,
    COLES_MARRICKVILLE_STORE_ID,
    expected.productId,
    expected.revision,
    expected.epoch,
    at,
    expires,
  ).run();
}

function previewReply(text: string, token: string): ManagementReply {
  return reply("preview", `${text}\n确认码 ${token}\n5 分钟内发送 /confirm ${token}，或 /cancel ${token}。确认前不会请求价格源，也不会修改收藏。`, {
    token,
    buttons: buttonsFor(token),
  });
}

async function openIntent(
  env: Env,
  payload: Payload,
  expected: { productId: string | null; revision: number | null; epoch: number | null },
  text: string,
  now: Date,
): Promise<ManagementReply> {
  await sweep(env, now);
  if (await pendingCount(env, now) >= MAX_PENDING) {
    return reply("rejected", "待确认的操作已满。没有创建新的确认，也没有请求价格源。");
  }
  const token = newToken();
  if (!validToken(token)) {
    return reply("unknown", "确认码没有生成。没有请求价格源，也没有修改收藏。");
  }
  await insertIntent(env, await digest(token), payload, expected, now);
  return previewReply(text, token);
}

function productSnapshot(operation: ProductPayload["operation"], sku: string, row: {
  id: string;
  revision: number;
  target_price: number | null;
}): ProductPayload {
  return {
    operation,
    sku,
    productId: row.id,
    revision: row.revision,
    target: row.target_price,
  };
}

async function prepareProduct(
  env: Env,
  operation: ProductPayload["operation"],
  argument: string,
  now: Date,
): Promise<ManagementReply> {
  const parts = argument.split(/\s+/).filter((part) => part.length > 0);
  let skuText: string;
  let target: number | null | undefined;
  if (operation === "target") {
    if (parts.length !== 2) {
      return reply("invalid", "用法是 /target SKU 金额，或 /target SKU off。没有请求价格源。");
    }
    skuText = parts[0] ?? "";
    const parsed = parseAmount(parts[1] ?? "");
    if (parsed === "invalid") {
      return reply("invalid", "目标价必须是 0 到 9999.99 的 AUD，最多两位小数，或 off。没有请求价格源。");
    }
    target = parsed;
  } else if (parts.length !== 1) {
    return reply("invalid", "请提供一个数字 SKU。没有请求价格源，也没有修改收藏。");
  } else {
    skuText = parts[0] ?? "";
  }
  const sku = parseSku(skuText);
  if (!sku) {
    return reply("invalid", "SKU 必须是数字商品编号或 Coles 商品链接。没有请求价格源。");
  }
  const row = await readSkuSnapshot(env, sku);
  if (!row) {
    return reply("conflict", `收藏里没有 SKU ${sku}。没有请求价格源，也没有修改记录。`);
  }
  if (operation === "refresh" && row.monitoring_status !== "active") {
    return reply("conflict", "暂停的商品不能刷新。请先恢复监控。没有请求价格源。");
  }
  const payload = productSnapshot(operation, sku, row);
  if (operation === "target") {
    payload.target = target ?? null;
  }
  const sameTarget = operation === "target" && row.target_price === payload.target;
  const samePause = operation === "pause" && row.monitoring_status === "paused";
  const sameResume = operation === "resume" && row.monitoring_status === "active";
  const lines = previewLines(payload, row.monitoring_status, sameTarget || samePause || sameResume);
  return openIntent(env, payload, {
    productId: row.id,
    revision: row.revision,
    epoch: null,
  }, lines, now);
}

function previewLines(payload: ProductPayload, status: string, same: boolean): string {
  const where = `SKU ${payload.sku}，门店 ${COLES_MARRICKVILLE_STORE_ID}`;
  switch (payload.operation) {
    case "remove":
      return `将删除 ${where}。已保存的价格历史和这个商品的提醒事件会一并删除。价格变化记录和已投递的提醒审计会保留。已经发出的提醒不能撤回。`;
    case "target":
      return same
        ? `目标价已经是 ${payload.target === null ? "未设置" : aud(payload.target)}。确认不会再次修改，也不会请求价格源。`
        : `将把 ${where} 的目标价设为 ${payload.target === null ? "未设置" : aud(payload.target)}。不会请求价格源，也不会制造提醒。`;
    case "pause":
      return same
        ? "这个商品已经暂停。确认不会再次修改，也不会请求价格源。"
        : `将暂停 ${where}。排队中的这个商品提醒会被抑制。不会请求价格源，也不会制造新提醒。`;
    case "resume":
      return same
        ? "这个商品已经在监控。确认不会再次修改，也不会自动刷新价格。"
        : `将恢复 ${where} 的监控。不会自动刷新价格，也不会制造提醒。`;
    case "refresh":
      return `将向价格源查询 ${where} 的当前报告价，并在商品仍是当前版本时写入一条观察。当前状态是 ${status}。这可能为真实降价排队一条稍后发送的提醒，不会立刻发送测试提醒。`;
    default: {
      const unreachable: never = payload.operation;
      return unreachable;
    }
  }
}

async function prepareAdd(env: Env, argument: string, now: Date): Promise<ManagementReply> {
  const sku = parseSku(argument);
  if (!sku || argument.trim() !== sku && parseColesProductId(argument) !== sku) {
    return reply("invalid", "请提供一个数字 SKU 或 Coles 商品链接。没有请求价格源。");
  }
  const existing = await readSkuSnapshot(env, sku);
  if (existing) {
    return reply("conflict", `SKU ${sku} 已在收藏中。没有更新它，也没有请求价格源。`);
  }
  return openIntent(env, { operation: "add", sku }, {
    productId: null,
    revision: null,
    epoch: null,
  }, `将把 SKU ${sku} 加入门店 ${COLES_MARRICKVILLE_STORE_ID} 的收藏。确认时最多查询一次商品详情。如果确认前已经有人加入，会停止而不会覆盖。初次加入不会制造降价提醒。`, now);
}

async function prepareAlerts(env: Env, argument: string, now: Date): Promise<ManagementReply> {
  if (argument !== "on" && argument !== "off") {
    return reply("invalid", "用法是 /alerts、/alerts on 或 /alerts off。没有修改提醒。");
  }
  const row = await env.DB.prepare(
    "SELECT enabled, epoch FROM owner_alert_preference WHERE id = 1",
  ).first<{ enabled: number; epoch: number }>();
  if (!row || typeof row.epoch !== "number") {
    return reply("unknown", "提醒状态无法确认。没有修改提醒。");
  }
  const enabled = argument === "on";
  const same = (row.enabled === 1) === enabled;
  const text = enabled
    ? (same
      ? "提醒已经开启。确认不会再次变更，也不会补发旧提醒。"
      : "将开启之后的价格提醒。不会补发旧提醒，也不会制造一条测试提醒。")
    : (same
      ? "提醒已经关闭。确认不会再次变更。"
      : "将关闭提醒，并抑制尚未发出的排队提醒。已经发出的提醒不能撤回。");
  return openIntent(env, { operation: "alerts", enabled, epoch: row.epoch }, {
    productId: null,
    revision: null,
    epoch: row.epoch,
  }, text, now);
}

export async function prepareManagement(env: Env, input: unknown, now = new Date()): Promise<ManagementReply> {
  if (!isRecord(input)) {
    return reply("invalid", "管理参数无法使用。没有请求价格源。");
  }
  for (const key of Object.keys(input)) {
    if (key !== "operation" && key !== "argument") {
      return reply("invalid", "管理参数无法使用。没有请求价格源。");
    }
  }
  const operation = input["operation"];
  const argument = typeof input["argument"] === "string" ? input["argument"].trim() : "";
  if (argument.length > 300) {
    return reply("invalid", "参数过长。没有请求价格源，也没有修改收藏。");
  }
  try {
    switch (operation) {
      case "add":
        return await prepareAdd(env, argument, now);
      case "remove":
      case "target":
      case "pause":
      case "resume":
      case "refresh":
        return await prepareProduct(env, operation, argument, now);
      case "alerts":
        return await prepareAlerts(env, argument, now);
      default:
        return reply("invalid", "不支持这个管理操作。没有请求价格源。");
    }
  } catch {
    return reply("unknown", "确认没有创建。没有请求价格源，也没有修改收藏。");
  }
}

function parsePayload(raw: string): Payload | null {
  let value: unknown;
  try {
    value = JSON.parse(raw) as unknown;
  } catch {
    return null;
  }
  if (!isRecord(value)) {
    return null;
  }
  const operation = value["operation"];
  if (operation === "add" && typeof value["sku"] === "string" && parseSku(value["sku"]) === value["sku"]) {
    return { operation: "add", sku: value["sku"] };
  }
  if (operation === "alerts" && typeof value["enabled"] === "boolean" && typeof value["epoch"] === "number") {
    return { operation: "alerts", enabled: value["enabled"], epoch: value["epoch"] };
  }
  if (operation === "remove" || operation === "target" || operation === "pause"
    || operation === "resume" || operation === "refresh") {
    const sku = value["sku"];
    const productId = value["productId"];
    const revision = value["revision"];
    const target = value["target"];
    if (typeof sku !== "string" || parseSku(sku) !== sku || typeof productId !== "string"
      || typeof revision !== "number" || !Number.isInteger(revision)
      || (target !== null && typeof target !== "number")) {
      return null;
    }
    return { operation, sku, productId, revision, target };
  }
  return null;
}

async function readIntent(env: Env, tokenDigest: string): Promise<IntentRow | null> {
  return env.DB.prepare(
    `SELECT operation, argument_digest, payload, store_id, expected_product_id,
            expected_revision, expected_consent_epoch, status, outcome
     FROM telegram_management_intents WHERE token_digest = ?`,
  ).bind(tokenDigest).first<IntentRow>();
}

async function finishIntent(
  env: Env,
  tokenDigest: string,
  status: "confirmed" | "cancelled" | "conflict" | "failed" | "rejected" | "unknown",
  outcome: string,
  now: Date,
): Promise<"done" | "ambiguous"> {
  const result = await env.DB.prepare(
    `UPDATE telegram_management_intents
     SET status = ?, outcome = ?, finished_at = ?
     WHERE token_digest = ? AND status = 'claimed'`,
  ).bind(status, outcome, now.toISOString(), tokenDigest).run();
  return changesOf(result) === 1 ? "done" : "ambiguous";
}

function terminalReply(row: IntentRow): ManagementReply {
  switch (row.status) {
    case "confirmed":
      return reply("ok", "这个确认已经执行过。没有再次修改，也没有再次请求价格源。");
    case "cancelled":
      return reply("cancelled", "这个确认已经取消。没有修改收藏，也没有请求价格源。");
    case "expired":
      return reply("expired", "确认已过期。没有修改收藏，也没有请求价格源。");
    case "conflict":
      return reply("conflict", "商品状态已经变化，这次没有覆盖它，也没有再次请求价格源。");
    case "failed":
      return reply("provider_error", "这次操作已经结束。没有自动重试，也没有再次请求价格源。");
    case "rejected":
      return reply("rejected", "这次操作已经结束。没有自动重试，也没有再次请求价格源。");
    case "unknown":
    case "claimed":
      return reply("unknown", "上次执行结果不确定。没有自动重试，也没有再次请求价格源。");
    case "pending":
      return reply("expired", "确认已过期。没有修改收藏，也没有请求价格源。");
    default:
      return reply("unknown", "确认状态无法使用。没有自动重试，也没有请求价格源。");
  }
}

async function claimIntent(env: Env, tokenDigest: string, now: Date): Promise<IntentRow | ManagementReply> {
  const claimed = await env.DB.prepare(
    `UPDATE telegram_management_intents
     SET status = 'claimed'
     WHERE token_digest = ? AND status = 'pending' AND expires_at > ?`,
  ).bind(tokenDigest, now.toISOString()).run();
  const writes = changesOf(claimed);
  const row = await readIntent(env, tokenDigest);
  if (!row) {
    return reply("invalid", "没有这个确认码。没有请求价格源，也没有修改收藏。");
  }
  if (writes === 1 && row.status === "claimed") {
    return row;
  }
  if (writes === 0) {
    return terminalReply(row);
  }
  return reply("unknown", "确认没有独占成功。没有自动重试，也没有请求价格源。");
}

async function loadQuote(
  env: Env,
  operation: CountedTelegramOperation,
  sku: string,
  tokenDigest: string,
  now: Date,
): Promise<MappedOmkarProduct | ManagementReply> {
  if (omkarMode(env) !== "live") {
    await finishIntent(env, tokenDigest, "rejected", "fixture", now);
    return reply("rejected", "已拒绝示例价格。没有把它写入收藏。");
  }
  const requestKey = await digest(`easypws-manage:${tokenDigest}`);
  let identity: "claimed" | "replay" | "mismatch" | "ambiguous";
  try {
    identity = await claimTelegramIdentity(env, requestKey, operation, await digest(`${operation}|${sku}`), now);
  } catch {
    return reply("unknown", "查询身份没有确认。没有自动重试，也没有请求价格源。");
  }
  if (identity !== "claimed") {
    await finishIntent(env, tokenDigest, "unknown", identity, now);
    return reply("unknown", "这次价格请求不能重复。没有自动重试。");
  }
  let gate: "reserved" | "replay" | "quota" | "ambiguous";
  try {
    gate = await reserveTelegramAttempt(env, requestKey, operation, now);
  } catch {
    return reply("unknown", "查询额度没有确认。没有自动重试，也没有请求价格源。");
  }
  if (gate === "quota") {
    await finishIntent(env, tokenDigest, "rejected", "quota", now);
    return reply("quota", "今日 Telegram 未缓存请求已用完 5 次。搜索、价格、确认后的加入和刷新共用这次数。这次没有请求价格源。这不是全局供应商额度上限。");
  }
  if (gate !== "reserved") {
    await finishIntent(env, tokenDigest, "unknown", gate, now);
    return reply("unknown", "查询额度没有确认。没有自动重试，也没有请求价格源。");
  }
  try {
    const loaded = await detailsReported(env, sku);
    if (!loaded.live || loaded.product.retailerProductId !== sku) {
      await finishIntent(env, tokenDigest, "rejected", "unusable", now);
      return reply("rejected", "已拒绝不能使用的报价。没有写入收藏。这次失败已计入今日次数。");
    }
    const verdict = quoteVerdict(loaded.product, now);
    if (verdict !== "ok") {
      await finishIntent(env, tokenDigest, "rejected", verdict, now);
      return reply("rejected", verdict === "stale"
        ? "价格源时间已超过 24 小时，没有写入收藏。这次失败已计入今日次数。"
        : "报价无法使用，没有写入收藏。未知的来源时效仍是未知，没有把它当成新价格。这次失败已计入今日次数。");
    }
    return loaded.product;
  } catch (error) {
    if (error instanceof HttpError) {
      await finishIntent(env, tokenDigest, "failed", "provider", now);
      return reply("provider_error", "价格源没有返回可用结果。没有自动重试。这次失败已计入今日次数。");
    }
    return reply("unknown", "价格请求没有完成。没有自动重试。若额度已预留，这次会计入今日次数。");
  }
}

function quoteVerdict(product: MappedOmkarProduct, now: Date): "ok" | "stale" | "unusable" {
  if (product.quoteUse !== "review_only" || typeof product.currentPrice !== "number"
    || !Number.isFinite(product.currentPrice) || product.currentPrice < 0) {
    return "unusable";
  }
  const classified = classifyQuote({
    id: product.retailerProductId,
    name: product.name,
    currency: "AUD",
    price: product.currentPrice,
    wasPrice: product.regularPrice,
    isAvailable: product.inStock,
    isOnSpecial: product.regularPrice !== null && product.currentPrice < product.regularPrice,
    sourceTimestamp: product.sourceTimestamp,
    retrievedAt: now.toISOString(),
    assessedAt: now.toISOString(),
    freshnessConfirmed: false,
  });
  if (classified.schema === "schema_invalid") {
    return "unusable";
  }
  if (classified.sourceAge === "old") {
    return "stale";
  }
  if (classified.freshness === "fresh") {
    return "unusable";
  }
  return "ok";
}

async function confirmAdd(env: Env, row: IntentRow, payload: AddPayload, tokenDigest: string, now: Date): Promise<ManagementReply> {
  const existing = await readSkuSnapshot(env, payload.sku);
  if (existing) {
    await finishIntent(env, tokenDigest, "conflict", "exists", now);
    return reply("conflict", "确认时商品已经在收藏中。没有覆盖它，也没有请求价格源。");
  }
  const product = await loadQuote(env, "add", payload.sku, tokenDigest, now);
  if ("status" in product) {
    return product;
  }
  const inserted = await insertWatchedOnly(env, product, sourceCopy(true), now.toISOString());
  if (inserted !== "committed") {
    const closed = await finishIntent(env, tokenDigest, inserted === "conflict" ? "conflict" : "unknown", inserted, now);
    return closed === "done"
      ? reply(inserted === "conflict" ? "conflict" : "unknown", "加入没有完成。没有覆盖已有商品，也没有自动重试。")
      : reply("unknown", "加入结果不确定。没有自动重试。");
  }
  const closed = await finishIntent(env, tokenDigest, "confirmed", "added", now);
  return closed === "done"
    ? reply("ok", `已加入 SKU ${payload.sku}。初次加入没有制造降价提醒。${sourceCopy(true).priceNote}`)
    : reply("unknown", "加入可能已经写入，但确认结果不确定。没有自动重试。");
}

async function confirmRefresh(
  env: Env,
  payload: ProductPayload,
  tokenDigest: string,
  now: Date,
): Promise<ManagementReply> {
  const row = await env.DB.prepare(
    `SELECT id, revision, current_price, target_price, monitoring_status
     FROM watched_products WHERE id = ? AND retailer_product_id = ? AND store_id = ?`,
  ).bind(payload.productId, payload.sku, COLES_MARRICKVILLE_STORE_ID).first<{
    id: string;
    revision: number;
    current_price: number | null;
    target_price: number | null;
    monitoring_status: string;
  }>();
  if (!row || row.revision !== payload.revision || row.monitoring_status !== "active"
    || row.target_price !== payload.target) {
    await finishIntent(env, tokenDigest, "conflict", "stale", now);
    return reply("conflict", "商品已删除、暂停或版本已变化。没有请求价格源。");
  }
  const product = await loadQuote(env, "refresh", payload.sku, tokenDigest, now);
  if ("status" in product) {
    return product;
  }
  const outcome = await commitWatchedPrice(env, {
    productId: row.id,
    storeId: COLES_MARRICKVILLE_STORE_ID,
    name: product.name,
    brand: product.brand,
    size: product.size,
    productUrl: product.productUrl,
    imageUrl: product.imageUrl,
    previousPrice: row.current_price,
    price: product.currentPrice ?? 0,
    regularPrice: product.regularPrice,
    promotionType: product.promotionType,
    promotionKind: product.promotionKind,
    inStock: product.inStock,
    availabilityKnown: product.availabilityKnown,
    sourceLabel: sourceCopy(true).sourceLabel,
    priceNote: sourceCopy(true).priceNote,
    sourceTimestamp: product.sourceTimestamp,
    targetPrice: row.target_price,
    expectedTarget: row.target_price,
    expectedRevision: row.revision,
    writeTarget: false,
    countAttempt: false,
    live: true,
    at: now.toISOString(),
    observationKey: crypto.randomUUID(),
    day: sydneyDay(now),
  });
  if (outcome !== "committed") {
    await finishIntent(env, tokenDigest, "conflict", outcome, now);
    return reply("conflict", "写入时商品版本已变化。没有覆盖新状态，也没有自动重试。");
  }
  const closed = await finishIntent(env, tokenDigest, "confirmed", "refreshed", now);
  return closed === "done"
    ? reply("ok", `已刷新 SKU ${payload.sku}。真实降价仍按原有规则排队，不会立刻发送测试提醒。${sourceCopy(true).priceNote}`)
    : reply("unknown", "刷新可能已经写入，但确认结果不确定。没有自动重试。");
}

async function confirmStored(env: Env, payload: ProductPayload, tokenDigest: string, now: Date): Promise<ManagementReply> {
  if (payload.operation === "refresh") {
    return confirmRefresh(env, payload, tokenDigest, now);
  }
  if (payload.operation === "remove") {
    const removed = await removeItemAtRevision(env, payload.productId, payload.revision);
    if (removed !== "removed") {
      await finishIntent(env, tokenDigest, removed === "conflict" ? "conflict" : "unknown", removed, now);
      return reply(removed === "conflict" ? "conflict" : "unknown", "删除没有完成。没有自动重试。");
    }
    const closed = await finishIntent(env, tokenDigest, "confirmed", "removed", now);
    return closed === "done"
      ? reply("ok", "已删除这个收藏、它的价格历史和商品提醒事件。价格变化记录仍保留。没有请求价格源。")
      : reply("unknown", "删除可能已经完成，但确认结果不确定。没有自动重试。");
  }
  if (payload.operation === "target") {
    const updated = await setTargetAtRevision(env, payload.productId, payload.revision, payload.target);
    return storedResult(env, tokenDigest, updated, now, "目标价已更新。没有请求价格源，也没有制造提醒。");
  }
  if (payload.operation === "pause" || payload.operation === "resume") {
    const updated = await setStatusAtRevision(
      env,
      payload.productId,
      payload.revision,
      payload.operation === "pause" ? "paused" : "active",
    );
    return storedResult(env, tokenDigest, updated, now, payload.operation === "pause"
      ? "已暂停监控，并抑制这个商品排队中的提醒。没有请求价格源。"
      : "已恢复监控。没有自动刷新，也没有制造提醒。");
  }
  const unreachable: never = payload.operation;
  return unreachable;
}

async function storedResult(
  env: Env,
  tokenDigest: string,
  updated: "updated" | "unchanged" | "conflict" | "ambiguous",
  now: Date,
  success: string,
): Promise<ManagementReply> {
  if (updated === "updated" || updated === "unchanged") {
    const closed = await finishIntent(env, tokenDigest, "confirmed", updated, now);
    return closed === "done"
      ? reply("ok", updated === "unchanged" ? "状态没有变化。没有请求价格源，也没有制造提醒。" : success)
      : reply("unknown", "修改可能已经写入，但确认结果不确定。没有自动重试。");
  }
  await finishIntent(env, tokenDigest, updated === "conflict" ? "conflict" : "unknown", updated, now);
  return reply(updated === "conflict" ? "conflict" : "unknown", "修改没有完成。没有自动重试，也没有请求价格源。");
}

async function confirmAlerts(env: Env, payload: AlertPayload, tokenDigest: string, now: Date): Promise<ManagementReply> {
  const updated = await setTelegramAlertsAtEpoch(env, payload.enabled, payload.epoch, now.toISOString());
  if (updated === "updated" || updated === "unchanged") {
    const closed = await finishIntent(env, tokenDigest, "confirmed", updated, now);
    const text = updated === "unchanged"
      ? "提醒状态没有变化。没有补发旧提醒。"
      : (payload.enabled ? "已开启之后的价格提醒。没有补发旧提醒，也没有制造测试提醒。" : "已关闭提醒，并抑制排队中的提醒。已经发出的不能撤回。");
    return closed === "done" ? reply("ok", text) : reply("unknown", "提醒可能已经变更，但确认结果不确定。没有自动重试。");
  }
  await finishIntent(env, tokenDigest, updated === "conflict" ? "conflict" : "unknown", updated, now);
  return reply(updated === "conflict" ? "conflict" : "unknown", "提醒没有变更。没有自动重试。");
}

export async function confirmManagement(env: Env, input: unknown, now = new Date()): Promise<ManagementReply> {
  const token = oneToken(input);
  if (token === null) {
    return reply("invalid", "确认码无法使用。没有请求价格源，也没有修改收藏。");
  }
  const tokenDigest = await digest(token);
  let claimed: IntentRow | ManagementReply;
  try {
    await sweep(env, now);
    claimed = await claimIntent(env, tokenDigest, now);
  } catch {
    return reply("unknown", "确认没有完成。没有自动重试，也没有请求价格源。");
  }
  if ("status" in claimed && "text" in claimed) {
    return claimed;
  }
  const payload = parsePayload(claimed.payload);
  const digestMatches = payload !== null && await digest(claimed.payload) === claimed.argument_digest;
  if (!payload || !digestMatches || claimed.store_id !== COLES_MARRICKVILLE_STORE_ID) {
    await finishIntent(env, tokenDigest, "unknown", "payload", now);
    return reply("unknown", "确认内容无法核验。没有自动重试，也没有请求价格源。");
  }
  try {
    switch (payload.operation) {
      case "add":
        return await confirmAdd(env, claimed, payload, tokenDigest, now);
      case "remove":
      case "target":
      case "pause":
      case "resume":
      case "refresh":
        if (claimed.expected_product_id !== payload.productId || claimed.expected_revision !== payload.revision) {
          await finishIntent(env, tokenDigest, "unknown", "binding", now);
          return reply("unknown", "确认绑定无法核验。没有自动重试，也没有请求价格源。");
        }
        return await confirmStored(env, payload, tokenDigest, now);
      case "alerts":
        if (claimed.expected_consent_epoch !== payload.epoch) {
          await finishIntent(env, tokenDigest, "unknown", "epoch", now);
          return reply("unknown", "提醒确认无法核验。没有自动重试。");
        }
        return await confirmAlerts(env, payload, tokenDigest, now);
      default: {
        const unreachable: never = payload;
        return unreachable;
      }
    }
  } catch {
    return reply("unknown", "执行结果不确定。没有自动重试，也没有再次请求价格源。");
  }
}

export async function cancelManagement(env: Env, input: unknown, now = new Date()): Promise<ManagementReply> {
  const token = oneToken(input);
  if (token === null) {
    return reply("invalid", "确认码无法使用。没有请求价格源，也没有修改收藏。");
  }
  try {
    await sweep(env, now);
    const result = await env.DB.prepare(
      `UPDATE telegram_management_intents
       SET status = 'cancelled', outcome = 'cancelled', finished_at = ?
       WHERE token_digest = ? AND status = 'pending' AND expires_at > ?`,
    ).bind(now.toISOString(), await digest(token), now.toISOString()).run();
    const writes = changesOf(result);
    if (writes === 1) {
      return reply("cancelled", "已取消。没有修改收藏，也没有请求价格源。");
    }
    if (writes !== 0) {
      return reply("unknown", "取消结果不确定。没有自动重试，也没有请求价格源。");
    }
    const row = await readIntent(env, await digest(token));
    if (!row) {
      return reply("invalid", "没有这个确认码。没有请求价格源，也没有修改收藏。");
    }
    return terminalReply(row);
  } catch {
    return reply("unknown", "取消没有完成。没有自动重试，也没有请求价格源。");
  }
}

function oneToken(input: unknown): string | null {
  if (!isRecord(input) || typeof input["token"] !== "string") {
    return null;
  }
  for (const key of Object.keys(input)) {
    if (key !== "token") {
      return null;
    }
  }
  return validToken(input["token"]) ? input["token"] : null;
}

export async function readManagementStatus(env: Env, input: unknown, now = new Date()): Promise<ManagementReply> {
  if (input !== undefined && (!isRecord(input) || Object.keys(input).length > 0)) {
    return reply("invalid", "状态查询不接受参数。没有请求价格源。");
  }
  try {
    const day = sydneyDay(now);
    const used = await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM telegram_query_reservations WHERE sydney_day = ?",
    ).bind(day).first<{ n: number }>();
    const consent = await env.DB.prepare(
      "SELECT enabled FROM owner_alert_preference WHERE id = 1",
    ).first<{ enabled: number }>();
    const counts = await env.DB.prepare(
      `SELECT monitoring_status, COUNT(*) AS n FROM watched_products
       WHERE store_id = ? GROUP BY monitoring_status`,
    ).bind(COLES_MARRICKVILLE_STORE_ID).all<{ monitoring_status: string; n: number }>();
    const monitor = await monitorUsage(env, now);
    let active = 0;
    let paused = 0;
    for (const row of counts.results) {
      if (row.monitoring_status === "active") {
        active = row.n;
      } else if (row.monitoring_status === "paused") {
        paused = row.n;
      }
    }
    const telegramUsed = used?.n ?? 0;
    const remaining = Math.max(0, TELEGRAM_QUERY_BUDGET - telegramUsed);
    const alerts = consent?.enabled === 1 ? "已开启" : "已关闭";
    return reply("ok", [
      `提醒：${alerts}。`,
      `Telegram 今日已用 ${telegramUsed}/${TELEGRAM_QUERY_BUDGET} 次未缓存请求，剩余 ${remaining} 次。搜索、价格、确认后的加入和刷新共用这次数。这不是全局供应商额度。`,
      `自动检查今日已记录 ${monitor.usedToday}/${monitor.budget} 次。`,
      `收藏：监控中 ${active} 个，暂停 ${paused} 个。门店 ${COLES_MARRICKVILLE_STORE_ID}。`,
      "本次没有请求价格源，也没有修改收藏或提醒。",
    ].join("\n"));
  } catch {
    return reply("unknown", "状态无法读取。没有请求价格源。");
  }
}
