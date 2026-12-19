# RapidRoomz Supplier Gateway (RateHawk / ETG first)

A standalone, supplier-agnostic **supplier engine** built with **Node.js 22 + Express + MySQL 8**.
It implements the authenticated internal contract the RapidRoomz Laravel Core will call for hotel
supplier inventory. RateHawk (Emerging Travel Group B2B API v3) is the first adapter; other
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
        │ signed, versioned internal contract  (/internal/v1, HMAC + nonce)
        ▼
Supplier Gateway API (this repo, src/server.js) ◄──► MySQL (supplier schema only)
        │        ▲                                        ▲
        │        └── Worker (src/worker.js): form/finish/status/order-info jobs,
        │            outbox → Core event inbox, catalogue sync, housekeeping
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
- Booking: Core-signed **commitment** (exact supplier NET, account, environment, quote) is verified
  before any provider booking call; local state is committed **before** each non-idempotent HTTP call;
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
npm run keys:generate -- local      # paste DATA_ENCRYPTION_KEY (and optionally the other keys) into .env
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
npm run dev              # API on http://127.0.0.1:8090 (mock RateHawk, jobs run inline)
```

Try it:

```bash
curl -s localhost:8090/health
node scripts/sign-request.js GET /internal/v1/capabilities
node scripts/sign-request.js POST /internal/v1/hotels/availability \
  '{"checkin_date":"2026-12-31","checkout_date":"2027-01-02","residency":"GB","currency":"USD","hid":10004834,"rooms":[{"adults":2,"children_ages":[3]},{"adults":2,"children_ages":[1,5,17]}]}'
node scripts/catalogue-sync.js hotels 10004834     # ingest content (mock data is flagged non-official)
```

With no `INTERNAL_CALLER_KEYS` in `local`, request signing is bypassed (a warning is logged). Set a
key to exercise signing; `scripts/sign-request.js` signs with the first key automatically.

### Docker

```bash
cp .env.example .env    # set DATA_ENCRYPTION_KEY
docker compose up --build      # mysql + migrate + gateway (:8090) + worker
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
| Caller and commitment keys required outside `local` | yes |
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
| `node scripts/sign-request.js METHOD PATH [JSON]` | Send a signed request to the running gateway |
| `node scripts/catalogue-sync.js <region\|full\|incremental\|hotels> [hids]` | Run a catalogue sync to completion |

## Internal API

Base path `/internal/v1`, JSON only. Full schema: [`api/openapi-internal.yaml`](api/openapi-internal.yaml).

**Authentication** — every request except `/health` carries:

```
X-RR-Key-Id: core-sandbox-1
X-RR-Timestamp: 1797674400                     # unix seconds, ±300 s window
X-RR-Nonce: 3f0c...                            # single use (stored; replay ⇒ 401)
X-RR-Content-SHA256: <hex sha256 of raw body>
X-RR-Signature: hex(HMAC-SHA256(secret, "POST\n/internal/v1/search/hotels\n1797674400\n3f0c...\n<body sha256>"))
X-RR-Correlation-Id: <optional, echoed back>
```

**Envelope** — success `{schema_version, ok: true, data, meta: {correlation_id, request_id}}`;
error `{schema_version, ok: false, error: {code, message, details, provider}, meta}`.

| Method & path | Purpose |
| --- | --- |
| `GET /health` | Liveness/readiness (no auth, no secrets) |
| `GET /capabilities` | Adapter capabilities per account |
| `GET /health/details` | Secret-free config summary, job stats |
| `GET /reference/countries` | Full passport country list |
| `POST /search/hotels` | SERP by `hids` (preview, no tokens) |
| `POST /search/region` | SERP by numeric `region_id` |
| `POST /search/geo` | SERP by coordinates (capability-gated) |
| `POST /hotels/availability` | One HP → offers with opaque `quote_token_id`, room mapping, hotel policy |
| `POST /offers/prebook` | Prebook a selection (`quote_token_id`, `price_increase_percent`, `selection_key`) |
| `POST /catalogue/projection` | Cursor-paged official content for Core (`after_id`, `limit` ≤ 200) |
| `POST /catalogue/sync`, `GET /catalogue/runs[/:id]` | Queue/inspect catalogue runs |
| `POST /bookings/commit` | Commit prebooked quote (202, async) |
| `POST /bookings/status` | Attempt state + form aliases |
| `POST /bookings/retrieve` | Order info by exact `partner_order_id` |
| `POST /bookings/terminal-evidence` | Provider transaction log for a terminal attempt |
| `POST /bookings/cancel` | Cancel a confirmed attempt |
| `POST /bookings/recovery-evidence` | Record Core recovery evidence, trigger reconciliation |
| `POST /events/pending`, `/events/ack`, `/events/replay` | Pull-mode events and ops replay |

Search context (shared by search/availability):

```json
{
  "checkin_date": "2026-12-31", "checkout_date": "2027-01-02",
  "residency": "GB", "currency": "USD", "language": "en",
  "rooms": [ {"adults": 2, "children_ages": [3]}, {"adults": 2, "children_ages": [1, 5, 17]} ]
}
```

Validation: 1–30 nights, check-in ≤ 730 days ahead, 1–9 rooms, 1–6 adults and 0–4 children (ages
0–17) per room, valid ISO country and currency — rejected **before** any provider call.

## Booking lifecycle

```
COMMIT_ACCEPTED → FORM_REQUESTED (retry: new partner_order_id, ≤ MAX_FORM_ATTEMPTS)
   → FORM_READY → FINISH_DISPATCHED (durable marker committed before the call)
   → PROCESSING → CONFIRMED → (order info after ORDER_INFO_DELAY_SECONDS)
                → REJECTED (definitive provider failure)
                → RECONCILIATION_REQUIRED (cutoff reached without a final status)
CONFIRMED → CANCELLATION_REQUESTED → CANCELLED | CANCELLATION_UNKNOWN (→ reconcile via order info)
```

- ETG outcome classification per stage lives in `src/domain/etgErrors.js` (unknown codes are never
  treated as definitive).
- Each transition bumps a monotonic `version` and writes one outbox event in the same transaction.
- After a crash, `recoverOrphans()` re-creates **status** jobs for dispatched attempts — finish is
  never repeated.
- Sandbox scenarios: send `certification_context.partner_order_id_suffix` =
  `unknown_success | unknown_soldout | unknown_book_limit` (local/sandbox only).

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
  classification, state machine, request signing (golden canonical string), commitment binding,
  encryption, redaction, tax/cancellation normalization, config guards.
- Integration tests (MySQL `*_test` database, mock RateHawk): RH02/RH03/RH07/RH08/RH09/RH10/RH11,
  form-retry aliases, idempotency conflicts, commitment tampering, guest composition, residency/age
  validation, replay/tamper rejection, no hash leakage, catalogue S01–S05, outbox signed delivery
  and retry.

Integration tests truncate tables and refuse to run unless the database name ends in `_test`.
Configure with `TEST_DB_HOST/PORT/USER/PASSWORD/DATABASE/SOCKET_PATH` (falls back to `DB_*`).
Tests skip when no test database is reachable. CI (`.github/workflows/ci.yml`) runs lint, `npm audit`
and the full suite against MySQL 8.

> The mock transport (`src/providers/ratehawk/mockTransport.js`) approximates ETG sandbox behaviour
> for fault coverage. Passing tests do **not** prove sandbox behaviour — certification requires the
> real reviewer journey (see [`docs/certification-matrix.md`](docs/certification-matrix.md)).

## Connecting to the Laravel Core

Full guide with PHP snippets: **[`docs/laravel-integration.md`](docs/laravel-integration.md)**.

Summary:

1. Generate keys (`npm run keys:generate -- sandbox`); put the caller, commitment and event keys in
   both the gateway env file and Laravel's `config/supplier_gateway.php` env.
2. Point Laravel's internal supplier client at the gateway's Unix socket or loopback port, signing
   each request (canonical string above). Keep it behind a feature flag for the isolated sandbox
   account only; old orders stay on their original engine.
3. Flow: search → `hotels/availability` (once) → Core prices `net.amount_minor` once → `offers/prebook`
   at selection → Stripe manual authorization → signed commitment for the supplier NET →
   `bookings/commit` → events or `bookings/status` → capture only on `CONFIRMED`, release on `REJECTED`.
4. Provide Core's signed event inbox URL (`CORE_EVENT_INBOX_URL`) or poll `/events/pending`.
5. Sync the catalogue projection with `catalogue/projection` (`after_id` cursor).

**Before wiring:** inspect the existing `StandaloneRateHawkApiAdapter`, internal client signing and
`CoreSupplierEventProcessor`. If their header names, canonical string or payload keys differ, adapt
this gateway (`src/security/signing.js`, `src/http/routes.js`, `src/services/attemptStore.js`
serializer) to match byte-for-byte and add golden tests. Do not change Laravel's private API.

## Deployment

See [`deploy/runbooks/operations.md`](deploy/runbooks/operations.md). In short: dedicated MySQL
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
  security/          request signing, commitment, AES-GCM, redaction, canonical JSON
  services/          search, prebook, booking lifecycle, catalogue, outbox, rate limiter, stores
  jobs/              durable MySQL queue with leases + runner
  http/              routes and middleware (auth, correlation, errors)
  store/             knex db + migrations + evidence repository
api/openapi-internal.yaml
deploy/{systemd,config,runbooks}
docs/{laravel-integration.md, certification-matrix.md}
scripts/             keys, signed requests, catalogue sync
tests/{unit,integration}
```

## What is not done yet

- **No real RateHawk sandbox run yet.** The live transport is implemented but unverified: needs
  sandbox keys, the egress IP allowlisted with ETG, and the `/overview` limits.
- **No parity with the existing Laravel contract yet.** The signing scheme, envelope and field names
  here are a proposal; they must be checked against the deployed cert.8 adapter and adjusted
  (golden tests I01).
- Core-side work (pricing, consent UI, Stripe, event inbox, the views in ETG feedback items 5/6/9–12)
  is in the Laravel app and not part of this repo.
- Multiroom bookings with **different** room types (separate provider orders under one Core group)
  are not orchestrated yet; same-rate multiroom (one order with `rooms[]`) is supported.
- Optional capabilities not implemented: Content API (`/api/content/v1`), multicomplete, documents,
  financial info, provider webhooks, operations console UI.
- Open decisions (ETG/owner): negotiated booking cutoff, cancellation-penalty markup, production
  mapping vs booking keys, B2B channel certification.
- Release signing (Ed25519 manifest/ZIP) is described in the runbook but not automated.
