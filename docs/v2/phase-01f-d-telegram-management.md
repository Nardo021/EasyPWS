# EasyPWS V2 — Phase 1F-D owner-only Telegram management

**Status:** LOCAL_SOURCE / NOT_DEPLOYED  
**Date:** 2026-11-29 (Australia/Sydney)  
**Baseline main:** `2c9e9832010f4e5195dc64bb424c09333ca71811`  
**Branch:** `easypws-v2/phase-01f-d-telegram-management`

## What this phase does

The owner can prepare changes to the private watchlist and alert consent from the existing Telegram webhook. The commands are `/add`, `/remove`, `/target`, `/pause`, `/resume`, `/refresh`, `/alerts on`, `/alerts off`, `/status`, `/confirm`, and `/cancel`. `/start` and `/help` list them. `/status` and `/alerts` without an argument only read stored state.

Every mutation returns a preview and an opaque confirmation token. Nothing is written, and no provider request is made, until `/confirm` or the matching confirmation button. `/cancel` and the cancellation button drop a pending preview. Text confirmation works without the inline keyboard. A button never commits a mutation by itself. A search result may include a button that only prepares `/add`.

The price Worker remains the authority. `.query()` stays read-only. `prepare`, `confirm`, `cancel`, and `status` are separate methods on the existing private `PriceQuery` entrypoint. Telegram still has no price database and no Omkar key. The price Worker still reaches `AlertDelivery` through `TELEGRAM_ALERTS`. There is no public management route, generic SQL, store selector, or arbitrary recipient.

## Confirmation

Migration `0006_management_intents.sql` adds one table. It stores a SHA-256 digest of a 128-bit random token, the validated operation, a digest of the normalized payload, store 4166, the expected product id and revision or their absence, the expected consent epoch for alert changes, and a five-minute expiry. The raw token, the private message, and the Telegram owner id are not stored.

Confirm and cancel compete for one conditional update. The winner is consumed before side effects. A second confirm, an expired token, or a changed token does not run again. If a write is ambiguous, the reply is unknown and the operation is not retried. Pending intents are capped, and expired or finished rows are retained only long enough that an old token cannot become valid again.

Add is insert-only. An existing SKU is not updated, and finding it before confirmation makes no provider request. Remove is bound to the product id and revision, deletes that product's saved observations and alert events, suppresses its queued alerts, and keeps transition rows. Pause, resume, and target changes use the same revision guard. The same state does not bump the revision or the consent epoch. Resume does not refresh. Refresh and add use one live details request, never a cached query row, and reject fixture data, the wrong SKU or store, an unusable quote, and source evidence older than 24 hours before writing. Unknown source freshness stays unknown. A genuine refresh can enqueue the existing scheduled alert. It does not send a test message. Enabling alerts is forward-only. Disabling them suppresses queued alerts and does not recall a claimed delivery.

Confirmed add and refresh share the existing five uncached Telegram attempts per Sydney day with `/search` and `/price`. Failures and ambiguous attempts stay counted. Cache hits still use none. The monitor's 15 recorded attempts and web manual requests are unchanged.

## Callbacks

Inline confirmation is implemented locally. Callback data is at most 64 bytes, and the sender, private chat, and message must match the owner. The update receipt is claimed before the RPC. `answerCallbackQuery` is one attempt and is not retried. The result message keeps the existing one-send rule.

`apps/telegram/src/setup.mjs` still subscribes only to `allowed_updates: ["message"]`. Production will not receive `callback_query` updates until a separately authorized release changes that subscription. This phase does not call `setWebhook`, `setMyCommands`, or any live Telegram method.

## What this phase does not do

It does not deploy either Worker, apply migration 0006 to production D1, change Access, DNS, Cron, or secrets, register the webhook, or close Issue #10. It does not send a real Telegram message or call Omkar. It does not reconcile `enabled=1`, `epoch=6`. A natural price-alert delivery remains unverified. Phase 0 and the provider gate remain PARTIAL. Phases 2A and 2B are not included.
