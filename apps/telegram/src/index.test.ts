import assert from "node:assert/strict";
import test from "node:test";
import { handleTelegramWebhook, sendTelegramMessage, type MessageSender, type TelegramEnv } from "./index.js";

const OWNER_ID = "123456789";
const SECRET = "this_is_a_local_test_secret_1234567890";
const TOKEN = "123456:THIS_IS_A_FAKE_LOCAL_TEST_TOKEN_abcdef";

class FakeDb {
  readonly receipts = new Map<number, string>();
  failClaim = false;
  prepare(sql: string) {
    return {
      bind: (...values: unknown[]) => ({
        run: async () => {
          if (sql.startsWith("INSERT OR IGNORE")) {
            if (this.failClaim) {
              throw new Error("fake unavailable database");
            }
            const id = values[0] as number;
            if (this.receipts.has(id)) {
              return { meta: { changes: 0 } };
            }
            this.receipts.set(id, "claimed");
            return { meta: { changes: 1 } };
          }
          if (sql.startsWith("UPDATE telegram_update_receipts")) {
            this.receipts.set(values[2] as number, values[0] as string);
            return { meta: { changes: 1 } };
          }
          throw new Error("unexpected SQL: " + sql.slice(0, 36));
        },
      }),
    };
  }
}

function env(db = new FakeDb()): TelegramEnv {
  return {
    DB: db as unknown as D1Database,
    TELEGRAM_BOT_TOKEN: TOKEN,
    TELEGRAM_WEBHOOK_SECRET: SECRET,
    TELEGRAM_OWNER_USER_ID: OWNER_ID,
    TELEGRAM_OWNER_CHAT_ID: OWNER_ID,
  };
}

function update(text = "/start", options: {
  id?: number;
  fromId?: number;
  chatId?: number;
  chatType?: string;
} = {}) {
  return {
    update_id: options.id ?? 123,
    message: {
      message_id: 2,
      date: 1,
      from: { id: options.fromId ?? Number(OWNER_ID), is_bot: false, first_name: "User" },
      chat: { id: options.chatId ?? Number(OWNER_ID), type: options.chatType ?? "private" },
      text,
    },
  };
}

function request(body: unknown = update(), secret: string | null = SECRET): Request {
  return new Request("https://bot.example.test/webhook", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(secret === null ? {} : { "X-Telegram-Bot-Api-Secret-Token": secret }),
    },
    body: JSON.stringify(body),
  });
}

test("owner /start receives a private acknowledgement and receipt", async () => {
  const db = new FakeDb();
  const sends: string[] = [];
  const send: MessageSender = async (m) => {
    assert.equal(m.chatId, OWNER_ID);
    assert.equal(m.botToken, TOKEN);
    sends.push(m.text);
  };
  const response = await handleTelegramWebhook(request(), env(db), send);
  assert.equal(response.status, 200);
  assert.equal(sends.length, 1);
  assert.match(sends[0] ?? "", /不是 Coles 官方核验价/);
  assert.equal(db.receipts.get(123), "sent");
});

test("owner /help lists read-only queries and the price caveat", async () => {
  const messages: string[] = [];
  const response = await handleTelegramWebhook(
    request(update("/help")), env(), async (m) => { messages.push(m.text); },
  );
  assert.equal(response.status, 200);
  assert.match(messages[0] ?? "", /\/search/);
  assert.match(messages[0] ?? "", /\/deals/);
  assert.match(messages[0] ?? "", /\/remove/);
  assert.match(messages[0] ?? "", /\/confirm/);
  assert.match(messages[0] ?? "", /不是 Coles 官方核验价/);
  assert.equal((messages[0] ?? "").includes("不会刷新价格"), false);
});

test("missing webhook header is denied before any database access or message", async () => {
  const db = new FakeDb();
  let sent = false;
  const response = await handleTelegramWebhook(request(update(), null), env(db), async () => { sent = true; });
  assert.equal(response.status, 403);
  assert.equal(sent, false);
  assert.equal(db.receipts.size, 0);
});

test("forged webhook secret is denied", async () => {
  const db = new FakeDb();
  const response = await handleTelegramWebhook(request(update(), "fake"), env(db), async () => {
    assert.fail("must not send");
  });
  assert.equal(response.status, 403);
  assert.equal(db.receipts.size, 0);
});

test("only owner numeric ID is allowed, not a spoofed name", async () => {
  const db = new FakeDb();
  const response = await handleTelegramWebhook(
    request(update("/start", { fromId: 987654321 })),
    env(db),
    async () => { assert.fail("must not send"); },
  );
  assert.equal(response.status, 200);
  assert.equal(db.receipts.size, 0);
});

test("group chats are silently ignored even for owner", async () => {
  const db = new FakeDb();
  const response = await handleTelegramWebhook(
    request(update("/start", { chatId: -100123456, chatType: "supergroup" })),
    env(db),
    async () => { assert.fail("must not send"); },
  );
  assert.equal(response.status, 200);
  assert.equal(db.receipts.size, 0);
});

test("private chat ID must also match explicitly bound owner chat", async () => {
  const db = new FakeDb();
  const response = await handleTelegramWebhook(
    request(update("/start", { chatId: 111222333 })),
    env(db),
    async () => { assert.fail("must not send"); },
  );
  assert.equal(response.status, 200);
  assert.equal(db.receipts.size, 0);
});

test("atomic D1 claim suppresses duplicate update delivery", async () => {
  const db = new FakeDb();
  let sends = 0;
  const sender: MessageSender = async () => { sends += 1; };
  const one = await handleTelegramWebhook(request(update("/start", { id: 456 })), env(db), sender);
  const two = await handleTelegramWebhook(request(update("/start", { id: 456 })), env(db), sender);
  assert.equal(one.status, 200);
  assert.equal(two.status, 200);
  assert.equal(sends, 1);
  assert.equal(db.receipts.size, 1);
});

test("D1 unavailable: fails closed and does not send", async () => {
  const db = new FakeDb();
  db.failClaim = true;
  const response = await handleTelegramWebhook(request(), env(db), async () => {
    assert.fail("no send if D1 is unavailable");
  });
  assert.equal(response.status, 503);
});

test("unknown or timed-out message send is recorded failed, never blindly resent", async () => {
  const db = new FakeDb();
  let attempts = 0;
  const sender: MessageSender = async () => {
    attempts += 1;
    throw new Error("simulated send timeout");
  };
  const first = await handleTelegramWebhook(request(), env(db), sender);
  const repeat = await handleTelegramWebhook(request(), env(db), sender);
  assert.equal(first.status, 200);
  assert.equal(repeat.status, 200);
  assert.equal(attempts, 1);
  assert.equal(db.receipts.get(123), "failed");
});

test("price command without the private binding does not invent a price", async () => {
  const msg: string[] = [];
  const response = await handleTelegramWebhook(request(update("/price 1251527")), env(),
    async ({ text }) => { msg.push(text); });
  assert.equal(response.status, 200);
  assert.match(msg[0] ?? "", /查询服务未连接/);
  assert.equal((msg[0] ?? "").includes("AUD"), false);
});

test("malformed query arguments never call the price binding", async () => {
  let calls = 0;
  const bound = env();
  bound.PRICE_QUERY = { query: async () => { calls += 1; return { status: "ok", text: "AUD 1.00" }; } };
  const messages: string[] = [];
  for (const [index, text] of [
    "/search a",
    "/price abc",
    "/history",
    "/search " + "词".repeat(81),
    "/watchlist extra",
    "/deals now",
    "/refresh",
  ].entries()) {
    const response = await handleTelegramWebhook(request(update(text, { id: 10 + index })), bound,
      async ({ text: sent }) => { messages.push(sent); });
    assert.equal(response.status, 200, text);
  }
  assert.equal(messages.length, 7);
  assert.equal(calls, 0);
  assert.equal(messages.some((message) => message.includes("AUD")), false);
});

test("unauthorized query commands do not invoke the price binding", async () => {
  const invocations: unknown[] = [];
  const bound = env();
  bound.PRICE_QUERY = {
    query: async (input) => {
      invocations.push(input);
      return { status: "ok", text: "AUD 9.99" };
    },
  };
  const messages: string[] = [];
  for (const [index, text] of ["/refresh", "/query", "/admin", "/omkar"].entries()) {
    const response = await handleTelegramWebhook(request(update(text, { id: 500 + index })), bound,
      async ({ text: sent }) => { messages.push(sent); });
    assert.equal(response.status, 200, text);
  }
  assert.equal(messages.length, 4);
  assert.deepEqual(invocations, []);
  assert.equal(messages.some((message) => message.includes("AUD")), false);
});

test("a query result is sent once and invalid RPC output is not forwarded", async () => {
  const seen: unknown[] = [];
  const db = new FakeDb();
  const bound = env(db);
  bound.PRICE_QUERY = {
    query: async (input) => {
      seen.push(input);
      return { status: "ok", text: "SKU 1251527｜AUD 3.30\n不是 Coles 官方核验价。" };
    },
  };
  const messages: string[] = [];
  const sender: MessageSender = async ({ text }) => { messages.push(text); };
  const first = await handleTelegramWebhook(request(update("/price 1251527", { id: 77 })), bound, sender);
  const second = await handleTelegramWebhook(request(update("/price 1251527", { id: 77 })), bound, sender);
  assert.equal(first.status, 200);
  assert.equal(second.status, 200);
  assert.equal(seen.length, 1);
  assert.equal(messages.length, 1);
  const payload = seen[0] as { operation?: string; requestKey?: string; argument?: string };
  assert.equal(payload.operation, "price");
  assert.equal(payload.argument, "1251527");
  assert.match(payload.requestKey ?? "", /^[0-9a-f]{64}$/);
  assert.equal(JSON.stringify(payload).includes(OWNER_ID), false);

  bound.PRICE_QUERY = { query: async () => ({ status: "leaked", text: "https://evil.example" }) };
  const rejected: string[] = [];
  const bad = await handleTelegramWebhook(request(update("/watchlist", { id: 78 })), bound,
    async ({ text }) => { rejected.push(text); });
  assert.equal(bad.status, 200);
  assert.match(rejected[0] ?? "", /无法使用/);
  assert.equal((rejected[0] ?? "").includes("evil.example"), false);

  bound.PRICE_QUERY = { query: async () => { throw new Error("rpc down"); } };
  const failed: string[] = [];
  const broken = await handleTelegramWebhook(request(update("/deals", { id: 79 })), bound,
    async ({ text }) => { failed.push(text); });
  assert.equal(broken.status, 200);
  assert.match(failed[0] ?? "", /没有重试/);
  assert.equal(db.receipts.get(79), "sent");
});

test("oversized and malformed JSON are rejected", async () => {
  const bad = new Request("https://bot.example.test/webhook", {
    method: "POST",
    headers: {
      "X-Telegram-Bot-Api-Secret-Token": SECRET,
      "content-type": "application/json",
    },
    body: "{broken",
  });
  const malformed = await handleTelegramWebhook(bad, env(), async () => { assert.fail("not reached"); });
  assert.equal(malformed.status, 400);
  const huge = await handleTelegramWebhook(request({ value: "a".repeat(9000) }), env(), async () => {
    assert.fail("not reached");
  });
  assert.equal(huge.status, 413);
});

test("no token, no owner binding or no DB: never accepts webhook", async () => {
  const noToken = { ...env(), TELEGRAM_BOT_TOKEN: "" };
  const noOwner = { ...env(), TELEGRAM_OWNER_USER_ID: "" };
  const noDB = { ...env(), DB: undefined as unknown as D1Database };
  for (const bad of [noToken, noOwner, noDB]) {
    const response = await handleTelegramWebhook(request(), bad, async () => {
      assert.fail("must not send");
    });
    assert.equal(response.status, 503);
  }
});

test("price delivery is not a public fetch route", async () => {
  for (const path of ["/deliver", "/alerts", "/webhook/send"]) {
    const response = await handleTelegramWebhook(
      new Request(`https://bot.example.test${path}`, { method: "POST" }),
      env(),
      async () => { assert.fail("must not send"); },
    );
    assert.equal(response.status, 404);
    const body = await response.json() as { ok?: unknown };
    assert.equal(body.ok, false);
    assert.equal(JSON.stringify(body).includes(OWNER_ID), false);
  }
});

test("management previews and malformed callbacks do not commit", async () => {
  const calls: Array<{ method: string; input: unknown }> = [];
  const bound = env(new FakeDb());
  const reply = { status: "preview", text: "将加入收藏。确认前不会请求价格源。", token: "abcdefghijklmnopqrstuv", buttons: [
    { text: "确认", data: "c:abcdefghijklmnopqrstuv" },
    { text: "取消", data: "x:abcdefghijklmnopqrstuv" },
  ] };
  bound.PRICE_QUERY = {
    query: async (input) => {
      calls.push({ method: "query", input });
      return { status: "ok", text: "不应出现" };
    },
    prepare: async (input) => {
      calls.push({ method: "prepare", input });
      return reply;
    },
    confirm: async (input) => {
      calls.push({ method: "confirm", input });
      return { status: "ok", text: "已确认。没有再次请求价格源。" };
    },
    cancel: async (input) => {
      calls.push({ method: "cancel", input });
      return { status: "cancelled", text: "已取消。没有请求价格源。" };
    },
    status: async (input) => {
      calls.push({ method: "status", input });
      return { status: "ok", text: "提醒：已关闭。没有请求价格源。" };
    },
  };
  const messages: string[] = [];
  const acks: string[] = [];
  await handleTelegramWebhook(request(update("/refresh", { id: 900 })), bound, async ({ text }) => {
    messages.push(text);
  });
  await handleTelegramWebhook(request(update("/status extra", { id: 901 })), bound, async ({ text }) => {
    messages.push(text);
  });
  await handleTelegramWebhook(request(update("/status", { id: 902 })), bound, async ({ text }) => {
    messages.push(text);
  });
  await handleTelegramWebhook(request(update("/confirm not-a-token", { id: 903 })), bound, async ({ text }) => {
    messages.push(text);
  });
  await handleTelegramWebhook(request({
    update_id: 904,
    callback_query: {
      id: "cb-bad",
      from: { id: Number(OWNER_ID), is_bot: false, first_name: "Owner" },
      message: { message_id: 4, date: 1, chat: { id: Number(OWNER_ID), type: "private" } },
      data: "drop",
    },
  }), bound, async ({ text }) => { messages.push(text); }, async (callbackId) => { acks.push(callbackId); });
  await handleTelegramWebhook(request({
    update_id: 905,
    callback_query: {
      id: "cb-add",
      from: { id: Number(OWNER_ID), is_bot: false, first_name: "Owner" },
      message: { message_id: 5, date: 1, chat: { id: Number(OWNER_ID), type: "private" } },
      data: "a:1251527",
    },
  }), bound, async ({ text }) => { messages.push(text); }, async () => { throw new Error("ack failed"); });
  assert.deepEqual(calls.map((call) => call.method), ["status"]);
  assert.equal(calls.some((call) => call.method === "query" || call.method === "confirm" || call.method === "prepare"), false);
  assert.match(messages[0] ?? "", /数字 SKU/);
  assert.match(messages[4] ?? "", /按钮无法使用/);
  assert.match(messages[5] ?? "", /加入按钮已停用/);
  assert.deepEqual(acks, ["cb-bad"]);
});

test("malformed management text and inaccessible callbacks do not call RPC", async () => {
  const calls: string[] = [];
  const bound = env(new FakeDb());
  bound.PRICE_QUERY = {
    query: async () => {
      calls.push("query");
      return { status: "ok", text: "不应出现" };
    },
    prepare: async () => {
      calls.push("prepare");
      return { status: "preview", text: "不应出现" };
    },
    confirm: async () => {
      calls.push("confirm");
      return { status: "ok", text: "不应出现" };
    },
  };
  const messages: string[] = [];
  const send = async ({ text }: { text: string }) => { messages.push(text); };
  await handleTelegramWebhook(request(update("/pause abc", { id: 910 })), bound, send);
  await handleTelegramWebhook(request(update("/target 1251527 soon", { id: 911 })), bound, send);
  await handleTelegramWebhook(request(update("/remove https://www.coles.com.au/product/1251527", { id: 912 })), bound, send);
  await handleTelegramWebhook(request(update("/add https://www.coles.com.au/product/1251527", { id: 913 })), bound, send);
  await handleTelegramWebhook(request({
    update_id: 914,
    callback_query: {
      id: "cb-old",
      from: { id: Number(OWNER_ID), is_bot: false, first_name: "Owner" },
      message: { message_id: 9, date: 0, chat: { id: Number(OWNER_ID), type: "private" } },
      data: "c:abcdefghijklmnopqrstuv",
    },
  }), bound, send);
  assert.deepEqual(calls, ["prepare"]);
  assert.match(messages[0] ?? "", /数字 SKU/);
  assert.match(messages[1] ?? "", /target/);
  assert.match(messages[2] ?? "", /数字 SKU/);
  assert.equal(messages.length, 4);
});

test("Coles management URLs reject credentials, ports, schemes and query strings", async () => {
  const calls: string[] = [];
  const bound = env(new FakeDb());
  bound.PRICE_QUERY = {
    query: async () => {
      calls.push("query");
      return { status: "ok", text: "不应出现" };
    },
    prepare: async () => {
      calls.push("prepare");
      return { status: "preview", text: "不应出现", token: "abcdefghijklmnopqrstuv" };
    },
  };
  const messages: string[] = [];
  const send = async ({ text }: { text: string }) => { messages.push(text); };
  const rejected = [
    "http://www.coles.com.au/product/1251527",
    "https://user:pass@www.coles.com.au/product/1251527",
    "https://www.coles.com.au:8443/product/1251527",
    "https://evil.coles.com.au/product/1251527",
    "https://www.coles.com.au/product/1251527?store=584",
    "https://www.coles.com.au/product/1251527#frag",
    "javascript:alert(1)",
    "https://www.coles.com.au/product/0123",
  ];
  for (const [index, argument] of rejected.entries()) {
    await handleTelegramWebhook(request(update(`/add ${argument}`, { id: 980 + index })), bound, send);
  }
  assert.deepEqual(calls, []);
  assert.equal(messages.length, rejected.length);
  assert.match(messages[0] ?? "", /Coles 商品链接/);
  await handleTelegramWebhook(request(update("/add https://coles.com.au/product/8150288", { id: 990 })), bound, send);
  await handleTelegramWebhook(request(update("/add https://www.coles.com.au/product/v-energy-1251527/", { id: 991 })), bound, send);
  assert.deepEqual(calls, ["prepare", "prepare"]);
});

test("text confirm works without an inline callback", async () => {
  const calls: unknown[] = [];
  const bound = env(new FakeDb());
  bound.PRICE_QUERY = {
    query: async () => ({ status: "ok", text: "nope" }),
    confirm: async (input) => {
      calls.push(input);
      return { status: "ok", text: "已按确认码执行。没有请求价格源。" };
    },
  };
  const messages: string[] = [];
  const response = await handleTelegramWebhook(
    request(update("/confirm abcdefghijklmnopqrstuv", { id: 910 })),
    bound,
    async ({ text }) => { messages.push(text); },
  );
  assert.equal(response.status, 200);
  assert.deepEqual(calls, [{ token: "abcdefghijklmnopqrstuv" }]);
  assert.match(messages[0] ?? "", /已按确认码执行/);
});

test("a stranger callback is ignored before any management call", async () => {
  const bound = env(new FakeDb());
  let called = false;
  bound.PRICE_QUERY = {
    query: async () => ({ status: "ok", text: "nope" }),
    confirm: async () => {
      called = true;
      return { status: "ok", text: "nope" };
    },
  };
  let sent = false;
  const response = await handleTelegramWebhook(request({
    update_id: 911,
    callback_query: {
      id: "cb-stranger",
      from: { id: 999, is_bot: false, first_name: "Other" },
      message: { message_id: 6, date: 1, chat: { id: Number(OWNER_ID), type: "private" } },
      data: "c:abcdefghijklmnopqrstuv",
    },
  }), bound, async () => { sent = true; });
  assert.equal(response.status, 200);
  assert.equal(sent, false);
  assert.equal(called, false);
  assert.equal((bound.DB as unknown as FakeDb).receipts.size, 0);
});

test("legacy unescaped query text is sent as plain text, never as HTML", async () => {
  const bound = env(new FakeDb());
  const legacy = "Milk & Oat <b>raw</b>\n<script>alert(1)</script>";
  bound.PRICE_QUERY = {
    query: async () => ({ status: "ok", text: legacy }),
  };
  const sent: Array<{ text: string; markup: boolean }> = [];
  const response = await handleTelegramWebhook(request(update("/price 1251527", { id: 77 })), bound,
    async ({ text, markup }) => { sent.push({ text, markup }); });
  assert.equal(response.status, 200);
  assert.equal(sent[0]?.markup, false);
  assert.equal(sent[0]?.text, legacy);
});

test("send uses HTML, disables previews, and puts cancel before confirm", async () => {
  const original = globalThis.fetch;
  const bodies: Record<string, unknown>[] = [];
  globalThis.fetch = (async (_url, init) => {
    bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  }) as typeof fetch;
  try {
    await sendTelegramMessage({
      chatId: OWNER_ID,
      botToken: TOKEN,
      markup: true,
      text: "<b>删除收藏</b>\n会删除价格历史。",
      buttons: [
        { text: "取消", data: "x:abcdefghijklmnopqrstuv" },
        { text: "确认删除", data: "c:abcdefghijklmnopqrstuv" },
      ],
    });
    await sendTelegramMessage({
      chatId: OWNER_ID,
      botToken: TOKEN,
      markup: false,
      text: "Milk & Oat <b>raw</b>",
    });
  } finally {
    globalThis.fetch = original;
  }
  const body = bodies[0];
  assert.ok(body);
  assert.equal(body["parse_mode"], "HTML");
  assert.equal(body["disable_web_page_preview"], true);
  const keyboard = body["reply_markup"] as { inline_keyboard: Array<Array<{ text: string }>> };
  assert.deepEqual(keyboard.inline_keyboard[0]?.map((button) => button.text), ["取消", "确认删除"]);
  assert.equal(bodies[1]?.["parse_mode"], undefined);
  assert.equal(bodies[1]?.["text"], "Milk & Oat <b>raw</b>");
  await assert.rejects(() => sendTelegramMessage({
    chatId: OWNER_ID,
    botToken: TOKEN,
    markup: true,
    text: "<script>alert(1)</script>",
  }));
  await assert.rejects(() => sendTelegramMessage({
    chatId: OWNER_ID,
    botToken: TOKEN,
    markup: true,
    text: "<b>未闭合",
  }));
});

test("new HTML is used only with the format discriminator, and rolled back text stays plain", async () => {
  const bound = env(new FakeDb());
  const html = "<b>Milk &amp; Oat</b>\n<a href=\"https://www.coles.com.au/product/1251527\">查看商品</a>";
  bound.PRICE_QUERY = {
    query: async () => ({
      status: "ok",
      text: "Milk & Oat\nhttps://www.coles.com.au/product/1251527",
      format: "telegram-html-v1",
      html,
    }),
  };
  const sent: Array<{ text: string; markup: boolean }> = [];
  const response = await handleTelegramWebhook(request(update("/price 1251527", { id: 78 })), bound,
    async ({ text, markup }) => { sent.push({ text, markup }); });
  assert.equal(response.status, 200);
  assert.equal(sent[0]?.markup, true);
  assert.equal(sent[0]?.text, html);
  assert.equal(sent[0]?.text.includes("Milk & Oat"), false);

  bound.PRICE_QUERY = {
    query: async () => ({
      status: "ok",
      text: "Milk & Oat",
      format: "telegram-html-v1",
      html: "<b>未闭合",
    }),
  };
  const fallback: Array<{ text: string; markup: boolean }> = [];
  await handleTelegramWebhook(request(update("/price 1251527", { id: 79 })), bound,
    async ({ text, markup }) => { fallback.push({ text, markup }); });
  assert.equal(fallback[0]?.markup, false);
  assert.equal(fallback[0]?.text, "Milk & Oat");
});

test("status and alerts use HTML only with the format discriminator", async () => {
  const calls: string[] = [];
  const bound = env(new FakeDb());
  const plain = "状态\n提醒 已关闭\n今日查询 0/5，剩余 5";
  const html = "<b>状态</b>\n提醒 已关闭\n今日查询 0/5，剩余 5";
  const legacy = "<b>状态</b>\n提醒 A & B";
  const replies = [
    { status: "ok", text: plain, format: "telegram-html-v1", html },
    { status: "ok", text: legacy },
    { status: "ok", text: plain, format: "telegram-html-v1", html },
    { status: "ok", text: legacy },
  ];
  bound.PRICE_QUERY = {
    query: async () => {
      calls.push("query");
      return { status: "ok", text: "不应出现" };
    },
    prepare: async () => {
      calls.push("prepare");
      return { status: "preview", text: "不应出现" };
    },
    status: async () => {
      calls.push("status");
      const next = replies.shift();
      if (!next) {
        throw new Error("unexpected status");
      }
      return next;
    },
  };
  const sent: Array<{ text: string; markup: boolean }> = [];
  const send = async ({ text, markup }: { text: string; markup: boolean }) => {
    sent.push({ text, markup });
  };
  await handleTelegramWebhook(request(update("/status", { id: 1201 })), bound, send);
  await handleTelegramWebhook(request(update("/status", { id: 1202 })), bound, send);
  await handleTelegramWebhook(request(update("/alerts", { id: 1203 })), bound, send);
  await handleTelegramWebhook(request(update("/alerts", { id: 1204 })), bound, send);
  assert.deepEqual(calls, ["status", "status", "status", "status"]);
  assert.equal(sent[0]?.markup, true);
  assert.equal(sent[0]?.text, html);
  assert.equal(sent[0]?.text.includes("<b>状态</b>"), true);
  assert.equal(sent[1]?.markup, false);
  assert.equal(sent[1]?.text, legacy);
  assert.equal(sent[2]?.markup, true);
  assert.equal(sent[2]?.text, html);
  assert.equal(sent[3]?.markup, false);
  assert.equal(sent[3]?.text, legacy);
});

test("only POST /webhook is supported, unknown paths expose no owner details", async () => {
  const get = new Request("https://bot.example.test/health");
  const response = await handleTelegramWebhook(get, env(), async () => {
    assert.fail("must not send");
  });
  assert.equal(response.status, 404);
});
