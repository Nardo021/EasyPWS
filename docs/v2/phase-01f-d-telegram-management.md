# EasyPWS V2 — Phase 1F-D owner-only Telegram management

**Status:** LOCAL_SOURCE / NOT_DEPLOYED  
**Date:** 2026-11-29 (Australia/Sydney)  
**Baseline main:** `2c9e9832010f4e5195dc64bb424c09333ca71811`  
**Branch:** `easypws-v2/phase-01f-d-telegram-management`

## What this phase does

The owner can prepare changes to the private watchlist and alert consent from the existing Telegram webhook. The commands are `/add`, `/remove`, `/target`, `/pause`, `/resume`, `/refresh`, `/alerts on`, `/alerts off`, `/status`, `/confirm`, and `/cancel`. `/start` and `/help` list them. `/status` and `/alerts` without an argument only read stored state.

Every mutation returns a preview and an opaque confirmation token. Nothing is written, and no provider request is made, until `/confirm` or the matching confirmation button. `/cancel` and the cancellation button drop a pending preview. Text confirmation works without the inline keyboard. A button never commits a mutation by itself. Search replies do not add a shortcut parsed from provider text. Only `/add` accepts a Coles product URL; the other product commands require a numeric SKU.

The price Worker remains the authority. `.query()` stays read-only. `prepare`, `confirm`, `cancel`, and `status` are separate methods on the existing private `PriceQuery` entrypoint. Telegram still has no price database and no Omkar key. The price Worker still reaches `AlertDelivery` through `TELEGRAM_ALERTS`. There is no public management route, generic SQL, store selector, or arbitrary recipient.

## Confirmation

Migration `0006_management_intents.sql` adds one table. It stores a SHA-256 digest of a 128-bit random token, the validated operation, a digest of the normalized payload, store 4166, the expected product id and revision or their absence, the expected consent epoch for alert changes, and a five-minute expiry. The raw token, the private message, and the Telegram owner id are not stored.

Confirm and cancel compete for one conditional update. The winner is consumed before side effects. A second confirm, an expired token, or a changed token does not run again. If a write is ambiguous, the reply tells the owner to inspect the current watchlist, alerts and daily count; it does not claim that nothing changed. The operation is not retried. Pending intents are inserted only while fewer than eight unexpired previews exist. Expired or finished rows, and claimed or unknown intents abandoned for 15 minutes, are retained only long enough that an old token cannot become valid again. Active claimed work is not pruned, and an abandoned claim is not executed again.

Add is insert-only. An existing SKU is not updated, and finding it before confirmation makes no provider request. Remove is bound to the product id and revision. One successful revision compare marks the transaction; queued alerts, observations and alert events are removed only behind that mark. Transition rows and already claimed or sent deliveries stay. A stale revision does not clean a newer item. Pause, resume, and target changes use the same revision guard, and the target compare is NULL-safe. The same state does not bump the revision or the consent epoch. Resume does not refresh. Refresh and add use one live details request, never a cached query row. The quota day is the confirmation time; source age and the observation timestamp use the time after the provider responds. They reject fixture data, the wrong SKU or store, an unusable or non-finite price, and source evidence older than 24 hours before writing. An invalid price is not replaced with zero. Unknown source freshness stays unknown. A genuine refresh can enqueue the existing scheduled alert. It does not send a test message. Enabling alerts is forward-only. Disabling them suppresses queued alerts and does not recall a claimed delivery. The preview itself makes no provider request. A confirmed add or refresh consumes one uncached attempt, and a failure is not refunded.

Confirmed add and refresh share the existing five uncached Telegram attempts per Sydney day with `/search` and `/price`. Failures and ambiguous attempts stay counted. Cache hits still use none. The monitor's 15 recorded attempts and web manual requests are unchanged.

## R2 execution fence

Claim stores `execution_deadline` as `claimed_at` plus 15 minutes. Sweep still terminalizes a claimed or unfinished unknown intent at that same threshold. Add, refresh, remove, target, pause, resume and alert consent each recheck that exact claimed intent inside the business transaction. A closed or expired claim does not admit a new provider request and does not write. A reservation that was already issued stays reserved: it is not retried and it is not refunded. An already claimed notification is not recalled.

For add and refresh, the observation keeps the provider response time. Source age is assessed again at the write. A source already older than 24 hours is rejected, and a source that crosses 24 hours before the write is rejected as well. The reply says when the source time is within 24 hours, already past 24 hours, or unknown. Freshness stays unknown unless a later phase confirms it. The five-minute future skew remains unknown rather than stale.

## R3 admission clock

The execution deadline is compared with the database clock at statement execution, in UTC with fractional seconds. The comparison is strict: the exact deadline rejects the operation. A Worker timestamp captured before the statement cannot extend it. Claim, cancel, sweep, the business fence, and management admission all use that same clock. Production leaves `management_clock` empty, so SQLite's own UTC now is the authority. Tests may store one internal row. RPC input cannot set it.

A confirmed add or refresh admits its provider attempt in the reservation insert. That insert requires the exact intent digest, the expected operation, claimed status, a still-open database deadline, the existing request identity, and the shared five-attempt Sydney-day allowance. A closed intent is not reported as quota exhaustion. A `changes` value other than 0 or 1 stays ambiguous. The inserted reservation is the admission point and stays charged. A later read can still refuse the provider call; that read and the external HTTP request are not one transaction. An admitted attempt is not retried or refunded. Search and price keep the previous reservation statement when no management intent is involved.

`/add` accepts a numeric SKU or one Coles URL. The URL must be HTTPS, the host must be exactly `www.coles.com.au` or `coles.com.au`, and it cannot carry credentials, a non-default port, a query string or a fragment. The path yields only the numeric SKU. The URL is not fetched. Telegram and the price Worker use this same grammar. The wider product-id reader used for provider payloads is unchanged. The stored intent operation must match the payload operation.

## Callbacks

Inline confirmation is implemented locally. Callback data is at most 64 bytes, and the sender, private chat, and message must match the owner. The update receipt is claimed before the RPC. `answerCallbackQuery` is one attempt and is not retried. The result message keeps the existing one-send rule.

`apps/telegram/src/setup.mjs` still subscribes only to `allowed_updates: ["message"]`. Production will not receive `callback_query` updates until a separately authorized release changes that subscription. This phase does not call `setWebhook`, `setMyCommands`, or any live Telegram method.

## What this phase does not do

It does not deploy either Worker, apply migration 0006 to production D1, change Access, DNS, Cron, or secrets, register the webhook, or close Issue #10. It does not send a real Telegram message or call Omkar. It does not reconcile `enabled=1`, `epoch=6`. A natural price-alert delivery remains unverified. Phase 0 and the provider gate remain PARTIAL. Phases 2A and 2B are not included.
