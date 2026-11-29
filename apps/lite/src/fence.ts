import type { Env } from "./catalogue.js";

/**
 * Deadline checks use this expression inside the statement that enforces them.
 * Production leaves management_clock empty, so SQLite evaluates UTC now when
 * the statement runs. A test may store one internal row. RPC input never writes it.
 * The text is UTC with fractional seconds, and the comparison is strict.
 */
export const DB_NOW_SQL =
  "COALESCE((SELECT now FROM management_clock WHERE id = 1), strftime('%Y-%m-%dT%H:%M:%fZ','now'))";

export function dbNowPlus(modifier: "+5 minutes" | "+15 minutes" | "-15 minutes" | "-7 days"): string {
  return `strftime('%Y-%m-%dT%H:%M:%fZ', ${DB_NOW_SQL}, '${modifier}')`;
}

/** A claimed management intent may write only while this exact claim is still open. */
export interface ManagementFence {
  tokenDigest: string;
  operation: string;
}

export function openManagementFence(
  env: Env,
  fence: ManagementFence,
  marker: string,
): D1PreparedStatement {
  return env.DB.prepare(
    `INSERT INTO commit_tokens (token)
     SELECT ?
     WHERE EXISTS (
       SELECT 1 FROM telegram_management_intents
       WHERE token_digest = ?
         AND operation = ?
         AND status = 'claimed'
         AND execution_deadline > ${DB_NOW_SQL}
     )`,
  ).bind(marker, fence.tokenDigest, fence.operation);
}

export function closeManagementFence(env: Env, marker: string): D1PreparedStatement {
  return env.DB.prepare("DELETE FROM commit_tokens WHERE token = ?").bind(marker);
}

export async function managementFenceOpen(env: Env, fence: ManagementFence): Promise<boolean> {
  const row = await env.DB.prepare(
    `SELECT 1 AS ok FROM telegram_management_intents
     WHERE token_digest = ?
       AND operation = ?
       AND status = 'claimed'
       AND execution_deadline > ${DB_NOW_SQL}`,
  ).bind(fence.tokenDigest, fence.operation).first<{ ok: number }>();
  return row?.ok === 1;
}

/** Internal test clock. Production callers omit it; this does not accept an RPC time. */
export async function setAuthoritativeClock(env: Env, now: string): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO management_clock (id, now) VALUES (1, ?)
     ON CONFLICT(id) DO UPDATE SET now = excluded.now`,
  ).bind(now).run();
}
