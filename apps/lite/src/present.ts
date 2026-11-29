const PRODUCT_URL = /^https:\/\/www\.coles\.com\.au\/product\/[A-Za-z0-9_-]{1,180}$/;

export function esc(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

export function displayName(value: string): string {
  let cleaned = "";
  for (const char of value) {
    const code = char.charCodeAt(0);
    cleaned += code < 32 || code === 127 ? " " : char;
  }
  return cleaned.replace(/\s+/g, " ").trim();
}

export function money(value: number): string {
  return `$${value.toFixed(2)}`;
}

export function compactStamp(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return "时间未知";
  }
  const parts = new Intl.DateTimeFormat("en-AU", {
    timeZone: "Australia/Sydney",
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(date);
  const pick = (type: Intl.DateTimeFormatPartTypes) => parts.find((part) => part.type === type)?.value ?? "";
  return `${pick("month")}月${pick("day")}日 ${pick("hour").padStart(2, "0")}:${pick("minute").padStart(2, "0")}`;
}

export function productLink(sku: string): string | null {
  if (!/^[1-9]\d{0,11}$/.test(sku)) {
    return null;
  }
  const url = `https://www.coles.com.au/product/${sku}`;
  return PRODUCT_URL.test(url) ? `<a href="${url}">查看商品</a>` : null;
}

export function priceLines(price: number | null, regular: number | null): string[] {
  if (price === null || !Number.isFinite(price)) {
    return ["无可用价格"];
  }
  if (regular !== null && Number.isFinite(regular) && regular > price) {
    const saved = (regular - price).toFixed(2);
    const percent = Math.round(((regular - price) / regular) * 100);
    return [`${money(price)} (原价 ${money(regular)})`, `-${percent}% · 节省 $${saved}`];
  }
  return [money(price)];
}

export interface ProductCard {
  name: string;
  sku: string;
  price: number | null;
  regular: number | null;
  when: string | null;
  whenLabel: string;
}

export function productCard(card: ProductCard): string {
  const name = displayName(card.name).slice(0, 120);
  const when = card.when ? compactStamp(card.when) : "时间未知";
  const link = productLink(card.sku);
  return [
    `<b>${esc(name.length > 0 ? name : "未命名商品")}</b>`,
    ...priceLines(card.price, card.regular),
    "",
    `${when} · ${esc(card.whenLabel)}`,
    `SKU ${esc(card.sku)}`,
    ...(link ? [link] : []),
  ].join("\n");
}

export function listing(title: string, note: string, cards: string[]): string {
  return [`<b>${esc(title)}</b>`, note, ...cards].join("\n\n");
}

export type ConfirmOperation = "add" | "remove" | "target" | "pause" | "resume" | "refresh" | "alerts";

export function confirmationLabel(
  operation: ConfirmOperation,
  detail: { target?: number | null; enabled?: boolean } = {},
): string {
  switch (operation) {
    case "add":
      return "确认加入";
    case "remove":
      return "确认删除";
    case "target":
      return detail.target === null ? "清除目标价" : "设置目标价";
    case "pause":
      return "暂停监控";
    case "resume":
      return "恢复监控";
    case "refresh":
      return "确认刷新";
    case "alerts":
      return detail.enabled ? "开启提醒" : "关闭提醒";
    default: {
      const unreachable: never = operation;
      return unreachable;
    }
  }
}
