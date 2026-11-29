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

export function compactStamp(iso: string, now = new Date()): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return "时间未知";
  }
  const parts = new Intl.DateTimeFormat("en-AU", {
    timeZone: "Australia/Sydney",
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(date);
  const pick = (type: Intl.DateTimeFormatPartTypes) => parts.find((part) => part.type === type)?.value ?? "";
  const nowYear = new Intl.DateTimeFormat("en-AU", {
    timeZone: "Australia/Sydney",
    year: "numeric",
  }).format(now);
  const month = String(Number(pick("month")));
  const day = String(Number(pick("day")));
  const dateText = pick("year") === nowYear
    ? `${month}月${day}日`
    : `${pick("year")}年${month}月${day}日`;
  return `${dateText} ${pick("hour").padStart(2, "0")}:${pick("minute").padStart(2, "0")}`;
}

export function titledName(name: string, brand?: string | null, size?: string | null): string {
  const clean = displayName(name);
  const lower = clean.toLocaleLowerCase("en-AU");
  const extra = (value: string | null | undefined): string => {
    const text = value ? displayName(value) : "";
    return text && !lower.includes(text.toLocaleLowerCase("en-AU")) ? text : "";
  };
  const joined = [extra(brand), clean, extra(size)].filter((part) => part.length > 0).join(" ");
  return joined.slice(0, 120);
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
  detail?: string | null;
}

export interface CardPair {
  plain: string;
  html: string;
}

function plainLink(sku: string): string | null {
  if (!/^[1-9]\d{0,11}$/.test(sku)) {
    return null;
  }
  const url = `https://www.coles.com.au/product/${sku}`;
  return PRODUCT_URL.test(url) ? url : null;
}

export function productCardPair(card: ProductCard): CardPair {
  const name = displayName(card.name).slice(0, 120);
  const shown = name.length > 0 ? name : "未命名商品";
  const prices = priceLines(card.price, card.regular);
  const when = card.when || card.whenLabel
    ? `${card.when ? compactStamp(card.when) : "时间未知"} · ${card.whenLabel}`
    : null;
  const link = plainLink(card.sku);
  const htmlLink = productLink(card.sku);
  return {
    plain: [
      shown,
      ...prices,
      ...(card.detail ? [card.detail] : []),
      ...(when ? ["", when] : []),
      `SKU ${card.sku}`,
      ...(link ? [link] : []),
    ].join("\n"),
    html: [
      `<b>${esc(shown)}</b>`,
      ...prices,
      ...(card.detail ? [esc(card.detail)] : []),
      ...(when ? ["", esc(when)] : []),
      `SKU ${esc(card.sku)}`,
      ...(htmlLink ? [htmlLink] : []),
    ].join("\n"),
  };
}

export function productCard(card: ProductCard): string {
  return productCardPair(card).html;
}

const ANCHOR = /^<a href="https:\/\/www\.coles\.com\.au\/product\/[A-Za-z0-9_-]{1,180}">$/;

/** Balanced Telegram HTML: only b and canonical Coles links, with &amp; &lt; &gt; &quot;. */
export function balancedHtml(text: string, limit = 3500): boolean {
  if (text.length === 0 || text.length > limit) {
    return false;
  }
  const stack: Array<"b" | "a"> = [];
  let index = 0;
  while (index < text.length) {
    const char = text[index] ?? "";
    const code = char.charCodeAt(0);
    if (code !== 10 && (code < 32 || code === 127)) {
      return false;
    }
    if (char === ">") {
      return false;
    }
    if (char === "&") {
      const entity = ["&amp;", "&lt;", "&gt;", "&quot;"].find((item) => text.startsWith(item, index));
      if (!entity) {
        return false;
      }
      index += entity.length;
      continue;
    }
    if (char === "<") {
      const close = text.indexOf(">", index);
      if (close === -1) {
        return false;
      }
      const tag = text.slice(index, close + 1);
      if (tag === "<b>") {
        if (stack.includes("b")) {
          return false;
        }
        stack.push("b");
      } else if (tag === "</b>") {
        if (stack.pop() !== "b") {
          return false;
        }
      } else if (tag === "</a>") {
        if (stack.pop() !== "a") {
          return false;
        }
      } else if (ANCHOR.test(tag)) {
        if (stack.includes("a")) {
          return false;
        }
        stack.push("a");
      } else {
        return false;
      }
      index = close + 1;
      continue;
    }
    index += 1;
  }
  return stack.length === 0;
}

export function fitListing(
  title: (shown: number) => string,
  note: string,
  cards: CardPair[],
  limit = 3500,
): { text: string; html: string; shown: number; omitted: number } {
  for (let shown = cards.length; shown >= 0; shown -= 1) {
    const omitted = cards.length - shown;
    const heading = title(shown);
    const tail = omitted > 0 ? `还有 ${omitted} 件未显示。` : "";
    const kept = cards.slice(0, shown);
    const text = [heading, note, ...kept.map((card) => card.plain), tail].filter((part) => part.length > 0).join("\n\n");
    const html = [`<b>${esc(heading)}</b>`, esc(note), ...kept.map((card) => card.html), tail]
      .filter((part) => part.length > 0)
      .join("\n\n");
    if (text.length <= limit && balancedHtml(html, limit)) {
      return { text, html, shown, omitted };
    }
  }
  const fallback = "结果太长，无法完整显示。";
  return { text: fallback, html: fallback, shown: 0, omitted: cards.length };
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
