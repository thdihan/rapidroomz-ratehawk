# RapidRoomz Supplier Gateway (RateHawk / ETG first)

A standalone, supplier-agnostic **supplier engine** built with **Node.js 22 + Express + MySQL 8**.
It speaks the **exact internal contract of the Laravel `supplier-engine/ratehawk` service** in
[`ePorichoy/rapidroomz-ecosystem`](https://github.com/ePorichoy/rapidroomz-ecosystem), so Core's
existing `StandaloneRateHawkApiAdapter` can call it unchanged and the Laravel standalone service can
be retired. RateHawk (Emerging Travel Group B2B API v3) is the first adapter; other
suppliers plug in through the adapter registry.

Built from *Supplier Engine RateHawk Certification Developer Handover* (19 Dec 2026, ticket
APIR-60836), using its "TypeScript/Node.js equivalent" option, written in JavaScript (ESM) with
schema validation and exact integer money.

> **Status:** foundation + gateway-side flows for G1–G5 are implemented and covered by automated
> tests against a **local mock** of RateHawk. Nothing here has been run against the real RateHawk
> sandbox yet. This is **not** certification evidence and **not** authorization to deploy. See
> [What is not done yet](#what-is-not-done-yet).

---

## Contents

1. [Architecture](#architecture)
2. [Quick start (local)](#quick-start-local)
3. [Configuration](#configuration)
4. [Commands](#commands)
5. [Internal API](#internal-api)
6. [Booking lifecycle](#booking-lifecycle)
7. [Catalogue ingestion](#catalogue-ingestion)
8. [Testing](#testing)
9. [Connecting to the Laravel Core](#connecting-to-the-laravel-core)
10. [Deployment](#deployment)
11. [Project layout](#project-layout)
12. [What is not done yet](#what-is-not-done-yet)

---

## Architecture

```
Web (Blade) / Traveller apps (Flutter)
        │ existing public APIs
        ▼
RapidRoomz Core (Laravel) ── selling price, checkout, Stripe, bookings, Finance/Taxora
        │ StandaloneRateHawkApiAdapter → Laravel internal contract (/internal/v1, X-Internal-* HMAC + ack)
        ▼
Supplier Gateway API (this repo, src/server.js) ◄──► MySQL (supplier schema only)
        │        ▲                                        ▲
        │        └── Worker (src/worker.js): form/finish/status/order-info jobs,
        │            outbox → Core /internal/v1/events/supplier, catalogue sync, housekeeping
        ▼
RateHawk adapter (one account + environment per process)
```

What the gateway **does**: validates search context, calls RateHawk (SERP, hotel page, prebook,
booking form/finish/status, order info, cancel, content dumps), stores private offer handles
(encrypted `book_hash`), runs the durable booking state machine, ingests official content and
publishes a projection, and emits signed lifecycle events.

What it **never does** (Core owns these): compute the selling price/markup, charge or refund Stripe,
manage customer sessions, write Core's database, or expose supplier NET/hashes to travellers.

Key rules implemented from the handover:

- Exactly **one HP** per hotel open, with the complete ordered occupancy (children ages per room, never flattened).
- **Prebook once per selection**; duplicate submits replay the stored result. Same price + same terms ⇒
  `prebook_ok` (no consent UI). Price or condition changes ⇒ distinct result + consent fingerprint that
  must be echoed at commit. `price_increase_percent` above policy (default 0) is rejected.
- Money is integer minor units (BigInt) parsed from provider decimal strings — no floats.
- Residency (passport) is required, validated against the full ISO 3166-1 list, sent lowercase.
- Booking: Core's **commitment authorization** (exact supplier NET, account, environment, quote,
  authorization type) is checked and consumed once before any provider booking call; local state is committed **before** each non-idempotent HTTP call;
  finish is **never resent**; status polling until the configured cutoff, then `RECONCILIATION_REQUIRED`.
- Every provider call is recorded in `supplier_transactions` with the provider request id; request and
  response bodies are stored **encrypted** (AES-256-GCM) in `evidence_blobs`.

## Quick start (local)

Requirements: Node.js ≥ 22.12 (zstd dump support needs ≥ 22.15), MySQL 8.

```bash
git clone https://github.com/thdihan/rapidroomz-ratehawk.git
cd rapidroomz-ratehawk
npm install
cp .env.example .env
npm run keys:generate -- local      # paste DATA_ENCRYPTION_KEY (and optionally INTERNAL_API_* secrets) into .env
```

Create the database (or use `docker compose up mysql`):

```sql
CREATE DATABASE rapidroomz_supplier_local CHARACTER SET utf8mb4;
CREATE DATABASE rapidroomz_supplier_test  CHARACTER SET utf8mb4;   -- for integration tests
CREATE USER 'rr_supplier'@'localhost' IDENTIFIED BY 'devpassword';
GRANT ALL ON rapidroomz_supplier_local.* TO 'rr_supplier'@'localhost';
GRANT ALL ON rapidroomz_supplier_test.*  TO 'rr_supplier'@'localhost';
```

Set `DB_USER`, `DB_PASSWORD`, `DB_DATABASE` in `.env`. If MySQL runs on the same machine, set
`DB_SOCKET_PATH=/var/run/mysqld/mysqld.sock` (MySQL 8's default `caching_sha2_password` needs the
socket or TLS; `DB_ALLOW_PUBLIC_KEY_RETRIEVAL=true` exists for local/CI only and is refused in
sandbox/production).

```bash
npm run migrate          # create the schema (forward-only migrations)
npm run dev              # API on http://127.0.0.1:8001 (mock RateHawk, jobs run inline)
```

Try it:

```bash
curl -s localhost:8001/health
node scripts/sign-request.js GET /internal/v1/capabilities
node scripts/sign-request.js POST /internal/v1/hotels/availability \
  '{"checkin_date":"2026-12-31","checkout_date":"2027-01-02","residency":"GB","currency":"USD","hid":10004834,"rooms":[{"adults":2,"children_ages":[3]},{"adults":2,"children_ages":[1,5,17]}]}'
node scripts/catalogue-sync.js hotels 10004834     # ingest content (mock data is flagged non-official)
```

With no `INTERNAL_API_CORE_SECRET` in `local`, request signing is bypassed (a warning is logged). Set
it to exercise signing; `scripts/sign-request.js` signs exactly like Core's `InternalSupplierApiClient`
(using `INTERNAL_API_CORE_KEY_ID`/`INTERNAL_API_CORE_SECRET`) and verifies the ack signature.

### Docker

```bash
cp .env.example .env    # set DATA_ENCRYPTION_KEY
docker compose up --build      # mysql + migrate + gateway (:8001) + worker
```

## Configuration

All settings are environment variables — see [`.env.example`](.env.example) for the full annotated
list. The process binds to **one** environment and refuses inconsistent settings at startup:

| Rule | Enforced |
| --- | --- |
| `SUPPLIER_ENVIRONMENT` ∈ local, sandbox, test, production | yes |
| Mock RateHawk transport only in `local` | yes |
| `RATEHAWK_ORIGIN` must be `https://api-sandbox.ratehawk.com` for sandbox, `https://api.ratehawk.com` for test/production | yes |
| Live transport requires `RATEHAWK_KEY_ID` + `RATEHAWK_API_KEY` | yes |
| `INTERNAL_API_CORE_SECRET` required outside `local`; `INTERNAL_API_OUTBOUND_SECRET` required when `CORE_INTERNAL_API_ORIGIN` is set | yes |
| `DATA_ENCRYPTION_KEY` must be 32 bytes (base64) | yes |
| `isolated_certification` authorization type refused in production | yes |

Important knobs: `RATEHAWK_MAX_PRICE_INCREASE_PERCENT` (0), `BOOKING_CUTOFF_SECONDS` (300 — a local
policy, **not** proof of the ETG negotiated cutoff), `RATEHAWK_RPM_*` (verify with `/overview`),
`CATALOGUE_AUTOSYNC` (false until approved), `CATALOGUE_DOWNLOAD_HOSTS` (dump URL allowlist).

## Commands

| Command | Purpose |
| --- | --- |
| `npm start` / `npm run dev` | API server (`src/server.js`) |
| `npm run worker` / `npm run dev:worker` | Background worker (`src/worker.js`) |
| `npm run migrate` / `npm run migrate:status` | Database migrations |
| `npm test` | Unit + integration tests (integration needs the `*_test` DB) |
| `npm run test:unit` / `npm run test:integration` | Subsets |
| `npm run lint` | ESLint |
| `npm run keys:generate -- <env>` | Print fresh random keys for an env file |
| `node scripts/sign-request.js METHOD PATH [JSON]` | Send a Core-signed request to the running gateway, verify the ack |
| `php scripts/golden/generate-laravel-hmac-vectors.php <ecosystem path>` | Regenerate HMAC golden vectors from the Laravel classes |
| `node scripts/catalogue-sync.js <region\|full\|incremental\|hotels> [hids]` | Run a catalogue sync to completion |

## Internal API

Base path `/internal/v1`, JSON only. This is the contract of Laravel's
`InternalSupplierGatewayController` as called by Core's `StandaloneRateHawkApiAdapter`; schema in
[`api/openapi-internal.yaml`](api/openapi-internal.yaml), mapping in
[`docs/laravel-integration.md`](docs/laravel-integration.md).

**Authentication** (byte-for-byte port of Laravel `HmacSignatureService`, verified against vectors
generated by the PHP classes — `tests/fixtures/laravel-hmac-vectors.json`):

```
X-Internal-Key-Id: core_to_ratehawk_v1
X-Internal-Timestamp: 1797674400              # unix seconds, ±INTERNAL_API_TIMESTAMP_TOLERANCE (300)
X-Internal-Nonce: <32 hex>                    # single use (replay ⇒ 401 REPLAYED_NONCE)
X-Internal-Sender: core
X-Internal-Recipient: ratehawk
X-Internal-Environment: sandbox               # must equal Core's RATEHAWK_ENV
X-Internal-Contract-Version: v1
X-Internal-Signature: hex(HMAC-SHA256(secret, METHOD\n/path\nquery\nsha256(body)\nts\nnonce\nkeyId\nsender\nrecipient\nenv\nversion))
X-Correlation-ID: <optional>
```

Every response (success **and** handled error) carries `X-Internal-Ack-Signature` =
`HMAC(secret, "ack|ts|nonce|status|sha256(body)|ratehawk|core")`; Core rejects responses without a
valid ack. Auth rejections use Laravel's codes (`MISSING_HMAC_HEADERS`, `RECIPIENT_MISMATCH`,
`ENVIRONMENT_MISMATCH`, `UNKNOWN_KEY_ID`, `SENDER_IDENTITY_MISMATCH`, `TIMESTAMP_OUT_OF_WINDOW`,
`INVALID_SIGNATURE`, `REPLAYED_NONCE`, `INSUFFICIENT_SCOPE`, …).

**Envelope** — success: flat `{"status":"ok","schema_version":"v1", ...}`; error:
`{"status":"error","error_code":"…","message":"…","schema_version":"v1"}`.

| Method & path | Scope | Purpose |
| --- | --- | --- |
| `GET /health`, `GET /health/details` | health.read | Health (root `GET /health` is unauthenticated liveness) |
| `GET /capabilities`, `GET /reference/countries` | capabilities.read | Capabilities, passport countries |
| `POST /search/hotels`, `/search/region`, `/search/geo` | search.execute | SERP → flat `offers[]` (preview, `quote_token_id: null`) |
| `POST /search/destinations` | search.execute | 501 `CAPABILITY_NOT_SUPPORTED` (as Laravel) |
| `POST /hotels/availability` | search.execute | One HP → `offers[]` with `quote_token_id`, `extensions.book_hash` |
| `POST /hotels/details` | hotel.read | Hotel from the local catalogue projection |
| `POST /offers/validate` | offer.validate | Quote still valid / prebooked |
| `POST /offers/prebook` | prebook.execute | `status` prebook_ok / price_changed / conditions_changed + replacement `offer` (`extensions.book_hash` = `p-…`) |
| `POST /bookings/commit` | booking.commit | Synchronous commit: idempotency ledger, commitment checks, form + finish inline → `attempt.state` (`in_flight` …) |
| `POST /bookings/status`, `/terminal-evidence`, `/retrieve` | booking.read | `{attempt}` by `attempt_reference` or `core_correlation_id`+`partner_order_id`; `{retrieval}` |
| `POST /bookings/cancel` | booking.cancel | Cancel a confirmed attempt |
| `POST /bookings/reconcile` | reconcile.execute | Order-info reconciliation |
| `POST /bookings/recovery-evidence` | booking.recovery_read | Laravel recovery-evidence shape (`verified_clean`, …) |
| `POST /financial/evidence` | financial.read | Supplier payable / liability evidence |
| `POST /catalogue/projection`, `/catalogue/sync`, `GET /catalogue/runs[/:id]` | catalogue.sync | Content projection and runs |
| `POST /events/replay` | events.replay | Ops replay of a dead-lettered event (not granted to Core by default) |

Search context (Core sends lowercase residency and `rooms[].children_ages`):

```json
{
  "checkin_date": "2026-12-31", "checkout_date": "2027-01-02", "residency": "gb", "hid": 10004834,
  "rooms": [ {"adults": 2, "children_ages": [3]}, {"adults": 2, "children_ages": [1, 5, 17]} ]
}
```

Validation (422 `VALIDATION_ERROR`, before any provider call): 1–30 nights, check-in ≤ 730 days
ahead, 1–9 rooms, 1–6 adults and 0–4 children (ages 0–17) per room, valid ISO country and currency.

## Booking lifecycle

```
COMMIT_ACCEPTED → FORM_REQUESTED (retry: new partner_order_id, ≤ MAX_FORM_ATTEMPTS)
   → FORM_READY → FINISH_DISPATCHED (durable marker committed before the call)
   → PROCESSING → CONFIRMED → (order info after ORDER_INFO_DELAY_SECONDS)
                → REJECTED (definitive provider failure)
                → RECONCILIATION_REQUIRED (cutoff reached without a final status)
CONFIRMED → CANCELLATION_REQUESTED → CANCELLED | CANCELLATION_UNKNOWN (→ reconcile via order info)
```

Internal states are mapped to Laravel's attempt states at the API/event boundary
(`src/domain/lifecycle.js#contractState`):

| Internal | Contract (`attempt.state`, `ratehawk.attempt.<state>` events) |
| --- | --- |
| COMMIT_ACCEPTED | prepared |
| FORM_REQUESTED, FORM_READY | form_pending |
| FINISH_DISPATCHED, PROCESSING | in_flight |
| CONFIRMED | supplier_confirmed |
| REJECTED | definitively_rejected |
| RECONCILIATION_REQUIRED | reconciliation_required |
| CANCELLATION_REQUESTED / CANCELLED / CANCELLATION_UNKNOWN | cancel_requested / cancelled / cancel_uncertain |

- `bookings/commit` is synchronous like Laravel: it runs form + finish within
  `COMMIT_INLINE_BUDGET_MS` (90 s; Core waits ~130 s) and returns `in_flight`. Status polling continues
  in the worker; Core learns the outcome from `bookings/status` and pushed events. A queued safety-net
  job resumes the attempt if the request dies mid-way.
- Core's `guest_details.partner_order_id` is used for the first form call; retries use `<id>-r<n>`
  (sandbox suffix kept last). The contract always reports Core's id.
- ETG outcome classification per stage lives in `src/domain/etgErrors.js` (unknown codes are never
  treated as definitive). Finish is **never** resent; crash recovery only re-creates status jobs.
- Each transition bumps a monotonic `version`; a contract-state change writes one outbox event in the
  same transaction.
- Sandbox scenarios: end Core's `partner_order_id` with `unknown_success | unknown_soldout |
  unknown_book_limit` (local/sandbox only).

## Catalogue ingestion

`region`, `full`, `incremental` dump runs (and `hotels` for specific HIDs via `/hotel/info`):
download from an allowlisted HTTPS host with size limits and SHA-256 of the artifact → optional zstd
decompression → JSON-lines validation into `catalogue_staging` (malformed rows quarantined) →
integrity threshold → publication (upsert, new projection cursor on each change). Full runs deactivate
missing hotels only when the new generation is ≥ `CATALOGUE_FULL_PUBLISH_MIN_RATIO` of the current
active set; incremental runs never mass-deactivate. Runs are serialized per account. Mock-sourced rows
are stored with `data_source=mock`, `is_official=false` and are excluded from the projection by default.

## Testing

```bash
npm test
```

- Unit tests: money, residency, occupancy/date invariants, rg_ext matching and amenity rules, ETG
  classification, state machine, request/ack signing against **PHP golden vectors** from the Laravel
  classes (`scripts/golden/generate-laravel-hmac-vectors.php`), encryption, redaction, tax/cancellation normalization, config guards.
- Integration tests (MySQL `*_test` database, mock RateHawk), all signed exactly like Core and
  asserting a valid ack on every response: RH02/RH03/RH07/RH08/RH09/RH10/RH11, form-retry aliases,
  idempotency ledger (`IDEMPOTENCY_PAYLOAD_CONFLICT`), Laravel commitment error codes, guest
  composition, certification provenance + recovery evidence, residency/age validation, every HMAC
  rejection code, catalogue S01–S05, outbox delivery to Core (ack required, 409 dead-letter).

Integration tests truncate tables and refuse to run unless the database name ends in `_test`.
Configure with `TEST_DB_HOST/PORT/USER/PASSWORD/DATABASE/SOCKET_PATH` (falls back to `DB_*`).
Tests skip when no test database is reachable. CI (`.github/workflows/ci.yml`) runs lint, `npm audit`
and the full suite against MySQL 8.

> The mock transport (`src/providers/ratehawk/mockTransport.js`) approximates ETG sandbox behaviour
> for fault coverage. Passing tests do **not** prove sandbox behaviour — certification requires the
> real reviewer journey (see [`docs/certification-matrix.md`](docs/certification-matrix.md)).

## Connecting to the Laravel Core

Full guide: **[`docs/laravel-integration.md`](docs/laravel-integration.md)**. No Laravel code change
is needed — only Core's `.env`:

| Core `.env` (ecosystem) | Gateway `.env` (this repo) |
| --- | --- |
| `USE_STANDALONE_RATEHAWK_ADAPTER=true` | — |
| `RATEHAWK_INTERNAL_API_ORIGIN=http://127.0.0.1:8001` | `HTTP_PORT=8001` (or `HTTP_SOCKET_PATH` + Core's `RATEHAWK_INTERNAL_API_SOCKET`) |
| `RATEHAWK_ENV=sandbox` | `INTERNAL_API_ENVIRONMENT=sandbox` |
| `RATEHAWK_SUPPLIER_ACCOUNT=default` | `RATEHAWK_SUPPLIER_ACCOUNT=default` |
| `INTERNAL_API_RATEHAWK_KEY_ID` / `INTERNAL_API_RATEHAWK_SECRET` | `INTERNAL_API_CORE_KEY_ID` / `INTERNAL_API_CORE_SECRET` |
| `INTERNAL_API_RATEHAWK_INBOUND_KEY_ID` / `INTERNAL_API_RATEHAWK_INBOUND_SECRET` | `INTERNAL_API_OUTBOUND_KEY_ID` / `INTERNAL_API_OUTBOUND_SECRET` |
| Core's own internal origin | `CORE_INTERNAL_API_ORIGIN` + `CORE_INTERNAL_ALLOWED_ORIGINS` |

Switch-over from the Laravel standalone service: stop it, point the variables above at this gateway,
keep the same RateHawk account. Bookings the Laravel service made are still retrievable through
`bookings/retrieve` (same ETG account), but their attempt records stay in the old database — finish
or reconcile in-flight Laravel attempts before switching.

## Deployment

**Hostinger VPS next to Core:** step-by-step guide in
[`docs/deployment-hostinger-vps.md`](docs/deployment-hostinger-vps.md). It replaces the Laravel engine
behind Core's existing HAProxy socket (`deploy/haproxy/ratehawk-gateway.cfg`), with no Core changes.

Generic runbook: [`deploy/runbooks/operations.md`](deploy/runbooks/operations.md). In short: dedicated MySQL
schema/user (`deploy/config/mysql-setup.sql`), env file outside Git
(`deploy/config/sandbox.env.template`), systemd units for API and worker
(`deploy/systemd/*@.service`, instance = environment), private Unix socket, forward-only migrations
after backup, bounded readiness check. Production needs written ETG certification **and** explicit
owner go-live approval; nothing in this repository authorizes it.

## Project layout

```
src/
  server.js, worker.js, app.js, container.js   entry points + composition root
  config/            env contract and fail-closed guards
  domain/            money, countries, search criteria, rg_ext, lifecycle, ETG classification, errors
  providers/         adapter contract, registry
    ratehawk/        live transport, mock simulator, mapper, adapter
  security/          Laravel X-Internal-* signing + ack, AES-GCM, redaction, canonical JSON
  services/          search, prebook, booking lifecycle, catalogue, outbox, rate limiter, stores
  jobs/              durable MySQL queue with leases + runner
  http/              routes, Laravel contract serializers, middleware (HMAC auth + ack, errors)
  store/             knex db + migrations + evidence repository
api/openapi-internal.yaml
deploy/{systemd,haproxy,config,runbooks}
docs/{laravel-integration.md, deployment-hostinger-vps.md, certification-matrix.md}
scripts/             keys, signed requests, catalogue sync, golden/ (PHP vector generator)
tests/{unit,integration}
```

## What is not done yet

- **No real RateHawk sandbox run yet.** The live transport is implemented but unverified: needs
  sandbox keys, the egress IP allowlisted with ETG, and the `/overview` limits.
- **Laravel contract parity is verified by golden vectors and contract tests, not yet by a live Core
  → gateway run.** Run Core against the gateway in a sandbox before switching over. Known gaps vs the
  Laravel service: `bookings/retrieve` `b313_historical_batch` mode, the `catalogue/sync` fixture
  `hotels` payload (a `mode` is required here), and SERP quote persistence (SERP offers are previews).
  See [`docs/laravel-compatibility-report.md`](docs/laravel-compatibility-report.md).
- Core-side work (pricing, consent UI, Stripe, event inbox, the views in ETG feedback items 5/6/9–12)
  is in the Laravel app and not part of this repo.
- Multiroom bookings with **different** room types (separate provider orders under one Core group)
  are not orchestrated yet; same-rate multiroom (one order with `rooms[]`) is supported.
- Optional capabilities not implemented: Content API (`/api/content/v1`), multicomplete, documents,
  financial info, provider webhooks, operations console UI.
- Open decisions (ETG/owner): negotiated booking cutoff, cancellation-penalty markup, production
  mapping vs booking keys, B2B channel certification.
- Release signing (Ed25519 manifest/ZIP) is described in the runbook but not automated.
