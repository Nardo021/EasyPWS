export type RemovalVerdict =
  | { kind: "deleted" }
  | { kind: "definite"; status: number; message: string }
  | { kind: "ambiguous"; status: number | null; auth?: true };

export type DeletePhase = "idle" | "inflight" | "locked" | "absent" | "present";

export interface DeleteView {
  phase: DeletePhase;
  message: string | null;
  confirmable: boolean;
}

interface LockState {
  phase: Exclude<DeletePhase, "idle">;
  message: string;
}

export interface DeletionBook {
  locks: Record<string, LockState>;
}

export type DeleteResult<T extends { watchlistItemId: string }> =
  | { outcome: "deleted"; message: string }
  | { outcome: "definite"; status: number; message: string }
  | { outcome: "absent"; message: string; items: T[]; auth?: true }
  | { outcome: "present"; message: string; items: T[]; auth?: true }
  | { outcome: "locked"; status: number | null; message: string; auth?: true }
  | { outcome: "ignored"; message: string };

export interface RemovalClient<T extends { watchlistItemId: string }> {
  remove(id: string): Promise<RemovalVerdict>;
  list(): Promise<T[]>;
}

export interface StartedDelete<T extends { watchlistItemId: string }> {
  started: boolean;
  result: Promise<DeleteResult<T>>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function uncertainHead(status: number | null): string {
  return status === null ? "删除结果不确定。" : `删除结果不确定（HTTP ${status}）。`;
}

export function createDeletionBook(): DeletionBook {
  return { locks: {} };
}

export function parseRemovalResponse(status: number, text: string): RemovalVerdict {
  let body: unknown;
  if (text.trim().length === 0) {
    body = undefined;
  } else {
    try {
      body = JSON.parse(text) as unknown;
    } catch {
      return { kind: "ambiguous", status };
    }
  }
  if (status >= 500) {
    return { kind: "ambiguous", status };
  }
  if (status >= 200 && status < 300) {
    if (isRecord(body) && body["ok"] === true) {
      return { kind: "deleted" };
    }
    return { kind: "ambiguous", status };
  }
  if (status >= 400 && status < 500 && isRecord(body)) {
    const message = body["message"];
    if (typeof message === "string" && message.trim().length > 0) {
      return { kind: "definite", status, message };
    }
  }
  return { kind: "ambiguous", status };
}

export function inspectDelete(book: DeletionBook, id: string): DeleteView {
  const lock = book.locks[id];
  if (!lock) {
    return { phase: "idle", message: null, confirmable: true };
  }
  return {
    phase: lock.phase,
    message: lock.message,
    confirmable: lock.phase === "present",
  };
}

export function beginDelete(book: DeletionBook, id: string): boolean {
  const lock = book.locks[id];
  if (lock && lock.phase !== "present") {
    return false;
  }
  book.locks[id] = { phase: "inflight", message: "正在删除…" };
  return true;
}

export async function finishDelete<T extends { watchlistItemId: string }>(
  book: DeletionBook,
  id: string,
  verdict: RemovalVerdict,
  list: () => Promise<T[]>,
): Promise<DeleteResult<T>> {
  switch (verdict.kind) {
    case "deleted":
      delete book.locks[id];
      return { outcome: "deleted", message: "已删除。" };
    case "definite":
      delete book.locks[id];
      return { outcome: "definite", status: verdict.status, message: verdict.message };
    case "ambiguous": {
      const head = uncertainHead(verdict.status);
      book.locks[id] = { phase: "locked", message: `${head}正在核对收藏，请不要重复删除。` };
      let items: T[];
      try {
        items = await list();
      } catch {
        const message = `${head}收藏没有核对上，请不要重复删除。`;
        book.locks[id] = { phase: "locked", message };
        return verdict.auth
          ? { outcome: "locked", status: verdict.status, message, auth: true }
          : { outcome: "locked", status: verdict.status, message };
      }
      if (!items.some((item) => item.watchlistItemId === id)) {
        const message = `${head}收藏里已经没有这件商品。`;
        book.locks[id] = { phase: "absent", message };
        return verdict.auth
          ? { outcome: "absent", message, items, auth: true }
          : { outcome: "absent", message, items };
      }
      const message = `${head}这件商品还在收藏里。需要重新确认后才会删除。`;
      book.locks[id] = { phase: "present", message };
      return verdict.auth
        ? { outcome: "present", message, items, auth: true }
        : { outcome: "present", message, items };
    }
    default: {
      const unreachable: never = verdict;
      return unreachable;
    }
  }
}

export function startDelete<T extends { watchlistItemId: string }>(
  book: DeletionBook,
  client: RemovalClient<T>,
  id: string,
): StartedDelete<T> {
  if (!beginDelete(book, id)) {
    const view = inspectDelete(book, id);
    return {
      started: false,
      result: Promise.resolve({ outcome: "ignored", message: view.message ?? "删除已经在处理。" }),
    };
  }
  return {
    started: true,
    result: (async () => {
      let verdict: RemovalVerdict;
      try {
        verdict = await client.remove(id);
      } catch {
        verdict = { kind: "ambiguous", status: null };
      }
      return finishDelete(book, id, verdict, () => client.list());
    })(),
  };
}

export async function runDelete<T extends { watchlistItemId: string }>(
  book: DeletionBook,
  client: RemovalClient<T>,
  id: string,
): Promise<DeleteResult<T>> {
  return (await startDelete(book, client, id)).result;
}
