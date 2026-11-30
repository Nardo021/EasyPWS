"use client";

import { useEffect, useMemo, useRef, useState, useTransition } from "react";
import {
  clearStoredToken,
  easypwsApi,
  failureKind,
  getStoredToken,
  maskToken,
  setStoredToken,
  type PricePoint,
  type SearchResult,
  type WatchlistItem,
} from "../lib/api";
import { createDeletionBook, inspectDelete, startDelete, type DeletePhase } from "../lib/deletion";
import { PriceChart } from "../components/PriceChart";

function titled(name: string, brand?: string, size?: string): string {
  const lower = name.toLocaleLowerCase();
  const extra = (value?: string) => (value && !lower.includes(value.toLocaleLowerCase()) ? value : "");
  return [extra(brand), name, extra(size)].filter((part) => part.length > 0).join(" ");
}

function recordedAt(iso: string): string {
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
  }).format(new Date());
  const month = String(Number(pick("month")));
  const day = String(Number(pick("day")));
  const dateText = pick("year") === nowYear
    ? `${month}月${day}日`
    : `${pick("year")}年${month}月${day}日`;
  return `${dateText} ${pick("hour").padStart(2, "0")}:${pick("minute").padStart(2, "0")}`;
}

function uncertainResult(err: unknown): boolean {
  if (failureKind(err) === "network") {
    return true;
  }
  if (!(err instanceof Error)) {
    return true;
  }
  return err instanceof TypeError
    || err instanceof SyntaxError
    || err.message === "服务没有返回结果。"
    || err.message.startsWith("HTTP ");
}

export default function HomePage() {
  const [tokenInput, setTokenInput] = useState("");
  const [savedToken, setSavedToken] = useState("");
  const [showToken, setShowToken] = useState(false);
  const [url, setUrl] = useState("");
  const [target, setTarget] = useState("");
  const [query, setQuery] = useState("");
  const [searchResults, setSearchResults] = useState<SearchResult[]>([]);
  const [items, setItems] = useState<WatchlistItem[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [info, setInfo] = useState<string | null>(null);
  const [banner, setBanner] = useState<string | null>(null);
  const [localMode, setLocalMode] = useState(false);
  const [searched, setSearched] = useState(false);
  const [selected, setSelected] = useState<string | null>(null);
  const [points, setPoints] = useState<PricePoint[]>([]);
  const [targetDrafts, setTargetDrafts] = useState<Record<string, string>>({});
  const [pending, startTransition] = useTransition();
  const [alertsEnabled, setAlertsEnabled] = useState(false);
  const [alertsReady, setAlertsReady] = useState(false);
  const [alertAck, setAlertAck] = useState(false);
  const [pendingDelete, setPendingDelete] = useState<WatchlistItem | null>(null);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [deletePhase, setDeletePhase] = useState<DeletePhase>("idle");
  const [connection, setConnection] = useState<"network" | "auth" | null>(null);
  const [historyNote, setHistoryNote] = useState<string | null>(null);
  const deletionRef = useRef(createDeletionBook());
  const pendingDeleteId = useRef<string | null>(null);
  const selectedRef = useRef<string | null>(null);
  selectedRef.current = selected;

  function note(err: unknown) {
    const kind = failureKind(err);
    if (kind === "network" || kind === "auth") {
      setConnection(kind);
    }
  }

  const selectedItem = useMemo(
    () => items.find((i) => i.listingId === selected) ?? null,
    [items, selected],
  );

  function applyItems(nextItems: WatchlistItem[]) {
    setItems(nextItems);
    setTargetDrafts((prev) => {
      const next = { ...prev };
      for (const item of nextItems) {
        if (next[item.watchlistItemId] === undefined) {
          next[item.watchlistItemId] =
            item.targetPrice !== undefined ? String(item.targetPrice) : "";
        }
      }
      return next;
    });
    if (!selected && nextItems[0]) {
      setSelected(nextItems[0].listingId);
    }
  }

  function refreshList() {
    startTransition(async () => {
      setError(null);
      try {
        const data = await easypwsApi.listWatchlist();
        applyItems(data.items);
        if (!localMode) {
          const me = await easypwsApi.me();
          setInfo(`已登录 ${me.email}`);
        }
      } catch (err) {
        note(err);
        setError(err instanceof Error ? err.message : String(err));
      }
    });
  }

  useEffect(() => {
    const existing = getStoredToken();
    setSavedToken(existing);
    setTokenInput(existing);
    let cancelled = false;
    void (async () => {
      try {
        const me = await easypwsApi.me();
        if (cancelled) {
          return;
        }
        if (me.mode === "local" || me.mode === "private") {
          setConnection(null);
          setLocalMode(true);
          setBanner(me.storeName ?? null);
          if (me.mode === "private") {
            setInfo(`已通过 Cloudflare Access 登录 ${me.email}`);
          }
          const data = await easypwsApi.listWatchlist();
          if (!cancelled) {
            applyItems(data.items);
          }
          try {
            const alerts = await easypwsApi.telegramAlerts();
            if (!cancelled) {
              setAlertsEnabled(alerts.enabled);
              setAlertsReady(true);
            }
          } catch {
            // The watchlist stays usable when the alert preference cannot be read.
          }
          return;
        }
        if (!existing) {
          return;
        }
        const data = await easypwsApi.listWatchlist();
        if (!cancelled) {
          applyItems(data.items);
          setInfo(`已登录 ${me.email}`);
        }
      } catch (err) {
        if (cancelled) {
          return;
        }
        const kind = failureKind(err);
        if (kind === "network" || kind === "auth") {
          setConnection(kind);
          return;
        }
        if (!existing) {
          return;
        }
        setError(err instanceof Error ? err.message : String(err));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (!selected) {
      return;
    }
    startTransition(async () => {
      setHistoryNote(null);
      try {
        const hist = await easypwsApi.history(selected);
        setPoints(hist.points);
      } catch (err) {
        setPoints([]);
        const kind = failureKind(err);
        if (kind === "network" || kind === "auth") {
          setConnection(kind);
        }
        setHistoryNote(kind === "auth"
          ? "价格记录没有载入。登录已失效，不会自动重试。"
          : "价格记录没有载入。不会自动重试。");
      }
    });
  }, [selected]);

  return (
    <main>
      <header className="top">
        <h1 className="brand">EasyPWS</h1>
        <p className="tagline">看价格、优惠和历史。</p>
      </header>

      {connection === "network" ? (
        <div className="row">
          <p className="error">网络没有连上。可以重新加载。不会自动重试。</p>
          <button type="button" className="secondary" onClick={() => window.location.reload()}>重新加载</button>
        </div>
      ) : null}
      {connection === "auth" ? (
        <div className="row">
          <p className="error">登录已失效。可以重新登录。不会自动重试。</p>
          <button type="button" className="secondary" onClick={() => window.location.assign(`${window.location.origin}/`)}>重新登录</button>
        </div>
      ) : null}
      {banner ? <p className="meta">{banner}</p> : null}
      {pending ? <p className="meta">正在处理…</p> : null}
      {localMode ? null : (
      <>
      <section className="row">
        <input
          type={showToken ? "text" : "password"}
          placeholder="访问令牌"
          value={tokenInput}
          onChange={(e) => setTokenInput(e.target.value)}
          autoComplete="off"
        />
        <button
          type="button"
          className="secondary"
          onClick={() => setShowToken((v) => !v)}
        >
          {showToken ? "隐藏" : "显示"}
        </button>
        <button
          type="button"
          className="secondary"
          onClick={() => {
            const next = tokenInput.trim();
            setStoredToken(next);
            setSavedToken(next);
            setInfo(next ? `已保存 ${maskToken(next)}` : "已清除 Token");
            if (next) {
              refreshList();
            } else {
              setItems([]);
            }
          }}
        >
          保存
        </button>
        <button
          type="button"
          className="danger"
          onClick={() => {
            clearStoredToken();
            setTokenInput("");
            setSavedToken("");
            setItems([]);
            setInfo("已清除本地 Token");
          }}
        >
          清除
        </button>
      </section>
      {savedToken ? (
        <p className="meta">当前 Token：{maskToken(savedToken)}</p>
      ) : (
        <p className="meta">还没有访问令牌。</p>
      )}
      </>
      )}
      {info ? <p className="meta">{info}</p> : null}

      {localMode && alertsReady ? (
        <section className="panel">
          <h2 className="section-title">提醒</h2>
          <p className="meta">关闭后，尚未领取的提醒会停掉。已经领取的仍可能发出。已发出的不能撤回。开启后只发送之后的降价，不补发。</p>
          <p className="meta">当前：{alertsEnabled ? "已开启" : "已关闭"}</p>
          {alertsEnabled ? null : (
            <label className="meta" style={{ display: "flex", gap: "0.5rem", alignItems: "flex-start" }}>
              <input
                className="check"
                type="checkbox"
                checked={alertAck}
                onChange={(event) => setAlertAck(event.target.checked)}
              />
              <span>我知道这不是官方核验价，只接收之后的提醒。</span>
            </label>
          )}
          <div className="row" style={{ marginTop: "0.75rem" }}>
            {alertsEnabled ? (
              <button
                type="button"
                className="secondary"
                disabled={pending}
                onClick={() => {
                  startTransition(async () => {
                    setError(null);
                    try {
                      const next = await easypwsApi.setTelegramAlerts(false);
                      setAlertsEnabled(next.enabled);
                      setAlertAck(false);
                    } catch (err) {
                      note(err);
                      setError(err instanceof Error ? err.message : String(err));
                    }
                  });
                }}
              >
                关闭提醒
              </button>
            ) : (
              <button
                type="button"
                disabled={pending || !alertAck}
                onClick={() => {
                  startTransition(async () => {
                    setError(null);
                    try {
                      const next = await easypwsApi.setTelegramAlerts(true, true);
                      setAlertsEnabled(next.enabled);
                    } catch (err) {
                      note(err);
                      setError(err instanceof Error ? err.message : String(err));
                    }
                  });
                }}
              >
                开启提醒
              </button>
            )}
          </div>
        </section>
      ) : null}

      <section className="panel">
        <h2 className="section-title">搜索</h2>
        <div className="row">
          <input
            placeholder="商品、品牌"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
          <button
            type="button"
            disabled={pending || query.trim().length < 2}
            onClick={() => {
              startTransition(async () => {
                setError(null);
                try {
                  const data = await easypwsApi.search(query.trim());
                  setSearched(true);
                  setSearchResults(data.items);
                } catch (err) {
                  setSearchResults([]);
                  note(err);
                  setError(err instanceof Error ? err.message : String(err));
                }
              });
            }}
          >
            搜索
          </button>
        </div>
        {searchResults.length > 0 ? (
          <div className="search-list">
            {searchResults.map((r) => (
              <div key={r.retailerProductId} className="search-item">
                <div>
                  <strong>
                    {titled(r.name, r.brand, r.size)}
                  </strong>
                  <div className="price-line">
                    <span className="price">
                      {r.currentPrice !== undefined ? `$${r.currentPrice.toFixed(2)}` : "—"}
                    </span>
                    {r.regularPrice !== undefined && r.currentPrice !== undefined && r.regularPrice > r.currentPrice ? (
                      <span className="was">原价 ${r.regularPrice.toFixed(2)}</span>
                    ) : null}
                    <a href={r.productUrl} target="_blank" rel="noreferrer">查看商品</a>
                  </div>
                </div>
                <button
                  type="button"
                  className="secondary"
                  onClick={() => {
                    setUrl(r.productUrl);
                    startTransition(async () => {
                      setError(null);
                      try {
                        await easypwsApi.importProduct(r.productUrl);
                        refreshList();
                        setInfo(`已加入监控：${r.name}`);
                      } catch (err) {
                        note(err);
                        setError(
                          err instanceof Error ? err.message : String(err),
                        );
                      }
                    });
                  }}
                >
                  加入
                </button>
              </div>
            ))}
          </div>
        ) : searched ? (
          <p className="meta">没有匹配的商品。</p>
        ) : null}
      </section>

      <section className="panel">
        <h2 className="section-title">用链接添加</h2>
        <div className="row">
          <input
            placeholder="Coles 商品链接"
            value={url}
            onChange={(e) => setUrl(e.target.value)}
          />
          <input
            placeholder="目标价（可选）"
            value={target}
            onChange={(e) => setTarget(e.target.value)}
            style={{ maxWidth: 140 }}
          />
          <button
            type="button"
            disabled={pending || !url.trim()}
            onClick={() => {
              startTransition(async () => {
                setError(null);
                try {
                  const targetPrice = target ? Number(target) : undefined;
                  await easypwsApi.importProduct(
                    url.trim(),
                    Number.isFinite(targetPrice) ? targetPrice : undefined,
                  );
                  setUrl("");
                  refreshList();
                } catch (err) {
                  note(err);
                  setError(err instanceof Error ? err.message : String(err));
                }
              });
            }}
          >
            加入收藏
          </button>
        </div>
        {error ? <p className="error">{error}</p> : null}
      </section>

      <section className="panel">
        <h2 className="section-title">收藏</h2>
        {items.length === 0 ? (
          <p className="meta">
            {localMode
              ? "还没有收藏。可以搜索，或粘贴商品链接。"
              : "还没有收藏。先保存访问令牌。"}
          </p>
        ) : (
          items.map((item) => (
            <article key={item.watchlistItemId} className="item">
              <div>
                <h3>
                  <button
                    type="button"
                    className="text"
                    onClick={() => setSelected(item.listingId)}
                  >
                    {titled(item.productName, item.brand, item.size)}
                  </button>
                </h3>
                <p className="price-line">
                  <span className="price">
                    {item.currentPrice !== undefined ? `$${item.currentPrice.toFixed(2)}` : "—"}
                  </span>
                  {item.regularPrice !== undefined && item.currentPrice !== undefined && item.regularPrice > item.currentPrice ? (
                    <span className="was">原价 ${item.regularPrice.toFixed(2)}</span>
                  ) : null}
                  {item.discountPercentage !== undefined ? (
                    <span className="save">-{item.discountPercentage}%</span>
                  ) : null}
                </p>
                <p className="meta">
                  {item.monitoringStatus === "active" ? "监控中" : "已暂停"}
                  {item.availabilityLabel ? ` · ${item.availabilityLabel}` : ""}
                  {item.historicalLow !== undefined ? ` · 最低 $${item.historicalLow.toFixed(2)}` : ""}
                  {item.targetPrice !== undefined ? ` · 目标 $${item.targetPrice.toFixed(2)}` : ""}
                  <br />
                  {item.lastCheckedAt ? `记录于 ${recordedAt(item.lastCheckedAt)}` : "尚未记录"}
                  {item.alerts?.[0] ? ` · ${item.alerts[0]}` : ""}
                </p>
                <a href={item.productUrl} target="_blank" rel="noreferrer">查看商品</a>
                <div className="row target-row">
                  <input
                    placeholder="目标价"
                    value={targetDrafts[item.watchlistItemId] ?? ""}
                    onChange={(e) =>
                      setTargetDrafts((prev) => ({
                        ...prev,
                        [item.watchlistItemId]: e.target.value,
                      }))
                    }
                  />
                  <button
                    type="button"
                    className="secondary"
                    onClick={() => {
                      const value = Number(targetDrafts[item.watchlistItemId]);
                      if (!Number.isFinite(value)) {
                        setError("目标价必须是数字");
                        return;
                      }
                      startTransition(async () => {
                        setError(null);
                        try {
                          await easypwsApi.setTarget(item.watchlistItemId, value);
                          refreshList();
                        } catch (err) {
                          note(err);
                          setError(uncertainResult(err)
                            ? "设置结果不确定。请先查看收藏，不要重复设置。"
                            : err instanceof Error ? err.message : "设置没有完成。");
                        }
                      });
                    }}
                  >
                    设置目标价
                  </button>
                </div>
              </div>
              <div className="actions">
                  <button
                    type="button"
                    className="secondary"
                    onClick={() =>
                      startTransition(async () => {
                        setError(null);
                        try {
                          await easypwsApi.refresh(item.watchlistItemId);
                          const data = await easypwsApi.listWatchlist();
                          applyItems(data.items);
                          setInfo(localMode ? "已刷新报告价" : "已排队刷新");
                        } catch (err) {
                          note(err);
                          setError(
                            err instanceof Error ? err.message : String(err),
                          );
                        }
                      })
                    }
                  >
                    刷新
                  </button>
                  <button
                    type="button"
                    className="secondary"
                    onClick={() =>
                      startTransition(async () => {
                        setError(null);
                        try {
                          await easypwsApi.setStatus(
                            item.watchlistItemId,
                            item.monitoringStatus === "active"
                              ? "paused"
                              : "active",
                          );
                          refreshList();
                        } catch (err) {
                          note(err);
                          setError(uncertainResult(err)
                            ? "状态结果不确定。请先查看收藏，不要重复操作。"
                            : err instanceof Error ? err.message : "状态没有更新。");
                        }
                      })
                    }
                  >
                    {item.monitoringStatus === "active" ? "暂停" : "恢复"}
                  </button>
                  <button
                    type="button"
                    className="danger"
                    onClick={() => {
                      const view = inspectDelete(deletionRef.current, item.watchlistItemId);
                      pendingDeleteId.current = item.watchlistItemId;
                      setPendingDelete(item);
                      setDeletePhase(view.phase);
                      setDeleteError(view.phase === "idle" || view.phase === "inflight" ? null : view.message);
                    }}
                  >
                    删除
                  </button>
                </div>
            </article>
          ))
        )}
      </section>

      {selectedItem ? (
        <section className="panel">
          <h2 className="section-title">{titled(selectedItem.productName, selectedItem.brand, selectedItem.size)}</h2>
          <p className="meta">价格记录。横轴是记录时间，不是价格源的新鲜度。</p>
          {historyNote ? <p className="meta">{historyNote}</p> : <PriceChart points={points} />}
        </section>
      ) : null}

      {pendingDelete ? (
        <section className="dialog" role="dialog" aria-labelledby="delete-title">
          <h2 id="delete-title">删除 {titled(pendingDelete.productName, pendingDelete.brand, pendingDelete.size)}</h2>
          {pendingDelete.sku ? <p className="meta">SKU {pendingDelete.sku}</p> : null}
          <p>会删除价格历史和这个商品的提醒事件。价格变化记录仍保留。尚未领取的排队提醒会停掉。已经领取的仍可能发出，已发出的不能撤回。</p>
          {deletePhase === "inflight" ? <p className="meta">正在删除…</p> : null}
          {deleteError ? <p className="error">{deleteError}</p> : null}
          <div className="dialog-actions">
            <button type="button" className="secondary" onClick={() => {
              pendingDeleteId.current = null;
              setPendingDelete(null);
              setDeleteError(null);
            }}>取消</button>
            <button
              type="button"
              className="danger"
              disabled={deletePhase === "inflight" || deletePhase === "locked" || deletePhase === "absent"}
              onClick={() => {
                const target = pendingDelete;
                if (!target) {
                  return;
                }
                const itemId = target.watchlistItemId;
                const listingId = target.listingId;
                const started = startDelete(deletionRef.current, {
                  remove: (id) => easypwsApi.remove(id),
                  list: async () => (await easypwsApi.listWatchlist()).items,
                }, itemId);
                if (!started.started) {
                  const view = inspectDelete(deletionRef.current, itemId);
                  setDeletePhase(view.phase);
                  setDeleteError(view.message);
                  return;
                }
                setDeletePhase("inflight");
                setDeleteError(null);
                setInfo(null);
                void started.result.then((result) => {
                  const open = pendingDeleteId.current === itemId;
                  if ("status" in result && result.status === 401) {
                    setConnection("auth");
                  }
                  if (result.outcome === "locked" && result.status === null) {
                    setConnection("network");
                  }
                  switch (result.outcome) {
                    case "ignored":
                      return;
                    case "deleted":
                      if (selectedRef.current === listingId) {
                        setSelected(null);
                        setPoints([]);
                      }
                      if (open) {
                        pendingDeleteId.current = null;
                        setPendingDelete(null);
                        setDeleteError(null);
                      }
                      setDeletePhase("idle");
                      setInfo(result.message);
                      void easypwsApi.listWatchlist()
                        .then((data) => applyItems(data.items))
                        .catch(() => undefined);
                      return;
                    case "absent":
                      applyItems(result.items);
                      if (selectedRef.current === listingId) {
                        setSelected(null);
                        setPoints([]);
                      }
                      if (open) {
                        setDeletePhase("absent");
                        setDeleteError(result.message);
                        setInfo(null);
                      } else {
                        setError(result.message);
                      }
                      return;
                    case "present":
                      applyItems(result.items);
                      if (open) {
                        setDeletePhase("present");
                        setDeleteError(result.message);
                        setInfo(null);
                      } else {
                        setError(result.message);
                      }
                      return;
                    case "locked":
                      if (open) {
                        setDeletePhase("locked");
                        setDeleteError(result.message);
                        setInfo(null);
                      } else {
                        setError(result.message);
                      }
                      return;
                    case "definite":
                      if (open) {
                        setDeletePhase("idle");
                        setDeleteError(result.message);
                        setInfo(null);
                      } else {
                        setError(result.message);
                      }
                      void easypwsApi.listWatchlist()
                        .then((data) => applyItems(data.items))
                        .catch(() => undefined);
                      return;
                    default: {
                      const unreachable: never = result;
                      return unreachable;
                    }
                  }
                });
              }}
            >
              确认删除
            </button>
          </div>
        </section>
      ) : null}

      <p className="note">金额为澳元。价格是第三方报告价，不是 Coles 官方核验价。</p>
    </main>
  );
}
