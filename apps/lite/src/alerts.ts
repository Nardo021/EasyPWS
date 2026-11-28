import type { AlertDeliveryResult, TelegramAlert } from "./alert-types.js";
import type { Env } from "./catalogue.js";
import { closeManagementFence, openManagementFence, type ManagementFence } from "./fence.js";

export const DISPATCH_LIMIT = 8;
const CLAIM_LEASE_MS = 60_000;
export type { AlertDeliveryResult, TelegramAlert };

interface OutboxRow {
  transition_id: string;
  product_name: string;
  store_id: string;
  previous_price: number;
  price: number;
  target_price: number | null;
  price_drop: number;
  target_crossed: number;
  observed_at: string;
  product_url: string;
}

function changes(result: { meta?: { changes?: number } } | undefined): number {
  return result?.meta?.changes ?? 0;
}

export function buildAlert(row: OutboxRow): TelegramAlert | null {
  if (row.price_drop !== 1) {
    return null;
  }
  const alert: TelegramAlert = {
    transitionId: row.transition_id,
    productName: row.product_name,
    storeId: row.store_id,
    previousPrice: row.previous_price,
    currentPrice: row.price,
    targetPrice: typeof row.target_price === "number" ? row.target_price : null,
    priceDrop: true,
    targetCrossed: row.target_crossed === 1,
    observedAt: row.observed_at,
    productUrl: row.product_url,
  };
  return alert;
}

export async function telegramAlertsEnabled(env: Env): Promise<boolean> {
  const row = await env.DB.prepare("SELECT enabled FROM owner_alert_preference WHERE id = 1")
    .first<{ enabled: number }>();
  return row?.enabled === 1;
}

export async function setTelegramAlertsAtEpoch(
  env: Env,
  enabled: boolean,
  expectedEpoch: number,
  at: string,
  fence?: ManagementFence,
): Promise<"updated" | "unchanged" | "conflict" | "ambiguous" | "fenced"> {
  const next = enabled ? 1 : 0;
  const marker = fence ? crypto.randomUUID() : null;
  const statements = [
    env.DB.prepare(
      `UPDATE owner_alert_preference
       SET enabled = ?, epoch = epoch + 1, updated_at = ?
       WHERE id = 1 AND epoch = ? AND enabled != ?${marker ? " AND EXISTS (SELECT 1 FROM commit_tokens WHERE token = ?)" : ""}`,
    ).bind(next, at, expectedEpoch, next, ...(marker ? [marker] : [])),
    env.DB.prepare(
      `UPDATE notification_outbox
       SET status = 'suppressed', updated_at = ?
       WHERE changes() = 1 AND ? = 0 AND status = 'queued'`,
    ).bind(at, next),
  ];
  if (fence && marker) {
    statements.unshift(openManagementFence(env, fence, marker));
    statements.push(closeManagementFence(env, marker));
  }
  const results = await env.DB.batch(statements);
  if (marker && results[0]?.meta?.changes !== 1) {
    return "fenced";
  }
  const writes = results[marker ? 1 : 0]?.meta?.changes;
  if (writes === 1) {
    return "updated";
  }
  if (writes !== 0) {
    return "ambiguous";
  }
  const row = await env.DB.prepare(
    "SELECT enabled, epoch FROM owner_alert_preference WHERE id = 1",
  ).first<{ enabled: number; epoch: number }>();
  if (row && row.epoch === expectedEpoch && row.enabled === next) {
    return "unchanged";
  }
  return "conflict";
}

export async function setTelegramAlerts(env: Env, enabled: boolean, at: string): Promise<void> {
  if (enabled) {
    await env.DB.prepare(
      "UPDATE owner_alert_preference SET enabled = 1, epoch = epoch + 1, updated_at = ? WHERE id = 1",
    )
      .bind(at)
      .run();
    return;
  }
  await env.DB.batch([
    env.DB.prepare(
      "UPDATE owner_alert_preference SET enabled = 0, epoch = epoch + 1, updated_at = ? WHERE id = 1",
    ).bind(at),
    env.DB.prepare(
      "UPDATE notification_outbox SET status = 'suppressed', updated_at = ? WHERE status = 'queued'",
    ).bind(at),
  ]);
}

async function preferenceOn(env: Env): Promise<boolean> {
  return telegramAlertsEnabled(env);
}

async function suppressInactive(env: Env, at: string): Promise<void> {
  await env.DB.prepare(
    `UPDATE notification_outbox
     SET status = 'suppressed', updated_at = ?
     WHERE status = 'queued' AND transition_id IN (
       SELECT t.id FROM price_transitions t
       LEFT JOIN watched_products p ON p.id = t.product_id
       WHERE p.id IS NULL OR p.monitoring_status != 'active'
     )`,
  )
    .bind(at)
    .run();
}

function leaseUntil(now: Date): string {
  return new Date(now.getTime() + CLAIM_LEASE_MS).toISOString();
}

async function reconcileAbandoned(env: Env, at: string): Promise<void> {
  await env.DB.prepare(
    `UPDATE notification_outbox
     SET status = 'unknown', claim_token = NULL, lease_until = NULL, updated_at = ?
     WHERE status = 'sending' AND (lease_until IS NULL OR lease_until < ?)`,
  )
    .bind(at, at)
    .run();
}

async function claimSending(env: Env, transitionId: string, token: string, now: Date): Promise<boolean> {
  const at = now.toISOString();
  const result = await env.DB.prepare(
    `UPDATE notification_outbox
     SET status = 'sending', claim_token = ?, lease_until = ?, updated_at = ?
     WHERE transition_id = ? AND status = 'queued'
       AND consent_epoch = (SELECT epoch FROM owner_alert_preference WHERE id = 1 AND enabled = 1)
       AND EXISTS (
         SELECT 1 FROM price_transitions t
         JOIN watched_products p ON p.id = t.product_id
         WHERE t.id = notification_outbox.transition_id AND p.monitoring_status = 'active'
       )`,
  )
    .bind(token, leaseUntil(now), at, transitionId)
    .run();
  return changes(result) === 1;
}

async function finishSending(
  env: Env,
  transitionId: string,
  token: string,
  status: string,
  at: string,
): Promise<boolean> {
  const result = await env.DB.prepare(
    `UPDATE notification_outbox
     SET status = ?, claim_token = NULL, lease_until = NULL, updated_at = ?
     WHERE transition_id = ? AND status = 'sending' AND claim_token = ?`,
  )
    .bind(status, at, transitionId, token)
    .run();
  return changes(result) === 1;
}

function deliveryStatus(result: AlertDeliveryResult): "sent" | "failed" | "unknown" | "queued" {
  switch (result.state) {
    case "sent":
      return "sent";
    case "failed":
      return "failed";
    case "unknown":
      return "unknown";
    case "unavailable":
      return result.claimed ? "unknown" : "queued";
    default: {
      const exhaustive: never = result.state;
      return exhaustive;
    }
  }
}

function parseDelivery(value: unknown): AlertDeliveryResult | null {
  if (typeof value !== "object" || value === null) {
    return null;
  }
  const record = value as { state?: unknown; claimed?: unknown };
  const state = record.state;
  if (state !== "sent" && state !== "failed" && state !== "unknown" && state !== "unavailable") {
    return null;
  }
  if (typeof record.claimed !== "boolean") {
    return null;
  }
  return { state, claimed: record.claimed };
}

async function currentEpoch(env: Env): Promise<number | null> {
  if (!(await preferenceOn(env))) {
    return null;
  }
  const row = await env.DB.prepare("SELECT epoch FROM owner_alert_preference WHERE id = 1")
    .first<{ epoch: number }>();
  return typeof row?.epoch === "number" ? row.epoch : null;
}

export async function dispatchOutbox(env: Env, now = new Date()): Promise<{ inspected: number }> {
  const at = now.toISOString();
  // A sending row whose lease has expired was abandoned. Mark it unknown and do not send it again.
  // A successful claim is the linearization point. That alert may still be sent.
  // Pause, delete, and opt-out do not recall it.
  await reconcileAbandoned(env, at);
  await env.DB.prepare(
    `UPDATE notification_outbox
     SET status = 'suppressed', updated_at = ?
     WHERE status = 'queued' AND (
       consent_epoch != (SELECT epoch FROM owner_alert_preference WHERE id = 1)
       OR (SELECT enabled FROM owner_alert_preference WHERE id = 1) != 1
     )`,
  )
    .bind(at)
    .run();
  if ((await currentEpoch(env)) === null) {
    return { inspected: 0 };
  }
  await suppressInactive(env, at);
  const binding = env.TELEGRAM_ALERTS;
  if (!binding) {
    return { inspected: 0 };
  }
  const queued = await env.DB.prepare(
    `SELECT o.transition_id, t.product_name, t.store_id, t.previous_price, t.price, t.target_price,
            t.price_drop, t.target_crossed, t.observed_at, t.product_url
     FROM notification_outbox o
     JOIN price_transitions t ON t.id = o.transition_id
     JOIN watched_products p ON p.id = t.product_id
     WHERE o.status = 'queued' AND p.monitoring_status = 'active'
       AND o.consent_epoch = (SELECT epoch FROM owner_alert_preference WHERE id = 1 AND enabled = 1)
     ORDER BY o.created_at ASC
     LIMIT ?`,
  )
    .bind(DISPATCH_LIMIT)
    .all<OutboxRow>();

  let inspected = 0;
  for (const row of queued.results) {
    inspected += 1;
    const token = crypto.randomUUID();
    const claimedAt = new Date();
    if (!(await claimSending(env, row.transition_id, token, claimedAt))) {
      continue;
    }
    const alert = buildAlert(row);
    if (!alert) {
      await finishSending(env, row.transition_id, token, "failed", claimedAt.toISOString());
      continue;
    }
    let parsed: AlertDeliveryResult | null;
    try {
      parsed = parseDelivery(await binding.deliver(alert));
    } catch {
      parsed = { state: "unknown", claimed: true };
    }
    const stamp = new Date().toISOString();
    if (parsed?.state === "unavailable" && !parsed.claimed) {
      const requeued = await env.DB.prepare(
        `UPDATE notification_outbox
         SET status = 'queued', claim_token = NULL, lease_until = NULL, updated_at = ?
         WHERE transition_id = ? AND status = 'sending' AND claim_token = ?
           AND consent_epoch = (SELECT epoch FROM owner_alert_preference WHERE id = 1 AND enabled = 1)`,
      )
        .bind(stamp, row.transition_id, token)
        .run();
      if (changes(requeued) !== 1) {
        await finishSending(env, row.transition_id, token, "suppressed", stamp);
      }
      continue;
    }
    const next = parsed ? deliveryStatus(parsed) : "unknown";
    const terminal = next === "queued" ? "unknown" : next;
    await finishSending(env, row.transition_id, token, terminal, stamp);
  }
  return { inspected };
}
