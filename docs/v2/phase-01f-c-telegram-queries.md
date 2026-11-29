# EasyPWS V2 — Phase 1F-C owner-only Telegram read-only queries

**Status:** PHASE_1F_C_PRODUCTION_ACCEPTED / OWNER_SMOKE_PASS  
**Development record:** 2026-11-28 (Australia/Sydney), baseline main `7e0b15e9006111a01ad5d370fedf2c413100816d`, branch `easypws-v2/phase-01f-c-telegram-queries`  
**Production source:** `2c9e9832010f4e5195dc64bb424c09333ca71811`  
**Owner smoke:** 2026-11-29 01:52 Australia/Sydney

## What this phase does

The owner can ask the existing private Telegram webhook for a read-only price or watchlist reply. The commands are `/search`, `/price`, `/watchlist`, `/history`, and `/deals`. `/start` and `/help` list them in Chinese. `/search` and `/price` may query the provider once. They do not refresh or modify stored watchlist records, a target price, or alert consent. `/watchlist` and `/deals` reject any argument before the RPC, and the price boundary rejects that input again.

Search accepts 2–80 characters and shows at most five results. Price and history accept one numeric SKU. Watchlist, history, and deals show at most eight stored rows. Replies use AUD, the SKU, store 4166, a Sydney retrieval time, the source label, and a canonical `https://www.coles.com.au/product/<sku>` link when the SKU is numeric. Prices are described as third-party API reports, not independently verified Coles prices.

Telegram calls a named private `PriceQuery` entrypoint on the price Worker through the `PRICE_QUERY` service binding. The price Worker still calls `AlertDelivery` through `TELEGRAM_ALERTS`. There is no public query route. Telegram does not receive the Omkar key and does not bind the price database. The price Worker does not receive the bot token.

An update is claimed before the query RPC. Each claimed update gets one reply attempt. The request key is the SHA-256 of `easypws-query:<operation>:<update id>`. The raw private message and the owner id are not stored in the price database.

## Identity, quota, and cache

Search and price reuse `searchReported`, `detailsReported`, and the existing `provider_calls` ledger. The store is fixed at 4166. Fixture mode is rejected before any identity or cache work. A valid live request then claims `telegram_query_identities` with one conditional insert. The stored value is a digest of the operation and normalized argument, not the raw text. `changes = 1` is a new identity. `changes = 0` with the same digest is a replay, including after cache expiry or a Sydney-day rollover, and does not call the provider or present cached text as a new current price. A different digest or operation is rejected. Any other `changes` value, a missing row after `changes = 0`, or a database error fails closed. This claim happens before the cache is read and before any outbound request.

Only a newly claimed identity continues. A valid cache hit returns the stored payload and does not insert a counted reservation. An uncached request uses the existing conditional reservation: the row is written only when that request key is new and the Sydney day still has fewer than five rows. Cache hits therefore consume zero provider attempts. The maximum remains five counted Telegram provider attempts per Australia/Sydney day. Failed, rejected, and ambiguous attempts stay reserved. A quota denial also leaves the identity, so replaying that key on a later day does not reserve a new attempt.

The request clock selects the quota day and the identity timestamp. The retrieval time is the wall clock after the provider response is read. The cache `stored_at` is the wall clock when the row is written. Cache pruning uses that same write clock. Those three are not interchangeable. A cache read captures one assessment instant. The row is usable only when `retrievedAt` and `stored_at` are valid UTC, `retrievedAt` is at or before `stored_at`, `stored_at` is at or before the assessment, and both ages are at most 10 minutes. An age equal to 10 minutes is still inside. One millisecond past it is not. The local cache clock does not reuse the upstream five-minute source skew. A future or inconsistent row is a miss and still goes through the existing quota gate. Source timestamp, source age, and freshness come from the existing evidence contract, reassessed at reply time: a source older than 24 hours at that instant is stale and is labeled historical; a missing, invalid, or future source timestamp stays unknown and is not described as fresh. A current source age is not itself freshness. A source that crosses 24 hours while the local row is still inside 10 minutes does not keep an unqualified within-24-hours label. The 10-minute cache TTL is local retention, not upstream freshness. Malformed payloads are rejected. A cached SKU must be numeric, the price must be finite and nonnegative, and the payload must stay within the existing bounds. Expired cache is not shown as a current price. If the daily allowance is exhausted, an expired entry is reported as stale and the old amount is omitted. A quote for a store other than 4166 is rejected and is not cached.

`/history` labels the row as a stored third-party report for store 4166 and calls each observation a record time. It does not invent a source timestamp that the history table does not have.

This allowance is not a global provider quota. The automatic monitor still records at most 15 attempts per Sydney day. Web manual requests are unchanged and do not use this reservation table.

## Stored queries

`/watchlist`, `/history`, and `/deals` read the price database and do not call the provider or write business rows. History is only for a SKU already watched at store 4166. Deals are rows whose stored current price and regular price are both present and whose current price is lower. That is a recorded discount, not an official Coles special.

## Production acceptance

Accepted 2026-11-29 as `PHASE_1F_C_PRODUCTION_ACCEPTED / OWNER_SMOKE_PASS`. Production source is `2c9e9832010f4e5195dc64bb424c09333ca71811`, the squash merge of reviewed PR #13. Main CI [46151403707](https://github.com/Nardo021/EasyPWS/actions/runs/46151403707) passed all four Ubuntu and Windows jobs. Price Worker `f3fc11bd-9b69-4635-aa86-6ee68ae8ea70` and Telegram Worker `c598f766-2d26-4624-a8c7-fe3273741654` each receive 100% of traffic. Price D1 has migrations 0001–0005. Telegram D1 has migrations 0001–0003.

The owner reported seven successful replies at 2026-11-29 01:52 Australia/Sydney: help, watchlist, history, deals, search, a repeated search, and price. That list is the owner's report of message contents. The price database does not store the private message text. The independently verified ledger deltas at that smoke were: provider calls 11→13, with one search and one details call, both HTTP 200; query identities 0→3; reservations 0→2; cache rows 0→2; Telegram sent receipts 7→14. The cached repeat consumed zero additional provider attempts. The watched product, six observations, its revision, the monitoring attempts and the alert records were preserved. These numbers are dated acceptance evidence, not a live counter to quote later as the current database size.

## What this phase does not do

The development branch did not itself deploy, migrate production, change Access, DNS, Cron, or secrets, or send the owner smoke. Those production steps were a later authorized release. This acceptance does not close Issue #10 and does not include Phase 1F-D.

Phase 0 and the provider gate remain PARTIAL. A natural Phase 1F-B price-alert delivery remains unverified. The preference read `enabled=1`, `epoch=6` at 2026-11-28T10:26:13.120Z stays unreconciled.

## Verification in this session

Observed on 2026-11-28, Australia/Sydney, before the draft pull request:

- `pnpm install --frozen-lockfile` completed with the lockfile unchanged.
- `pnpm build`, `pnpm typecheck`, and `pnpm test` passed. Adapter tests: 48. Rules tests: 4. Telegram tests: 35. Lite tests: 17, including the local D1 quota/cache test and the two-worker RPC test. Database and services smokes passed. The later R1 correction adds identity, freshness, and command-boundary regressions; its counts are recorded with that commit rather than here.
- The first `pnpm lint` failed on one unused initializer. After that initializer was removed, `pnpm lint` passed with no problems. The full test command was not repeated after that one-line change.
- `pnpm --filter @easypws/lite run check:monitor` passed: `externalRequests 0`, `monitorUsedToday 15`. Migration `0005_telegram_queries.sql` was applied only to that local smoke database.
- `wrangler deploy --dry-run --env production --keep-vars` for the price Worker printed `easypws-telegram#AlertDelivery` and `--dry-run: exiting now`. The Telegram dry-run printed `easypws#PriceQuery` and the same exit line. Neither printed `Current Version ID`. Wrangler was 4.160.1.
- Omkar and Telegram transports were mocked. No production D1 migration, deploy, Access change, or real provider call was made.

The two-worker harness configures both service bindings and proves Telegram `POST /webhook` → `PriceQuery`, then the price Worker's scheduled handler → `AlertDelivery`. The scheduled path is the production caller. Calling `getEnv().TELEGRAM_ALERTS.deliver()` from the Node test process reads the outbound response for about five seconds and stores `unknown`; this draft does not replace that path with a public route. The existing bridge-worker test still proves `AlertDelivery` returns `sent`.

Push CI [46142865416](https://github.com/Nardo021/EasyPWS/actions/runs/46142865416) and pull-request CI [46142884593](https://github.com/Nardo021/EasyPWS/actions/runs/46142884593) at `b4815c300c6549eda4fd16d1d7a573691a9c03ac` passed `install-build-test` on Ubuntu and Windows. Both `fresh-typecheck-test` jobs failed because that job does not run the workspace build, and the Worker bundle could not resolve `@easypws/adapters/omkar` until `packages/adapters/dist` exists. The harness test now builds that package when the output is missing. A local rerun with `dist` removed passed. The follow-up commit's CI is recorded in the draft pull request after it finishes.
