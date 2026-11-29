import { parseRemovalResponse, type RemovalVerdict } from "./deletion";

const API_BASE = (process.env.NEXT_PUBLIC_API_URL ?? "").replace(/\/$/, "");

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

async function api<T>(path: string, init: RequestInit = {}): Promise<T> {
  const token = getStoredToken();
  const response = await fetch(`${API_BASE}/api/v1${path}`, {
    ...init,
    headers: {
      "Content-Type": "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(init.headers ?? {}),
    },
  });
  if (!response.ok) {
    if (response.status === 401) {
      throw new Error("未授权。请保存访问令牌后再试。");
    }
    const text = await response.text();
    try {
      const json = JSON.parse(text) as { message?: string };
      throw new Error(json.message || "服务没有返回结果。");
    } catch (err) {
      if (err instanceof SyntaxError) {
        throw new Error("服务没有返回结果。", { cause: err });
      }
      if (err instanceof Error && err.message !== text) {
        throw err;
      }
      throw new Error(text || `HTTP ${response.status}`, { cause: err });
    }
  }
  const body = await response.text();
  try {
    return JSON.parse(body) as T;
  } catch (err) {
    throw new Error("服务没有返回结果。", { cause: err });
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
      const token = getStoredToken();
      const response = await fetch(`${API_BASE}/api/v1/watchlists/items/${id}`, {
        method: "DELETE",
        headers: {
          "Content-Type": "application/json",
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
      });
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
