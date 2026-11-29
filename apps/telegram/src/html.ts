/**
 * telegram-html-v1 is an explicit format. `text` stays plain.
 * Deploy the Telegram worker before the Price worker.
 * Roll the Price worker back before the Telegram worker.
 * Do not roll back the rotated webhook secret: the previous secret is gone.
 * A missing or invalid format is never parsed as HTML.
 */
export const TELEGRAM_HTML_V1 = "telegram-html-v1";

const ANCHOR = /^<a href="https:\/\/www\.coles\.com\.au\/product\/[A-Za-z0-9_-]{1,180}">$/;

export function telegramHtmlSafe(text: string): boolean {
  if (text.length === 0 || text.length > 3500) {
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

export function telegramPlainSafe(text: string): boolean {
  if (text.length === 0 || text.length > 3500) {
    return false;
  }
  for (const char of text) {
    const code = char.charCodeAt(0);
    if (code !== 10 && (code < 32 || code === 127)) {
      return false;
    }
  }
  return true;
}
