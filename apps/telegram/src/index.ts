import { TELEGRAM_HTML_V1, telegramHtmlSafe, telegramPlainSafe } from "./html.js";

/**
 * Owner-only Telegram webhook. Price queries go through the private PRICE_QUERY binding.
 * This Worker has no price D1 binding and no Omkar key.
 */
export interface PriceQueryBinding {
  query(input: unknown): Promise<unknown>;
  prepare?(input: unknown): Promise<unknown>;
  confirm?(input: unknown): Promise<unknown>;
  cancel?(input: unknown): Promise<unknown>;
  status?(input: unknown): Promise<unknown>;
}

export interface InlineButton {
  text: string;
  data: string;
}

export interface TelegramEnv {
  DB: D1Database;
  TELEGRAM_BOT_TOKEN: string;
  TELEGRAM_WEBHOOK_SECRET: string;
  TELEGRAM_OWNER_USER_ID: string;
  TELEGRAM_OWNER_CHAT_ID: string;
  /** Private price RPC. Absent binding fails closed; it is never a public fetch route. */
  PRICE_QUERY?: PriceQueryBinding;
}

export interface SendMessageInput {
  chatId: string;
  text: string;
  botToken: string;
  /** True only for validated telegram-html-v1. Legacy text is sent without parse_mode. */
  markup: boolean;
  buttons?: InlineButton[];
}

export type CallbackAcknowledger = (callbackId: string, botToken: string) => Promise<void>;
export type MessageSender = (message: SendMessageInput) => Promise<void>;

type JsonObject = Record<string, unknown>;
const MAX_UPDATE_BYTES = 8192;

function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function json(status: number): Response {
  return Response.json({ ok: status === 200 }, {
    status,
    headers: { "cache-control": "no-store" },
  });
}

function isSafeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value);
}

function validTelegramId(value: string | undefined): value is string {
  return typeof value === "string" && /^[1-9][0-9]{0,15}$/.test(value)
    && Number.isSafeInteger(Number(value));
}

export function configured(env: TelegramEnv): boolean {
  return !!env.DB
    && typeof env.TELEGRAM_BOT_TOKEN === "string"
    && /^[0-9]{4,}:[A-Za-z0-9_-]{20,}$/.test(env.TELEGRAM_BOT_TOKEN)
    && typeof env.TELEGRAM_WEBHOOK_SECRET === "string"
    && /^[A-Za-z0-9_-]{32,256}$/.test(env.TELEGRAM_WEBHOOK_SECRET)
    && validTelegramId(env.TELEGRAM_OWNER_USER_ID)
    && validTelegramId(env.TELEGRAM_OWNER_CHAT_ID);
}

/** Constant-work byte comparison for the 32-256-character webhook secret. */
function sameSecret(actual: string, expected: string): boolean {
  const a = new TextEncoder().encode(actual);
  const b = new TextEncoder().encode(expected);
  let diff = a.length ^ b.length;
  for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
    diff |= (a[i] ?? 0) ^ (b[i] ?? 0);
  }
  return diff === 0;
}

async function readBoundedBody(request: Request): Promise<string | null> {
  const stated = request.headers.get("content-length");
  if (stated && (!/^\d+$/.test(stated) || Number(stated) > MAX_UPDATE_BYTES)) {
    return null;
  }
  if (!request.body) {
    return "";
  }
  const reader = request.body.getReader();
  let total = 0;
  const parts: Uint8Array[] = [];
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      total += value.byteLength;
      if (total > MAX_UPDATE_BYTES) {
        await reader.cancel();
        return null;
      }
      parts.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    bytes.set(part, offset);
    offset += part.byteLength;
  }
  return new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes);
}

const MANAGEMENT_STATUSES = new Set([
  "preview",
  "ok",
  "cancelled",
  "conflict",
  "expired",
  "invalid",
  "quota",
  "rejected",
  "provider_error",
  "unknown",
  "unavailable",
]);

const QUERY_STATUSES = new Set([
  "ok",
  "unavailable",
  "invalid",
  "stale",
  "provider_error",
  "quota",
  "not_found",
  "rejected",
]);

function authorizedMessage(update: JsonObject, env: TelegramEnv): { id: number; chatId: string; text: string } | null {
  const id = update["update_id"];
  const message = update["message"];
  if (!isSafeInteger(id) || id < 0 || !isObject(message)) {
    return null;
  }
  const from = message["from"];
  const chat = message["chat"];
  if (!isObject(from) || !isObject(chat) || chat["type"] !== "private") {
    return null;
  }
  if (!isSafeInteger(from["id"]) || !isSafeInteger(chat["id"])
    || String(from["id"]) !== env.TELEGRAM_OWNER_USER_ID
    || String(chat["id"]) !== env.TELEGRAM_OWNER_CHAT_ID) {
    return null;
  }
  const raw = message["text"];
  if (typeof raw !== "string" || raw.length === 0 || raw.length > 512) {
    return null;
  }
  return { id, chatId: env.TELEGRAM_OWNER_CHAT_ID, text: raw.trim() };
}

interface OwnerCommand {
  name: string;
  argument: string;
}

function parseOwnerCommand(text: string): OwnerCommand | null {
  const match = /^\/([a-z]+)(?:@[A-Za-z0-9_]+)?(?:\s+([\s\S]+))?$/i.exec(text.trim());
  if (!match?.[1]) {
    return null;
  }
  return { name: match[1].toLowerCase(), argument: (match[2] ?? "").trim() };
}

function localCommandReply(command: OwnerCommand): string | null {
  if (command.name === "start") {
    return [
      "<b>EasyPWS</b>",
      "已连接。/search 搜索，/watchlist 看收藏，/deals 看优惠。",
      "改收藏或提醒前会先请你确认。",
      "价格不是 Coles 官方核验价。",
      "/help 查看命令。",
    ].join("\n");
  }
  if (command.name === "help") {
    return [
      "<b>命令</b>",
      "/search 关键词 — 搜索商品",
      "/price SKU — 看一件的价格",
      "/watchlist — 收藏",
      "/history SKU — 已保存的记录",
      "/deals — 收藏里的折扣",
      "",
      "<b>管理</b>",
      "/add 链接或 SKU — 加入收藏",
      "/remove SKU — 删除，含价格历史",
      "/target SKU 金额，或 /target SKU off",
      "/pause、/resume、/refresh SKU",
      "/alerts on、/alerts off",
      "/confirm 确认码、/cancel 确认码",
      "/status — 提醒和今日次数",
      "",
      "金额为澳元。不是 Coles 官方核验价。",
      "加入和刷新计入今日次数。",
    ].join("\n");
  }
  return null;
}

async function requestKey(updateId: number, operation: string): Promise<string> {
  const bytes = new TextEncoder().encode(`easypws-query:${operation}:${updateId}`);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map((part) => part.toString(16).padStart(2, "0")).join("");
}

function acceptQueryText(value: unknown): OutboundMessage | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  const presented = presentedText(value as Record<string, unknown>, QUERY_STATUSES);
  return presented ? { ...presented } : null;
}

async function queryReply(env: TelegramEnv, updateId: number, command: OwnerCommand): Promise<OutboundMessage> {
  if ((command.name === "watchlist" || command.name === "deals") && command.argument.length > 0) {
    return outbound("这个命令不需要参数。");
  }
  if (command.name === "search" && (command.argument.length < 2 || command.argument.length > 80)) {
    return outbound("搜索词需要 2 到 80 个字。");
  }
  if ((command.name === "price" || command.name === "history") && !/^[1-9]\d{0,11}$/.test(command.argument)) {
    return outbound("请发数字 SKU。");
  }
  if (command.argument.length > 80) {
    return outbound("参数过长。");
  }
  if (!env.PRICE_QUERY) {
    return outbound("查询服务未连接。");
  }
  const payload: Record<string, unknown> = { operation: command.name };
  if (command.argument.length > 0) {
    payload["argument"] = command.argument;
  }
  if (command.name === "search" || command.name === "price") {
    payload["requestKey"] = await requestKey(updateId, command.name);
  }
  let output: unknown;
  try {
    output = await env.PRICE_QUERY.query(payload);
  } catch {
    return outbound("查询没有完成，没有重试。");
  }
  return acceptQueryText(output) ?? outbound("查询结果无法使用。");
}

interface OutboundMessage {
  text: string;
  markup: boolean;
  buttons?: InlineButton[];
}

function outbound(text: string, buttons?: InlineButton[]): OutboundMessage {
  const safe = telegramHtmlSafe(text) ? text : "这条回复无法安全发送。";
  return buttons && buttons.length > 0 ? { text: safe, buttons, markup: true } : { text: safe, markup: true };
}

function presentedText(record: Record<string, unknown>, statuses: Set<string>): { text: string; markup: boolean } | null {
  const status = record["status"];
  const text = record["text"];
  if (typeof status !== "string" || !statuses.has(status) || typeof text !== "string" || !telegramPlainSafe(text)) {
    return null;
  }
  const format = record["format"];
  const html = record["html"];
  if (format === undefined && html === undefined) {
    return { text, markup: false };
  }
  if (format === TELEGRAM_HTML_V1 && typeof html === "string" && telegramHtmlSafe(html)) {
    return { text: html, markup: true };
  }
  return { text, markup: false };
}

function acceptManagement(value: unknown): OutboundMessage | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  const record = value as Record<string, unknown>;
  const presented = presentedText(record, MANAGEMENT_STATUSES);
  if (!presented) {
    return null;
  }
  const rawButtons = record["buttons"];
  if (rawButtons === undefined) {
    return presented;
  }
  if (!Array.isArray(rawButtons) || rawButtons.length > 8) {
    return null;
  }
  const buttons: InlineButton[] = [];
  for (const button of rawButtons) {
    if (!button || typeof button !== "object" || Array.isArray(button)) {
      return null;
    }
    const label = (button as Record<string, unknown>)["text"];
    const data = (button as Record<string, unknown>)["data"];
    if (typeof label !== "string" || typeof data !== "string" || label.length === 0 || label.length > 32) {
      return null;
    }
    if (new TextEncoder().encode(data).byteLength === 0 || new TextEncoder().encode(data).byteLength > 64) {
      return null;
    }
    if (!/^(?:[cx]:[A-Za-z0-9_-]{22}|a:[1-9]\d{0,11})$/.test(data)) {
      return null;
    }
    buttons.push({ text: label, data });
  }
  return { ...presented, buttons };
}

function numericSku(value: string): boolean {
  return /^[1-9]\d{0,11}$/.test(value);
}

// HTTPS Coles product URL only: exact host, no credentials, no non-default port, no query or fragment.
function colesSku(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    return false;
  }
  const host = url.hostname.toLowerCase();
  if (url.protocol !== "https:" || (host !== "www.coles.com.au" && host !== "coles.com.au")) {
    return false;
  }
  if (url.username !== "" || url.password !== "" || (url.port !== "" && url.port !== "443")) {
    return false;
  }
  if (url.search !== "" || url.hash !== "") {
    return false;
  }
  const match = url.pathname.match(/^\/product\/(?:.*-)?([1-9]\d{0,11})\/?$/);
  return match?.[1] !== undefined;
}

function validAmount(value: string): boolean {
  if (!/^(?:0|[1-9]\d{0,3})(?:\.\d{1,2})?$/.test(value)) {
    return false;
  }
  const amount = Number(value);
  return Number.isFinite(amount) && amount >= 0 && amount <= 9999.99;
}

async function callManagement(
  env: TelegramEnv,
  method: "prepare" | "confirm" | "cancel" | "status",
  payload: Record<string, unknown>,
): Promise<OutboundMessage> {
  const binding = env.PRICE_QUERY;
  if (!binding) {
    return outbound("管理服务未连接。没有请求价格源，也没有修改收藏。");
  }
  let output: unknown;
  try {
    switch (method) {
      case "prepare":
        if (!binding.prepare) {
          return outbound("管理服务未连接。没有请求价格源，也没有修改收藏。");
        }
        output = await binding.prepare(payload);
        break;
      case "confirm":
        if (!binding.confirm) {
          return outbound("管理服务未连接。没有请求价格源，也没有修改收藏。");
        }
        output = await binding.confirm(payload);
        break;
      case "cancel":
        if (!binding.cancel) {
          return outbound("管理服务未连接。没有请求价格源，也没有修改收藏。");
        }
        output = await binding.cancel(payload);
        break;
      case "status":
        if (!binding.status) {
          return outbound("管理服务未连接。没有请求价格源，也没有修改收藏。");
        }
        output = await binding.status(payload);
        break;
      default: {
        const unreachable: never = method;
        return unreachable;
      }
    }
  } catch {
    return outbound("操作没有完成，没有重试。请先核对收藏，不要重复确认。");
  }
  const accepted = acceptManagement(output);
  return accepted ?? outbound("管理结果无法使用。");
}

function managementCommand(name: string, argument: string): OutboundMessage | null {
  if (name === "status") {
    return argument.length === 0
      ? null
      : outbound("状态查询不接受参数。");
  }
  if (name === "alerts") {
    return argument.length === 0 || argument === "on" || argument === "off"
      ? null
      : outbound("用法是 /alerts、/alerts on 或 /alerts off。没有修改提醒。");
  }
  if (name === "confirm" || name === "cancel") {
    return /^[A-Za-z0-9_-]{22}$/.test(argument)
      ? null
      : outbound("确认码无法使用。");
  }
  if (name === "add") {
    return numericSku(argument) || colesSku(argument)
      ? null
      : outbound("请提供一个数字 SKU 或有效的 Coles 商品链接。");
  }
  if (name === "target") {
    const parts = argument.split(" ");
    return parts.length === 2 && numericSku(parts[0] ?? "") && (parts[1] === "off" || validAmount(parts[1] ?? ""))
      ? null
      : outbound("用法是 /target SKU 金额，或 /target SKU off。");
  }
  if (name === "remove" || name === "pause" || name === "resume" || name === "refresh") {
    return numericSku(argument)
      ? null
      : outbound("请提供一个数字 SKU。");
  }
  return null;
}

async function managementReply(env: TelegramEnv, command: OwnerCommand): Promise<OutboundMessage> {
  const local = managementCommand(command.name, command.argument);
  if (local) {
    return local;
  }
  if (command.name === "status" || (command.name === "alerts" && command.argument.length === 0)) {
    return callManagement(env, "status", {});
  }
  if (command.name === "confirm") {
    return callManagement(env, "confirm", { token: command.argument });
  }
  if (command.name === "cancel") {
    return callManagement(env, "cancel", { token: command.argument });
  }
  return callManagement(env, "prepare", { operation: command.name, argument: command.argument });
}

async function commandReply(env: TelegramEnv, updateId: number, text: string): Promise<OutboundMessage> {
  const command = parseOwnerCommand(text);
  if (!command) {
    return outbound("无法识别这个命令。发送 /help 查看可用查询。");
  }
  const local = localCommandReply(command);
  if (local) {
    return outbound(local);
  }
  switch (command.name) {
    case "search":
    case "price":
    case "watchlist":
    case "history":
    case "deals": {
      return queryReply(env, updateId, command);
    }
    case "add":
    case "remove":
    case "target":
    case "pause":
    case "resume":
    case "refresh":
    case "alerts":
    case "status":
    case "confirm":
    case "cancel":
      return managementReply(env, command);
    default:
      return outbound("没有这个命令。发送 /help。");
  }
}

async function claimUpdate(env: TelegramEnv, id: number): Promise<boolean> {
  const at = new Date().toISOString();
  const result = await env.DB.prepare(
    "INSERT OR IGNORE INTO telegram_update_receipts (update_id,status,created_at,updated_at) VALUES (?,'claimed',?,?)",
  ).bind(id, at, at).run();
  const changes = result.meta?.changes;
  if (changes !== 0 && changes !== 1) {
    throw new Error("D1 claim result is ambiguous");
  }
  return changes === 1;
}

async function finishUpdate(env: TelegramEnv, id: number, status: "sent" | "failed"): Promise<void> {
  await env.DB.prepare(
    "UPDATE telegram_update_receipts SET status=?,updated_at=? WHERE update_id=?",
  ).bind(status, new Date().toISOString(), id).run();
}

export async function sendTelegramMessage({ chatId, text, botToken, buttons, markup }: SendMessageInput): Promise<void> {
  if (markup) {
    if (!telegramHtmlSafe(text)) {
      throw new Error("Telegram text is not safe HTML");
    }
  } else if (!telegramPlainSafe(text)) {
    throw new Error("Telegram text is not safe to send");
  }
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 5000);
  try {
    const response = await fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        chat_id: chatId,
        text,
        ...(markup ? { parse_mode: "HTML" } : {}),
        disable_web_page_preview: true,
        link_preview_options: { is_disabled: true },
        ...(buttons && buttons.length > 0
          ? { reply_markup: { inline_keyboard: [buttons.map((button) => ({ text: button.text, callback_data: button.data }))] } }
          : {}),
      }),
      signal: controller.signal,
    });
    if (!response.ok) {
      throw new Error("Telegram rejected sendMessage");
    }
    const result: unknown = await response.json();
    if (!isObject(result) || result["ok"] !== true) {
      throw new Error("Telegram did not confirm sendMessage");
    }
  } finally {
    clearTimeout(timeout);
  }
}

export async function answerCallbackQuery(callbackId: string, botToken: string): Promise<void> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 5000);
  try {
    const response = await fetch(`https://api.telegram.org/bot${botToken}/answerCallbackQuery`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ callback_query_id: callbackId }),
      signal: controller.signal,
    });
    if (!response.ok) {
      throw new Error("Telegram rejected answerCallbackQuery");
    }
  } finally {
    clearTimeout(timeout);
  }
}

function authorizedCallback(
  update: JsonObject,
  env: TelegramEnv,
): { id: number; callbackId: string; data: string } | "ignore" | null {
  if (!Object.hasOwn(update, "callback_query")) {
    return null;
  }
  const id = update["update_id"];
  const query = update["callback_query"];
  if (!isSafeInteger(id) || id < 0 || !isObject(query)) {
    return "ignore";
  }
  const from = query["from"];
  const message = query["message"];
  const callbackId = query["id"];
  const data = query["data"];
  if (!isObject(from) || !isObject(message) || typeof callbackId !== "string" || typeof data !== "string") {
    return "ignore";
  }
  const chat = message["chat"];
  if (!isObject(chat) || chat["type"] !== "private") {
    return "ignore";
  }
  if (!isSafeInteger(message["message_id"]) || message["message_id"] <= 0
    || !isSafeInteger(message["date"]) || message["date"] <= 0) {
    return "ignore";
  }
  if (!isSafeInteger(from["id"]) || !isSafeInteger(chat["id"])
    || String(from["id"]) !== env.TELEGRAM_OWNER_USER_ID
    || String(chat["id"]) !== env.TELEGRAM_OWNER_CHAT_ID) {
    return "ignore";
  }
  if (callbackId.length < 1 || callbackId.length > 64 || new TextEncoder().encode(data).byteLength > 64) {
    return "ignore";
  }
  return { id, callbackId, data };
}

async function callbackReply(env: TelegramEnv, data: string): Promise<OutboundMessage> {
  const confirm = /^c:([A-Za-z0-9_-]{22})$/.exec(data);
  const cancel = /^x:([A-Za-z0-9_-]{22})$/.exec(data);
  const add = /^a:([1-9]\d{0,11})$/.exec(data);
  if (confirm?.[1]) {
    return callManagement(env, "confirm", { token: confirm[1] });
  }
  if (cancel?.[1]) {
    return callManagement(env, "cancel", { token: cancel[1] });
  }
  if (add?.[1]) {
    return outbound("加入按钮已停用。请发送 /add。");
  }
  return outbound("这个按钮无法使用。");
}

export async function handleTelegramWebhook(
  request: Request,
  env: TelegramEnv,
  send: MessageSender = sendTelegramMessage,
  acknowledge: CallbackAcknowledger = answerCallbackQuery,
): Promise<Response> {
  const path = new URL(request.url).pathname;
  if (path !== "/webhook" || request.method !== "POST") {
    return json(404);
  }
  if (!configured(env)) {
    return json(503);
  }
  const header = request.headers.get("X-Telegram-Bot-Api-Secret-Token");
  if (!header || header.length > 256 || !sameSecret(header, env.TELEGRAM_WEBHOOK_SECRET)) {
    return json(403);
  }
  const contentType = request.headers.get("content-type") ?? "";
  if (!/^application\/json(?:\s*;|$)/i.test(contentType)) {
    return json(415);
  }
  let raw: string | null;
  try {
    raw = await readBoundedBody(request);
  } catch {
    return json(400);
  }
  if (raw === null) {
    return json(413);
  }
  let update: unknown;
  try {
    update = JSON.parse(raw);
  } catch {
    return json(400);
  }
  if (!isObject(update)) {
    return json(400);
  }
  const callback = authorizedCallback(update, env);
  if (callback === "ignore") {
    return json(200);
  }
  const message = callback ? null : authorizedMessage(update, env);
  if (!callback && !message) {
    // No data and no hint about the private owner; ignore strangers and group updates.
    return json(200);
  }
  const updateId = callback ? callback.id : message?.id;
  if (updateId === undefined) {
    return json(200);
  }
  try {
    if (!(await claimUpdate(env, updateId))) {
      return json(200);
    }
  } catch {
    // Fail closed: Telegram can retry while no update has been claimed.
    return json(503);
  }
  if (callback) {
    try {
      await acknowledge(callback.callbackId, env.TELEGRAM_BOT_TOKEN);
    } catch {
      // The acknowledgement is one attempt. Do not retry it.
    }
  }
  let status: "sent" | "failed" = "failed";
  try {
    const outgoing = callback
      ? await callbackReply(env, callback.data)
      : await commandReply(env, updateId, message?.text ?? "");
    await send({
      chatId: env.TELEGRAM_OWNER_CHAT_ID,
      botToken: env.TELEGRAM_BOT_TOKEN,
      text: outgoing.text,
      markup: outgoing.markup,
      ...(outgoing.buttons ? { buttons: outgoing.buttons } : {}),
    });
    status = "sent";
  } catch {
    // At-most-one send attempt per update. A failed/unknown delivery is recorded
    // rather than retried blindly, avoiding duplicate messages.
  }
  try {
    await finishUpdate(env, updateId, status);
  } catch {
    // A claim already exists: acknowledging prevents a blind duplicate send.
  }
  return json(200);
}

export default {
  async fetch(request: Request, env: TelegramEnv): Promise<Response> {
    return handleTelegramWebhook(request, env);
  },
};
