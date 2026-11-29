import { classifyQuote, COLES_MARRICKVILLE_STORE_ID, parseColesManagementSku } from "@easypws/adapters";
import type { MappedOmkarProduct } from "@easypws/adapters/omkar";
import { setTelegramAlertsAtEpoch } from "./alerts.js";
import { detailsReported, HttpError, omkarMode, sourceCopy, type Env } from "./catalogue.js";
import { commitWatchedPrice } from "./commit.js";
import { DB_NOW_SQL, dbNowPlus, managementFenceOpen, setAuthoritativeClock, type ManagementFence } from "./fence.js";
import { monitorUsage, sydneyDay } from "./monitor.js";
import { balancedHtml, compactStamp, confirmationLabel, displayName, esc, money } from "./present.js";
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

const MAX_PENDING = 8;
const MAX_TEXT = 3500;
const PRODUCT_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const INSPECT = "结果不确定。请先查看当前收藏、提醒和今日次数，不要重复确认。没有自动重试。";

type Clock = Date | (() => Date);

function instant(clock: Clock): Date {
  return typeof clock === "function" ? clock() : clock;
}

function unknownReply(): ManagementReply {
  return reply("unknown", INSPECT);
}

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
  format?: "telegram-html-v1";
  html?: string;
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
  const html = extra.html;
  const rest: Partial<ManagementReply> = { ...extra };
  delete rest.html;
  delete rest.format;
  delete rest.text;
  delete rest.status;
  if (typeof html === "string" && balancedHtml(html, MAX_TEXT)) {
    return { status, text: clean, format: "telegram-html-v1", html, ...rest };
  }
  return { status, text: clean, ...rest };
}

function clip(text: string): string {
  const trimmed = text.replace(/[^\S\n]+/g, " ").trim();
  if (trimmed.length === 0) {
    return "结果无法使用。";
  }
  if (trimmed.length <= MAX_TEXT) {
    return trimmed;
  }
  const line = trimmed.slice(0, MAX_TEXT).lastIndexOf("\n");
  const bounded = (line > 0 ? trimmed.slice(0, line) : "结果太长，无法完整显示。").trim();
  return bounded.length > 0 ? bounded : "结果太长，无法完整显示。";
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

function buttonsFor(token: string, label: string): ManagementButton[] {
  const confirm = `c:${token}`;
  const cancel = `x:${token}`;
  if (new TextEncoder().encode(confirm).byteLength > 64 || new TextEncoder().encode(cancel).byteLength > 64) {
    return [];
  }
  return [
    { text: "取消", data: cancel },
    { text: label, data: confirm },
  ];
}

function changesOf(result: { meta?: { changes?: number } } | undefined): number | null {
  const changes = result?.meta?.changes;
  return typeof changes === "number" ? changes : null;
}

function numericSku(value: string): string | null {
  const trimmed = value.trim();
  return /^[1-9]\d{0,11}$/.test(trimmed) ? trimmed : null;
}

function addSku(value: string): string | null {
  const numeric = numericSku(value);
  if (numeric) {
    return numeric;
  }
  return parseColesManagementSku(value);
}

function validMoney(value: number): boolean {
  if (!Number.isFinite(value) || value < 0 || value > 9999.99) {
    return false;
  }
  const cents = Math.round((value + Number.EPSILON) * 100);
  return Math.abs(value * 100 - cents) < 1e-6;
}

function onlyKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const actual = Object.keys(value);
  return actual.length === keys.length && keys.every((key) => Object.hasOwn(value, key));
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


async function sweep(env: Env, now: Date, testClock = false): Promise<void> {
  if (testClock) {
    await setAuthoritativeClock(env, now.toISOString());
  }
  await env.DB.batch([
    env.DB.prepare(
      `UPDATE telegram_management_intents
       SET status = 'expired', outcome = 'expired', finished_at = ${DB_NOW_SQL}
       WHERE status = 'pending' AND expires_at <= ${DB_NOW_SQL}`,
    ),
    env.DB.prepare(
      `UPDATE telegram_management_intents
       SET status = 'unknown', outcome = 'abandoned', finished_at = ${DB_NOW_SQL}
       WHERE status IN ('claimed', 'unknown')
         AND finished_at IS NULL
         AND (
           (execution_deadline IS NOT NULL AND execution_deadline <= ${DB_NOW_SQL})
           OR (execution_deadline IS NULL AND COALESCE(claimed_at, created_at) <= ${dbNowPlus("-15 minutes")})
         )`,
    ),
    env.DB.prepare(
      `DELETE FROM telegram_management_intents
       WHERE status IN ('confirmed', 'cancelled', 'expired', 'conflict', 'failed', 'rejected', 'unknown')
         AND finished_at IS NOT NULL AND finished_at < ${dbNowPlus("-7 days")}`,
    ),
  ]);
}

async function insertIntent(
  env: Env,
  tokenDigest: string,
  payload: Payload,
  expected: { productId: string | null; revision: number | null; epoch: number | null },
): Promise<"inserted" | "full" | "ambiguous"> {
  const encoded = JSON.stringify(payload);
  const result = await env.DB.prepare(
    `INSERT INTO telegram_management_intents (
      token_digest, operation, argument_digest, payload, store_id,
      expected_product_id, expected_revision, expected_consent_epoch,
      status, created_at, expires_at
    )
    SELECT ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ${DB_NOW_SQL}, ${dbNowPlus("+5 minutes")}
    WHERE (
      SELECT COUNT(*) FROM telegram_management_intents
      WHERE status = 'pending' AND expires_at > ${DB_NOW_SQL}
    ) < ?`,
  ).bind(
    tokenDigest,
    payload.operation,
    await digest(encoded),
    encoded,
    COLES_MARRICKVILLE_STORE_ID,
    expected.productId,
    expected.revision,
    expected.epoch,
    MAX_PENDING,
  ).run();
  const writes = changesOf(result);
  if (writes === 1) {
    return "inserted";
  }
  if (writes === 0) {
    return "full";
  }
  return "ambiguous";
}

function previewReply(text: string, token: string, label: string, html?: string): ManagementReply {
  const footer = `\n\n确认码 ${token}\n5 分钟内 /confirm ${token} 或 /cancel ${token}`;
  return reply("preview", `${text}${footer}`, {
    token,
    buttons: buttonsFor(token, label),
    ...(html ? { html: `${html}${footer}` } : {}),
  });
}

async function openIntent(
  env: Env,
  payload: Payload,
  expected: { productId: string | null; revision: number | null; epoch: number | null },
  text: string,
  now: Date,
  testClock = false,
  html?: string,
): Promise<ManagementReply> {
  await sweep(env, now, testClock);
  const token = newToken();
  if (!validToken(token)) {
    return unknownReply();
  }
  const inserted = await insertIntent(env, await digest(token), payload, expected);
  if (inserted !== "inserted") {
    return inserted === "full"
      ? reply("rejected", "待确认的操作已满。没有创建新的确认。")
      : unknownReply();
  }
  return previewReply(text, token, confirmationLabel(payload.operation, {
    ...(payload.operation === "target" ? { target: payload.target } : {}),
    ...(payload.operation === "alerts" ? { enabled: payload.enabled } : {}),
  }), html);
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
  testClock = false,
): Promise<ManagementReply> {
  const parts = argument.split(/\s+/).filter((part) => part.length > 0);
  let skuText: string;
  let target: number | null | undefined;
  if (operation === "target") {
    if (parts.length !== 2) {
      return reply("invalid", "用法是 /target SKU 金额，或 /target SKU off。");
    }
    skuText = parts[0] ?? "";
    const parsed = parseAmount(parts[1] ?? "");
    if (parsed === "invalid") {
      return reply("invalid", "目标价必须是 0 到 9999.99 的 AUD，最多两位小数，或 off。");
    }
    target = parsed;
  } else if (parts.length !== 1) {
    return reply("invalid", "请提供一个数字 SKU。");
  } else {
    skuText = parts[0] ?? "";
  }
  const sku = numericSku(skuText);
  if (!sku) {
    return reply("invalid", "请提供一个数字 SKU。商品链接只用于 /add。");
  }
  const row = await readSkuSnapshot(env, sku);
  if (!row) {
    return reply("conflict", `收藏里没有 SKU ${sku}。`);
  }
  if (operation === "refresh" && row.monitoring_status !== "active") {
    return reply("conflict", "暂停的商品不能刷新。请先恢复监控。");
  }
  const payload = productSnapshot(operation, sku, row);
  if (operation === "target") {
    payload.target = target ?? null;
  }
  const sameTarget = operation === "target" && row.target_price === payload.target;
  const samePause = operation === "pause" && row.monitoring_status === "paused";
  const sameResume = operation === "resume" && row.monitoring_status === "active";
  const lines = previewLines(payload, row.monitoring_status, sameTarget || samePause || sameResume, row.name);
  return openIntent(env, payload, {
    productId: row.id,
    revision: row.revision,
    epoch: null,
  }, lines.plain, now, testClock, lines.html);
}

const UNCLAIMED = "尚未领取的排队提醒会停掉。已经领取的仍可能发出，已发出的不能撤回。";

function shownName(name: string): string {
  const clean = displayName(name).slice(0, 120);
  return clean.length > 0 ? clean : "未命名商品";
}

function headed(title: string, lines: string[]): { plain: string; html: string } {
  return {
    plain: [title, ...lines].join("\n"),
    html: [`<b>${esc(title)}</b>`, ...lines.map((line) => esc(line))].join("\n"),
  };
}

function plainPair(text: string): { plain: string; html: string } {
  return { plain: text, html: esc(text) };
}

function previewLines(
  payload: ProductPayload,
  status: string,
  same: boolean,
  name: string,
): { plain: string; html: string } {
  const sku = `SKU ${payload.sku}`;
  const label = shownName(name);
  switch (payload.operation) {
    case "remove":
      return headed("删除收藏", [
        label,
        sku,
        "会删除价格历史和这个商品的提醒事件。价格变化记录仍保留。",
        UNCLAIMED,
      ]);
    case "target":
      return same
        ? plainPair(`目标价已经是 ${payload.target === null ? "未设置" : money(payload.target)}。`)
        : headed(payload.target === null ? "清除目标价" : "设置目标价", [
          label,
          sku,
          payload.target === null ? "清除目标价。" : `目标价 ${money(payload.target)}。`,
        ]);
    case "pause":
      return same
        ? plainPair("这个商品已经暂停。")
        : headed("暂停监控", [label, sku, UNCLAIMED]);
    case "resume":
      return same
        ? plainPair("这个商品已经在监控。")
        : headed("恢复监控", [label, sku, "恢复后不会自动刷新。"]);
    case "refresh":
      return headed("刷新价格", [
        label,
        sku,
        `当前是${status === "active" ? "监控中" : status}。确认后查询一次，并计入今日次数，失败不退回。真实降价会排队稍后发送，不会立刻发测试提醒。`,
        "已发出的提醒不能撤回。",
      ]);
    default: {
      const unreachable: never = payload.operation;
      return unreachable;
    }
  }
}

async function prepareAdd(env: Env, argument: string, now: Date, testClock = false): Promise<ManagementReply> {
  const sku = addSku(argument);
  if (!sku) {
    return reply("invalid", "请提供一个数字 SKU 或 Coles 商品链接。");
  }
  const existing = await readSkuSnapshot(env, sku);
  if (existing) {
    return reply("conflict", `SKU ${sku} 已在收藏中。没有更新它。`);
  }
  const preview = headed("加入收藏", [
    `SKU ${sku}`,
    "确认后查询一次，并计入今日次数，失败不退回。如果这时已经在收藏中，不会覆盖。初次加入不会发提醒。",
  ]);
  return openIntent(env, { operation: "add", sku }, {
    productId: null,
    revision: null,
    epoch: null,
  }, preview.plain, now, testClock, preview.html);
}

async function prepareAlerts(env: Env, argument: string, now: Date, testClock = false): Promise<ManagementReply> {
  if (argument !== "on" && argument !== "off") {
    return reply("invalid", "用法是 /alerts、/alerts on 或 /alerts off。没有修改提醒。");
  }
  const row = await env.DB.prepare(
    "SELECT enabled, epoch FROM owner_alert_preference WHERE id = 1",
  ).first<{ enabled: number; epoch: number }>();
  if (!row || typeof row.epoch !== "number") {
    return unknownReply();
  }
  const enabled = argument === "on";
  const same = (row.enabled === 1) === enabled;
  const preview = enabled
    ? (same
      ? plainPair("提醒已经开启。不会补发旧提醒。")
      : headed("开启提醒", ["只发送之后的降价，不补发，也不发测试提醒。"]))
    : (same
      ? plainPair("提醒已经关闭。")
      : headed("关闭提醒", [UNCLAIMED]));
  return openIntent(env, { operation: "alerts", enabled, epoch: row.epoch }, {
    productId: null,
    revision: null,
    epoch: row.epoch,
  }, preview.plain, now, testClock, preview.html);
}

export async function prepareManagement(env: Env, input: unknown, now?: Date): Promise<ManagementReply> {
  if (!isRecord(input)) {
    return reply("invalid", "管理参数无法使用。");
  }
  for (const key of Object.keys(input)) {
    if (key !== "operation" && key !== "argument") {
      return reply("invalid", "管理参数无法使用。");
    }
  }
  const operation = input["operation"];
  if (typeof input["argument"] !== "string") {
    return reply("invalid", "管理参数无法使用。");
  }
  const argument = input["argument"].trim();
  if (argument.length > 300) {
    return reply("invalid", "参数过长。");
  }
  const at = now ?? new Date();
  const testClock = now !== undefined;
  try {
    await sweep(env, at, testClock);
    switch (operation) {
      case "add":
        return await prepareAdd(env, argument, at, testClock);
      case "remove":
      case "target":
      case "pause":
      case "resume":
      case "refresh":
        return await prepareProduct(env, operation, argument, at, testClock);
      case "alerts":
        return await prepareAlerts(env, argument, at, testClock);
      default:
        return reply("invalid", "不支持这个管理操作。");
    }
  } catch {
    return unknownReply();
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
  if (operation === "add") {
    if (!onlyKeys(value, ["operation", "sku"]) || typeof value["sku"] !== "string" || numericSku(value["sku"]) !== value["sku"]) {
      return null;
    }
    return { operation: "add", sku: value["sku"] };
  }
  if (operation === "alerts") {
    const epoch = value["epoch"];
    if (!onlyKeys(value, ["operation", "enabled", "epoch"]) || typeof value["enabled"] !== "boolean"
      || typeof epoch !== "number" || !Number.isInteger(epoch) || epoch < 0) {
      return null;
    }
    return { operation: "alerts", enabled: value["enabled"], epoch };
  }
  if (operation === "remove" || operation === "target" || operation === "pause"
    || operation === "resume" || operation === "refresh") {
    if (!onlyKeys(value, ["operation", "sku", "productId", "revision", "target"])) {
      return null;
    }
    const sku = value["sku"];
    const productId = value["productId"];
    const revision = value["revision"];
    const target = value["target"];
    if (typeof sku !== "string" || numericSku(sku) !== sku || typeof productId !== "string"
      || !PRODUCT_UUID.test(productId) || typeof revision !== "number" || !Number.isInteger(revision) || revision < 0
      || (target !== null && (typeof target !== "number" || !validMoney(target)))) {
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
      return reply("ok", "这个确认已经执行过。");
    case "cancelled":
      return reply("cancelled", "这个确认已经取消。没有修改收藏。");
    case "expired":
      return reply("expired", "确认已过期。");
    case "conflict":
      return reply("conflict", "商品状态已经变化，这次没有覆盖它。");
    case "failed":
      return reply("provider_error", "这次操作已经结束。没有自动重试。");
    case "rejected":
      return reply("rejected", "这次操作已经结束。没有自动重试。");
    case "unknown":
    case "claimed":
      return unknownReply();
    case "pending":
      return reply("expired", "确认已过期。");
    default:
      return unknownReply();
  }
}

async function claimIntent(
  env: Env,
  tokenDigest: string,
  now: Date,
  testClock = false,
): Promise<IntentRow | ManagementReply> {
  if (testClock) {
    await setAuthoritativeClock(env, now.toISOString());
  }
  const claimed = await env.DB.prepare(
    `UPDATE telegram_management_intents
     SET status = 'claimed',
         claimed_at = ${DB_NOW_SQL},
         execution_deadline = ${dbNowPlus("+15 minutes")}
     WHERE token_digest = ? AND status = 'pending' AND expires_at > ${DB_NOW_SQL}`,
  ).bind(tokenDigest).run();
  const writes = changesOf(claimed);
  const row = await readIntent(env, tokenDigest);
  if (!row) {
    return reply("invalid", "没有这个确认码。");
  }
  if (writes === 1 && row.status === "claimed") {
    return row;
  }
  if (writes === 0) {
    return terminalReply(row);
  }
  return unknownReply();
}

interface LoadedQuote {
  product: MappedOmkarProduct;
  quotaAt: Date;
  retrievedAt: Date;
}

function isManagementReply(value: LoadedQuote | ManagementReply): value is ManagementReply {
  return "status" in value && "text" in value && !("product" in value);
}

function evidenceLine(product: MappedOmkarProduct, retrievedAt: Date, assessedAt: Date): string {
  const source = product.sourceTimestamp ? compactStamp(product.sourceTimestamp) : "没有来源时间";
  const price = finitePrice(product);
  const classified = price === null ? null : classifyQuote({
    id: product.retailerProductId,
    name: product.name,
    currency: "AUD",
    price,
    wasPrice: product.regularPrice,
    isAvailable: product.inStock,
    isOnSpecial: product.regularPrice !== null && price < product.regularPrice,
    sourceTimestamp: product.sourceTimestamp,
    retrievedAt: retrievedAt.toISOString(),
    assessedAt: assessedAt.toISOString(),
    freshnessConfirmed: false,
  });
  const age = classified === null || classified.sourceAge === "unknown"
    ? "来源时间未知"
    : classified.sourceAge === "current"
      ? "来源时间在 24 小时内"
      : "来源时间已超过 24 小时";
  return `${compactStamp(retrievedAt.toISOString())} 取回 · 来源时间 ${source} · ${age} · 来源新鲜度是未知`;
}

function fenceAt(tokenDigest: string, operation: string): ManagementFence {
  return { tokenDigest, operation };
}

function finitePrice(product: MappedOmkarProduct): number | null {
  if (typeof product.currentPrice !== "number" || !Number.isFinite(product.currentPrice) || product.currentPrice < 0) {
    return null;
  }
  return product.currentPrice;
}

async function loadQuote(
  env: Env,
  operation: CountedTelegramOperation,
  sku: string,
  tokenDigest: string,
  clock: () => Date,
): Promise<LoadedQuote | ManagementReply> {
  const quotaAt = clock();
  const admission = fenceAt(tokenDigest, operation);
  if (!(await managementFenceOpen(env, admission))) {
    return unknownReply();
  }
  if (omkarMode(env) !== "live") {
    await finishIntent(env, tokenDigest, "rejected", "fixture", quotaAt);
    return reply("rejected", "已拒绝示例价格。没有把它写入收藏。");
  }
  const requestKey = await digest(`easypws-manage:${tokenDigest}`);
  let identity: "claimed" | "replay" | "mismatch" | "ambiguous" | "fenced";
  try {
    identity = await claimTelegramIdentity(
      env,
      requestKey,
      operation,
      await digest(`${operation}|${sku}`),
      quotaAt,
      admission,
    );
  } catch {
    return unknownReply();
  }
  if (identity !== "claimed") {
    await finishIntent(env, tokenDigest, "unknown", identity, quotaAt);
    return unknownReply();
  }
  let gate: "reserved" | "replay" | "quota" | "ambiguous" | "fenced";
  try {
    gate = await reserveTelegramAttempt(env, requestKey, operation, quotaAt, admission);
  } catch {
    return unknownReply();
  }
  if (gate === "quota") {
    await finishIntent(env, tokenDigest, "rejected", "quota", quotaAt);
    return reply("quota", "今日 Telegram 未缓存请求已用完 5 次。搜索、价格、确认后的加入和刷新共用这次数。这不是全局供应商额度上限。");
  }
  if (gate !== "reserved") {
    await finishIntent(env, tokenDigest, "unknown", gate, quotaAt);
    return unknownReply();
  }
  // The reservation insert is the admission point. This later read can still stop
  // the provider call. It is not one transaction with that external HTTP request.
  if (!(await managementFenceOpen(env, admission))) {
    return unknownReply();
  }
  try {
    const loaded = await detailsReported(env, sku);
    const retrievedAt = clock();
    if (!loaded.live || loaded.product.retailerProductId !== sku) {
      await finishIntent(env, tokenDigest, "rejected", "unusable", retrievedAt);
      return reply("rejected", "已拒绝不能使用的报价。没有写入收藏。这次失败已计入今日次数。");
    }
    const verdict = quoteVerdict(loaded.product, retrievedAt, retrievedAt);
    if (verdict !== "ok") {
      await finishIntent(env, tokenDigest, "rejected", verdict, retrievedAt);
      return reply("rejected", verdict === "stale"
        ? "价格源时间已超过 24 小时，没有写入收藏。这次失败已计入今日次数。"
        : "报价无法使用，没有写入收藏。未知的来源时效仍是未知，没有把它当成新价格。这次失败已计入今日次数。");
    }
    if (finitePrice(loaded.product) === null) {
      await finishIntent(env, tokenDigest, "rejected", "price", retrievedAt);
      return reply("rejected", "报价没有可用价格，没有写入收藏，也没有用 0 代替。这次失败已计入今日次数。");
    }
    return { product: loaded.product, quotaAt, retrievedAt };
  } catch (error) {
    const failedAt = clock();
    if (error instanceof HttpError) {
      await finishIntent(env, tokenDigest, "failed", "provider", failedAt);
      return reply("provider_error", "价格源没有返回可用结果。没有自动重试。这次失败已计入今日次数。");
    }
    return unknownReply();
  }
}

function quoteVerdict(product: MappedOmkarProduct, retrievedAt: Date, assessedAt: Date): "ok" | "stale" | "unusable" {
  const price = finitePrice(product);
  if (product.quoteUse !== "review_only" || price === null) {
    return "unusable";
  }
  const classified = classifyQuote({
    id: product.retailerProductId,
    name: product.name,
    currency: "AUD",
    price,
    wasPrice: product.regularPrice,
    isAvailable: product.inStock,
    isOnSpecial: product.regularPrice !== null && price < product.regularPrice,
    sourceTimestamp: product.sourceTimestamp,
    retrievedAt: retrievedAt.toISOString(),
    assessedAt: assessedAt.toISOString(),
    freshnessConfirmed: false,
  });
  if (classified.schema === "schema_invalid") {
    return "unusable";
  }
  if (classified.sourceAge === "old") {
    return "stale";
  }
  return "ok";
}

async function confirmAdd(
  env: Env,
  payload: AddPayload,
  tokenDigest: string,
  claimAt: Date,
  clock: () => Date,
): Promise<ManagementReply> {
  const existing = await readSkuSnapshot(env, payload.sku);
  if (existing) {
    await finishIntent(env, tokenDigest, "conflict", "exists", claimAt);
    return reply("conflict", "确认时商品已经在收藏中。没有覆盖它。");
  }
  const loaded = await loadQuote(env, "add", payload.sku, tokenDigest, clock);
  if (isManagementReply(loaded)) {
    return loaded;
  }
  const assessedAt = clock();
  const verdict = quoteVerdict(loaded.product, loaded.retrievedAt, assessedAt);
  if (verdict !== "ok") {
    await finishIntent(env, tokenDigest, "rejected", verdict, assessedAt);
    return reply("rejected", verdict === "stale"
      ? "价格源时间已超过 24 小时，没有写入收藏。这次失败已计入今日次数。"
      : "报价无法使用，没有写入收藏。未知的来源时效仍是未知，没有把它当成新价格。这次失败已计入今日次数。");
  }
  const price = finitePrice(loaded.product);
  if (price === null) {
    await finishIntent(env, tokenDigest, "rejected", "price", loaded.retrievedAt);
    return reply("rejected", "报价没有可用价格，没有写入收藏，也没有用 0 代替。这次失败已计入今日次数。");
  }
  const inserted = await insertWatchedOnly(
    env,
    loaded.product,
    sourceCopy(true),
    loaded.retrievedAt.toISOString(),
    fenceAt(tokenDigest, "add"),
  );
  if (inserted === "fenced") {
    await finishIntent(env, tokenDigest, "unknown", "fenced", assessedAt);
    return unknownReply();
  }
  if (inserted !== "committed") {
    const closed = await finishIntent(env, tokenDigest, inserted === "conflict" ? "conflict" : "unknown", inserted, loaded.retrievedAt);
    return closed === "done"
      ? (inserted === "conflict"
        ? reply("conflict", "加入没有完成。没有覆盖已有商品，也没有自动重试。")
        : unknownReply())
      : unknownReply();
  }
  const closed = await finishIntent(env, tokenDigest, "confirmed", "added", loaded.retrievedAt);
  return closed === "done"
    ? reply("ok", `已加入 SKU ${payload.sku}。初次加入没有发提醒。不是 Coles 官方核验价。${evidenceLine(loaded.product, loaded.retrievedAt, assessedAt)}`)
    : unknownReply();
}

async function confirmRefresh(
  env: Env,
  payload: ProductPayload,
  tokenDigest: string,
  claimAt: Date,
  clock: () => Date,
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
    await finishIntent(env, tokenDigest, "conflict", "stale", claimAt);
    return reply("conflict", "商品已删除、暂停或版本已变化。");
  }
  const loaded = await loadQuote(env, "refresh", payload.sku, tokenDigest, clock);
  if (isManagementReply(loaded)) {
    return loaded;
  }
  const assessedAt = clock();
  const verdict = quoteVerdict(loaded.product, loaded.retrievedAt, assessedAt);
  if (verdict !== "ok") {
    await finishIntent(env, tokenDigest, "rejected", verdict, assessedAt);
    return reply("rejected", verdict === "stale"
      ? "价格源时间已超过 24 小时，没有写入收藏。这次失败已计入今日次数。"
      : "报价无法使用，没有写入收藏。未知的来源时效仍是未知，没有把它当成新价格。这次失败已计入今日次数。");
  }
  const price = finitePrice(loaded.product);
  if (price === null) {
    await finishIntent(env, tokenDigest, "rejected", "price", loaded.retrievedAt);
    return reply("rejected", "报价没有可用价格，没有写入收藏，也没有用 0 代替。这次失败已计入今日次数。");
  }
  const outcome = await commitWatchedPrice(env, {
    productId: row.id,
    storeId: COLES_MARRICKVILLE_STORE_ID,
    name: loaded.product.name,
    brand: loaded.product.brand,
    size: loaded.product.size,
    productUrl: loaded.product.productUrl,
    imageUrl: loaded.product.imageUrl,
    previousPrice: row.current_price,
    price,
    regularPrice: loaded.product.regularPrice,
    promotionType: loaded.product.promotionType,
    promotionKind: loaded.product.promotionKind,
    inStock: loaded.product.inStock,
    availabilityKnown: loaded.product.availabilityKnown,
    sourceLabel: sourceCopy(true).sourceLabel,
    priceNote: sourceCopy(true).priceNote,
    sourceTimestamp: loaded.product.sourceTimestamp,
    targetPrice: row.target_price,
    expectedTarget: row.target_price,
    expectedRevision: row.revision,
    writeTarget: false,
    countAttempt: false,
    live: true,
    at: loaded.retrievedAt.toISOString(),
    observationKey: crypto.randomUUID(),
    day: sydneyDay(loaded.quotaAt),
  }, fenceAt(tokenDigest, "refresh"));
  if (outcome === "fenced") {
    await finishIntent(env, tokenDigest, "unknown", "fenced", assessedAt);
    return unknownReply();
  }
  if (outcome !== "committed") {
    await finishIntent(env, tokenDigest, "conflict", outcome, loaded.retrievedAt);
    return reply("conflict", "写入时商品版本已变化。没有覆盖新状态，也没有自动重试。");
  }
  const closed = await finishIntent(env, tokenDigest, "confirmed", "refreshed", loaded.retrievedAt);
  return closed === "done"
    ? reply("ok", `已刷新 SKU ${payload.sku}。真实降价会排队稍后发送，不会立刻发测试提醒。不是 Coles 官方核验价。${evidenceLine(loaded.product, loaded.retrievedAt, assessedAt)}`)
    : unknownReply();
}

async function confirmStored(
  env: Env,
  payload: ProductPayload,
  tokenDigest: string,
  claimAt: Date,
  clock: () => Date,
): Promise<ManagementReply> {
  if (payload.operation === "refresh") {
    return confirmRefresh(env, payload, tokenDigest, claimAt, clock);
  }
  const decisionAt = clock();
  const fence = fenceAt(tokenDigest, payload.operation);
  if (payload.operation === "remove") {
    const removed = await removeItemAtRevision(env, payload.productId, payload.revision, fence);
    if (removed === "fenced") {
      await finishIntent(env, tokenDigest, "unknown", "fenced", decisionAt);
      return unknownReply();
    }
    if (removed !== "removed") {
      await finishIntent(env, tokenDigest, removed === "conflict" ? "conflict" : "unknown", removed, claimAt);
      return removed === "conflict"
        ? reply("conflict", "删除没有完成。没有自动重试。")
        : unknownReply();
    }
    const closed = await finishIntent(env, tokenDigest, "confirmed", "removed", claimAt);
    return closed === "done"
      ? reply("ok", "已删除。价格历史和这个商品的提醒事件已删除。价格变化记录仍保留。尚未领取的排队提醒已停掉。已经领取的仍可能发出，已发出的不能撤回。")
      : unknownReply();
  }
  if (payload.operation === "target") {
    const updated = await setTargetAtRevision(env, payload.productId, payload.revision, payload.target, fence);
    return storedResult(env, tokenDigest, updated, claimAt, "目标价已更新。");
  }
  if (payload.operation === "pause" || payload.operation === "resume") {
    const updated = await setStatusAtRevision(
      env,
      payload.productId,
      payload.revision,
      payload.operation === "pause" ? "paused" : "active",
      fence,
    );
    return storedResult(env, tokenDigest, updated, claimAt, payload.operation === "pause"
      ? "已暂停。尚未领取的排队提醒已停掉。已经领取的仍可能发出，已发出的不能撤回。"
      : "已恢复监控。没有自动刷新。");
  }
  const unreachable: never = payload.operation;
  return unreachable;
}

async function storedResult(
  env: Env,
  tokenDigest: string,
  updated: "updated" | "unchanged" | "conflict" | "ambiguous" | "fenced",
  now: Date,
  success: string,
): Promise<ManagementReply> {
  if (updated === "fenced") {
    await finishIntent(env, tokenDigest, "unknown", "fenced", now);
    return unknownReply();
  }
  if (updated === "updated" || updated === "unchanged") {
    const closed = await finishIntent(env, tokenDigest, "confirmed", updated, now);
    return closed === "done"
      ? reply("ok", updated === "unchanged" ? "状态没有变化。" : success)
      : unknownReply();
  }
  await finishIntent(env, tokenDigest, updated === "conflict" ? "conflict" : "unknown", updated, now);
  return updated === "conflict"
    ? reply("conflict", "修改没有完成。没有自动重试。")
    : unknownReply();
}

async function confirmAlerts(env: Env, payload: AlertPayload, tokenDigest: string, now: Date): Promise<ManagementReply> {
  const updated = await setTelegramAlertsAtEpoch(
    env,
    payload.enabled,
    payload.epoch,
    now.toISOString(),
    fenceAt(tokenDigest, "alerts"),
  );
  if (updated === "fenced") {
    await finishIntent(env, tokenDigest, "unknown", "fenced", now);
    return unknownReply();
  }
  if (updated === "updated" || updated === "unchanged") {
    const closed = await finishIntent(env, tokenDigest, "confirmed", updated, now);
    const text = updated === "unchanged"
      ? "提醒状态没有变化。没有补发旧提醒。"
      : (payload.enabled ? "已开启。只发送之后的降价。" : "已关闭。尚未领取的排队提醒已停掉。已经领取的仍可能发出，已发出的不能撤回。");
    return closed === "done" ? reply("ok", text) : unknownReply();
  }
  await finishIntent(env, tokenDigest, updated === "conflict" ? "conflict" : "unknown", updated, now);
  return updated === "conflict"
    ? reply("conflict", "提醒没有变更。没有自动重试。")
    : unknownReply();
}

export async function confirmManagement(env: Env, input: unknown, now?: Clock): Promise<ManagementReply> {
  const clockSource = now ?? (() => new Date());
  const testClock = now !== undefined;
  const token = oneToken(input);
  if (token === null) {
    return reply("invalid", "确认码无法使用。");
  }
  const tokenDigest = await digest(token);
  let claimed: IntentRow | ManagementReply;
  let claimAt: Date;
  try {
    await sweep(env, instant(clockSource), testClock);
    claimAt = instant(clockSource);
    claimed = await claimIntent(env, tokenDigest, claimAt, testClock);
  } catch {
    return unknownReply();
  }
  if ("status" in claimed && "text" in claimed) {
    return claimed;
  }
  const payload = parsePayload(claimed.payload);
  const digestMatches = payload !== null && await digest(claimed.payload) === claimed.argument_digest;
  const clock = () => instant(clockSource);
  if (!payload || !digestMatches || claimed.store_id !== COLES_MARRICKVILLE_STORE_ID) {
    await finishIntent(env, tokenDigest, "unknown", "payload", claimAt);
    return unknownReply();
  }
  if (claimed.operation !== payload.operation) {
    await finishIntent(env, tokenDigest, "unknown", "operation", claimAt);
    return unknownReply();
  }
  try {
    switch (payload.operation) {
      case "add":
        if (claimed.expected_product_id !== null || claimed.expected_revision !== null || claimed.expected_consent_epoch !== null) {
          await finishIntent(env, tokenDigest, "unknown", "absence", claimAt);
          return unknownReply();
        }
        return await confirmAdd(env, payload, tokenDigest, claimAt, clock);
      case "remove":
      case "target":
      case "pause":
      case "resume":
      case "refresh":
        if (claimed.expected_product_id !== payload.productId || claimed.expected_revision !== payload.revision
          || claimed.expected_consent_epoch !== null) {
          await finishIntent(env, tokenDigest, "unknown", "binding", claimAt);
          return unknownReply();
        }
        return await confirmStored(env, payload, tokenDigest, claimAt, clock);
      case "alerts":
        if (claimed.expected_consent_epoch !== payload.epoch || claimed.expected_product_id !== null
          || claimed.expected_revision !== null) {
          await finishIntent(env, tokenDigest, "unknown", "epoch", claimAt);
          return unknownReply();
        }
        return await confirmAlerts(env, payload, tokenDigest, clock());
      default: {
        const unreachable: never = payload;
        return unreachable;
      }
    }
  } catch {
    return unknownReply();
  }
}

export async function cancelManagement(env: Env, input: unknown, now?: Clock): Promise<ManagementReply> {
  const clockSource = now ?? (() => new Date());
  const testClock = now !== undefined;
  const token = oneToken(input);
  if (token === null) {
    return reply("invalid", "确认码无法使用。");
  }
  try {
    await sweep(env, instant(clockSource), testClock);
    const cancelAt = instant(clockSource);
    if (testClock) {
      await setAuthoritativeClock(env, cancelAt.toISOString());
    }
    const result = await env.DB.prepare(
      `UPDATE telegram_management_intents
       SET status = 'cancelled', outcome = 'cancelled', finished_at = ${DB_NOW_SQL}
       WHERE token_digest = ? AND status = 'pending' AND expires_at > ${DB_NOW_SQL}`,
    ).bind(await digest(token)).run();
    const writes = changesOf(result);
    if (writes === 1) {
      return reply("cancelled", "已取消。");
    }
    if (writes !== 0) {
      return unknownReply();
    }
    const row = await readIntent(env, await digest(token));
    if (!row) {
      return reply("invalid", "没有这个确认码。");
    }
    return terminalReply(row);
  } catch {
    return unknownReply();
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
    return reply("invalid", "状态查询不接受参数。");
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
    const view = headed("状态", [
      `提醒 ${alerts}`,
      `今日查询 ${telegramUsed}/${TELEGRAM_QUERY_BUDGET}，剩余 ${remaining}`,
      `自动检查 ${monitor.usedToday}/${monitor.budget}`,
      `收藏 监控 ${active} · 暂停 ${paused}`,
    ]);
    return reply("ok", view.plain, { html: view.html });
  } catch {
    return reply("unknown", "状态无法读取。");
  }
}
