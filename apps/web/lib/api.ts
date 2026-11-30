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

export function classifyPrivateResponse(response: Pick<Response, "status" | "redirected" | "url"> & {
  headers: { get(name: string): string | null };
}): "auth" | "http" {
  const type = (response.headers.get("content-type") ?? "").toLowerCase();
  const url = response.url.toLowerCase();
  if (response.status === 401 || response.status === 403) {
    return "auth";
  }
  if (type.includes("text/html")) {
    return "auth";
  }
  if (response.redirected && (url.includes("cloudflareaccess") || url.includes("/cdn-cgi/access"))) {
    return "auth";
  }
  return "http";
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

async function api<T>(path: string, init: RequestInit = {}): Promise<T> {
  const response = await readPrivate(path, init);
  const text = await response.text();
  if (classifyPrivateResponse(response) === "auth") {
    throw new ApiFailure("auth", AUTH_MESSAGE, response.status);
  }
  if (!response.ok) {
    try {
      const body = JSON.parse(text) as { message?: string };
      throw new ApiFailure("http", body.message || "服务没有返回结果。", response.status);
    } catch (err) {
      if (err instanceof ApiFailure) {
        throw err;
      }
      throw new ApiFailure("http", "服务没有返回结果。", response.status, { cause: err });
    }
  }
  try {
    return JSON.parse(text) as T;
  } catch (err) {
    throw new ApiFailure("http", "服务没有返回结果。", response.status, { cause: err });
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
    try {
      const response = await readPrivate(`/watchlists/items/${id}`, { method: "DELETE" });
      return parseRemovalResponse(response.status, await response.text());
    } catch {
      return { kind: "ambiguous", status: null };
    }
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
