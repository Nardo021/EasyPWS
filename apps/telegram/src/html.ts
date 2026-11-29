const SAFE_HTML = /^(?:[^<>]|<\/?b>|<a href="https:\/\/www\.coles\.com\.au\/product\/[A-Za-z0-9_-]{1,180}">|<\/a>)*$/;

export function telegramHtmlSafe(text: string): boolean {
  return text.length > 0 && text.length <= 3500 && SAFE_HTML.test(text);
}
