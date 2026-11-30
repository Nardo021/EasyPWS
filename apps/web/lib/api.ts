import { parseRemovalResponse, type RemovalVerdict } from "./deletion";

const API_BASE = (process.env.NEXT_PUBLIC_API_URL ?? "").replace(/\/$/, "");

export type ApiProblem = "network" | "auth" | "http";

export class ApiFailure extends Error {
  readonly kind: ApiProblem;
  readonly status: number | null;

  constructor(kind: ApiProblem, message: string, status: number | null, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "ApiFailure";
    this.kind = kind;
    this.status = status;
  }
}

const NETWORK_MESSAGE = "网络没有连上。可以重新加载。不会自动重试。";
const AUTH_MESSAGE = "登录已失效。可以重新登录。不会自动重试。";
const BODY_MESSAGE = "响应没有读完。可以重新加载。不会自动重试。";

function httpFallback(status: number): string {
  return `服务没有返回结果（HTTP ${status}）。不会自动重试。`;
}

function accessUrl(url: string): boolean {
  const value = url.toLowerCase();
  return value.includes("cloudflareaccess") || value.includes("/cdn-cgi/access");
}

export function failureKind(err: unknown): "network" | "auth" | "other" {
  if (!(err instanceof ApiFailure)) {
    return "other";
  }
  switch (err.kind) {
    case "network":
      return "network";
    case "auth":
      return "auth";
    case "http":
      return "other";
    default: {
      const unreachable: never = err.kind;
      return unreachable;
    }
  }
}

export function classifyPrivateResponse(response: Pick<Response, "status" | "redirected" | "url">): "auth" | "http" {
  if (response.status === 401 || response.status === 403) {
    return "auth";
  }
  if (accessUrl(response.url)) {
    return "auth";
  }
  return "http";
}

export function visibleFailure(err: unknown): string {
  if (err instanceof ApiFailure && err.kind === "http" && err.status !== null && !err.message.includes(`HTTP ${err.status}`)) {
    return `${err.message}（HTTP ${err.status}）`;
  }
  return err instanceof Error ? err.message : String(err);
}

export function initialFailure(err: unknown):
  | { kind: "network"; message: string }
  | { kind: "auth"; message: string }
  | { kind: "http"; message: string } {
  const kind = failureKind(err);
  if (kind === "network" || kind === "auth") {
    return { kind, message: err instanceof Error ? err.message : String(err) };
  }
  return { kind: "http", message: visibleFailure(err) };
}

export function historyFailureNote(err: unknown): string {
  const shown = initialFailure(err);
  if (shown.kind === "auth") {
    return "价格记录没有载入。登录已失效，不会自动重试。";
  }
  if (shown.kind === "http" && err instanceof ApiFailure && err.status !== null) {
    return `价格记录没有载入（HTTP ${err.status}）。不会自动重试。`;
  }
  if (shown.kind === "network" && err instanceof ApiFailure && err.status !== null) {
    return "价格记录没有读完。不会自动重试。";
  }
  return "价格记录没有载入。不会自动重试。";
}

function headerRecord(headers: HeadersInit | undefined): Record<string, string> {
  const record: Record<string, string> = {};
  if (!headers) {
    return record;
  }
  new Headers(headers).forEach((value, key) => {
    record[key] = value;
  });
  return record;
}

export function privateFetch(input: string, token: string, init: RequestInit = {}): Promise<Response> {
  return fetch(input, {
    ...init,
    cache: "no-store",
    headers: {
      ...headerRecord(init.headers),
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
  });
}

export function getStoredToken(): string {
  if (typeof window === "undefined") {
    return "";
  }
  return window.localStorage.getItem("easypws_token") ?? "";
}

export function setStoredToken(token: string): void {
  window.localStorage.setItem("easypws_token", token);
}

export function clearStoredToken(): void {
  window.localStorage.removeItem("easypws_token");
}

export function maskToken(token: string): string {
  if (!token) {
    return "";
  }
  if (token.length <= 12) {
    return "••••••••";
  }
  return `${token.slice(0, 8)}…${token.slice(-4)}`;
}

async function readPrivate(path: string, init: RequestInit = {}): Promise<Response> {
  try {
    return await privateFetch(`${API_BASE}/api/v1${path}`, getStoredToken(), init);
  } catch (err) {
    throw new ApiFailure("network", NETWORK_MESSAGE, null, { cause: err });
  }
}

async function readBody(response: Response): Promise<string> {
  try {
    return await response.text();
  } catch (err) {
    if (classifyPrivateResponse(response) === "auth") {
      throw new ApiFailure("auth", AUTH_MESSAGE, response.status, { cause: err });
    }
    throw new ApiFailure("network", BODY_MESSAGE, response.status, { cause: err });
  }
}

function serverMessage(text: string): string | null {
  try {
    const body = JSON.parse(text) as { message?: unknown };
    return typeof body.message === "string" && body.message.trim().length > 0 ? body.message : null;
  } catch {
    return null;
  }
}

async function api<T>(path: string, init: RequestInit = {}): Promise<T> {
  const response = await readPrivate(path, init);
  const text = await readBody(response);
  if (classifyPrivateResponse(response) === "auth") {
    throw new ApiFailure("auth", AUTH_MESSAGE, response.status);
  }
  if (!response.ok) {
    throw new ApiFailure("http", serverMessage(text) ?? httpFallback(response.status), response.status);
  }
  try {
    return JSON.parse(text) as T;
  } catch (err) {
    throw new ApiFailure("http", httpFallback(response.status), response.status, { cause: err });
  }
}

export interface WatchlistItem {
  watchlistItemId: string;
  listingId: string;
  productName: string;
  brand?: string;
  size?: string;
  sku?: string;
  retailer: string;
  productUrl: string;
  currentPrice?: number;
  regularPrice?: number;
  discountPercentage?: number;
  historicalLow?: number;
  inStock: boolean;
  promotionType: string;
  monitoringStatus: string;
  targetPrice?: number;
  lastCheckedAt?: string;
  imageUrl?: string;
  sourceLabel?: string;
  storeId?: string;
  storeName?: string;
  priceNote?: string;
  availabilityLabel?: string;
  notificationEligible?: false;
  alertCount?: number;
  alerts?: string[];
}

export interface LocalSession {
  email: string;
  scopes: string[];
  mode?: "local" | "private";
  sourceLabel?: string;
  storeId?: string;
  storeName?: string;
  priceNote?: string;
  liveApi?: boolean;
}

export interface PricePoint {
  observedAt: string;
  price: number;
  regularPrice?: number;
  promotionType: string;
}

export interface SearchResult {
  retailerProductId: string;
  name: string;
  brand?: string;
  size?: string;
  productUrl: string;
  currentPrice?: number;
  regularPrice?: number;
  imageUrl?: string;
}

export const easypwsApi = {
  me: () => api<LocalSession>("/auth/me"),
  listWatchlist: () => api<{ items: WatchlistItem[] }>("/watchlists/items"),
  importProduct: (url: string, targetPrice?: number) =>
    api("/products/import", {
      method: "POST",
      body: JSON.stringify({ url, targetPrice }),
    }),
  search: (q: string) =>
    api<{ items: SearchResult[] }>(
      `/products/search?q=${encodeURIComponent(q)}`,
    ),
  setStatus: (id: string, status: "active" | "paused") =>
    api(`/watchlists/items/${id}/status`, {
      method: "PATCH",
      body: JSON.stringify({ status }),
    }),
  remove: async (id: string): Promise<RemovalVerdict> => {
    let response: Response;
    try {
      response = await readPrivate(`/watchlists/items/${id}`, { method: "DELETE" });
    } catch (err) {
      return { kind: "ambiguous", status: err instanceof ApiFailure ? err.status : null };
    }
    let text: string;
    try {
      text = await response.text();
    } catch {
      return classifyPrivateResponse(response) === "auth"
        ? { kind: "ambiguous", status: response.status, auth: true }
        : { kind: "ambiguous", status: response.status };
    }
    const verdict = parseRemovalResponse(response.status, text);
    if (verdict.kind === "ambiguous" && classifyPrivateResponse(response) === "auth") {
      return { ...verdict, auth: true };
    }
    return verdict;
  },
  refresh: (id: string) =>
    api(`/watchlists/items/${id}/refresh`, { method: "POST" }),
  setTarget: (id: string, targetPrice: number) =>
    api(`/watchlists/items/${id}/target-price`, {
      method: "PATCH",
      body: JSON.stringify({ targetPrice }),
    }),
  history: (listingId: string) =>
    api<{ points: PricePoint[]; summary: WatchlistItem }>(
      `/prices/listings/${listingId}/history`,
    ),
  telegramAlerts: () => api<{ enabled: boolean }>("/notifications/telegram"),
  setTelegramAlerts: (enabled: boolean, acknowledged = false) =>
    api<{ enabled: boolean }>("/notifications/telegram", {
      method: "POST",
      body: JSON.stringify({ enabled, acknowledged }),
    }),
};
