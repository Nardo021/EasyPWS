import assert from "node:assert/strict";
import test from "node:test";
import {
  balancedHtml,
  compactStamp,
  confirmationLabel,
  displayName,
  fitListing,
  listing,
  productCard,
  productCardPair,
  productLink,
  titledName,
} from "./present.js";

const WHEN = "2026-11-28T22:00:00.000Z";

test("deal card leads with name, price and savings", () => {
  const text = listing("🔥 收藏优惠 · 1 件", "不是 Coles 官方核验价。", [
    productCard({
      name: "Cocobella Coconut Water 1L",
      sku: "1251527",
      price: 3.3,
      regular: 5.5,
      when: WHEN,
      whenLabel: "已记录报价",
    }),
  ]);
  assert.match(text, /<b>🔥 收藏优惠 · 1 件<\/b>/);
  assert.match(text, /<b>Cocobella Coconut Water 1L<\/b>/);
  assert.match(text, /\$3\.30 \(原价 \$5\.50\)/);
  assert.match(text, /-40% · 节省 \$2\.20/);
  assert.match(text, /11月29日 09:00 · 已记录报价/);
  assert.match(text, /SKU 1251527/);
  assert.match(text, /<a href="https:\/\/www\.coles\.com\.au\/product\/1251527">查看商品<\/a>/);
  assert.equal(text.includes("AUD"), false);
  assert.equal(text.includes("4166"), false);
});

test("missing regular price, long names and empty titles stay readable", () => {
  const long = `牛奶 <b>注入</b> & Co ${"超长".repeat(80)}`;
  const text = listing("收藏 · 2 件", "不是 Coles 官方核验价。", [
    productCard({ name: long, sku: "8150288", price: 4, regular: null, when: WHEN, whenLabel: "已记录报价" }),
    productCard({ name: "平价牛奶", sku: "1", price: 2, regular: 2, when: null, whenLabel: "已记录报价" }),
  ]);
  assert.match(text, /\$4\.00/);
  assert.equal(text.includes("原价"), false);
  assert.match(text, /时间未知 · 已记录报价/);
  assert.match(text, /\$2\.00/);
  assert.equal(text.includes("<b>注入</b>"), false);
  assert.match(text, /&lt;b&gt;注入&lt;\/b&gt;/);
  assert.match(text, /&amp; Co/);
  assert.ok(text.length < 3500);
});

test("provider markup cannot become a link", () => {
  assert.equal(productLink("1251527"), `<a href="https://www.coles.com.au/product/1251527">查看商品</a>`);
  assert.equal(productLink("0"), null);
  assert.equal(productLink("javascript:alert(1)"), null);
  assert.equal(displayName("a\nb\u0000c"), "a b c");
});

test("confirmation labels name the operation and keep removal destructive", () => {
  assert.equal(confirmationLabel("add"), "确认加入");
  assert.equal(confirmationLabel("remove"), "确认删除");
  assert.equal(confirmationLabel("target", { target: 3 }), "设置目标价");
  assert.equal(confirmationLabel("target", { target: null }), "清除目标价");
  assert.equal(confirmationLabel("pause"), "暂停监控");
  assert.equal(confirmationLabel("resume"), "恢复监控");
  assert.equal(confirmationLabel("refresh"), "确认刷新");
  assert.equal(confirmationLabel("alerts", { enabled: true }), "开启提醒");
  assert.equal(confirmationLabel("alerts", { enabled: false }), "关闭提醒");
});

test("older history keeps the year and brand or size is not repeated", () => {
  assert.match(compactStamp("2024-01-01T00:00:00.000Z", new Date("2026-11-30T00:00:00.000Z")), /2024年1月1日 11:00/);
  assert.equal(compactStamp(WHEN, new Date("2026-11-30T00:00:00.000Z")).includes("2026"), false);
  assert.equal(titledName("Test Milk", "Coles", "3L"), "Coles Test Milk 3L");
  assert.equal(titledName("Coles Test Milk 3L", "Coles", "3L"), "Coles Test Milk 3L");
});

test("eight stored cards and five live cards stay inside 3500 complete cards", () => {
  const card = (sku: string) => productCardPair({
    name: "&".repeat(120) + "<b>",
    sku,
    price: 1,
    regular: 2,
    when: WHEN,
    whenLabel: "已记录报价",
  });
  const stored = fitListing(
    (shown) => `收藏 · ${shown} 件`,
    "不是 Coles 官方核验价。",
    Array.from({ length: 8 }, (_, index) => card(String(100001 + index))),
  );
  const live = fitListing(
    (shown) => `搜索 · ${shown} 件`,
    "11月29日 09:00 取回 · 刚刚取回\n不是 Coles 官方核验价。",
    Array.from({ length: 5 }, (_, index) => card(String(200001 + index))),
  );
  for (const message of [stored, live]) {
    assert.ok(message.omitted > 0);
    assert.ok(message.shown > 0);
    assert.ok(message.text.length <= 3500);
    assert.ok(message.html.length <= 3500);
    assert.equal(message.text.length <= 3500 && message.html.length <= 3500, true);
    assert.equal(balancedHtml(message.html), true);
    assert.match(message.text, new RegExp(`还有 ${message.omitted} 件未显示`));
    assert.match(message.html, new RegExp(`还有 ${message.omitted} 件未显示`));
    assert.equal(message.text.includes("<"), false);
    assert.equal(message.html.includes("<b>注入"), false);
    assert.match(message.html, /&amp;/);
    assert.equal(message.html.includes("&amp;amp;"), false);
    assert.equal((message.html.match(/<b>/g) ?? []).length, message.shown + 1);
    assert.equal((message.html.match(/<\/b>/g) ?? []).length, message.shown + 1);
  }
  assert.equal(balancedHtml("<b>未闭合"), false);
  assert.equal(balancedHtml("<b><b>嵌套</b></b>"), false);
  assert.equal(balancedHtml("A & B"), false);
  assert.equal(balancedHtml("<script>alert(1)</script>"), false);
});
