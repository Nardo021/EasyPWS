import type { Env } from "./catalogue.js";

/** A claimed management intent may write only while this exact claim is still open. */
export interface ManagementFence {
  tokenDigest: string;
  operation: string;
  now: string;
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
         AND execution_deadline > ?
     )`,
  ).bind(marker, fence.tokenDigest, fence.operation, fence.now);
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
       AND execution_deadline > ?`,
  ).bind(fence.tokenDigest, fence.operation, fence.now).first<{ ok: number }>();
  return row?.ok === 1;
}
