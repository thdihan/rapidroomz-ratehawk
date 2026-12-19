# Compatibility report: Node gateway vs `ePorichoy/rapidroomz-ecosystem`

Checked against ecosystem commit `14b877e`. The ecosystem repo was only read; nothing in it was changed.

## Status (updated)

**The gateway now implements the Laravel `supplier-engine/ratehawk` contract** so that Core's
`StandaloneRateHawkApiAdapter` can call it without code changes. Every ❌/⚠️ row in the original
findings below has been addressed:

| Area | Now |
|---|---|
| Auth headers, canonical string, raw secrets, scopes, rejection codes | Ported from `HmacSignatureService` / `VerifyInternalHmacMiddleware`; checked against PHP-generated golden vectors (`tests/fixtures/laravel-hmac-vectors.json`) |
| Response ack | `X-Internal-Ack-Signature` + `X-Internal-Correlation-Id` on every handled response |
| Envelope | Flat `status/schema_version:"v1"`; errors `{status:"error", error_code, message}` with Laravel HTTP codes |
| Offer shape | Laravel `serializeQuote` field set incl. `extensions.book_hash/match_hash` (`p-` after prebook) |
| Attempt states | Internal states mapped to Laravel names at the boundary; commit returns 200 with `in_flight` |
| Commitment | Plain object, integer amount, consumed once (`commitment_authorizations`), Laravel error codes, `isolated_certification` guard |
| Idempotency | Laravel-style ledger (`internal_idempotency_keys`) with stored status/HTTP code |
| Routes | `search/destinations` (501), `hotels/details`, `offers/validate`, `bookings/reconcile`, `financial/evidence`; HMAC-protected `health`; inline status poll; `{retrieval}`; Laravel recovery-evidence shape |
| Events | Laravel envelope pushed to Core `/internal/v1/events/supplier` with `ratehawk_to_core_v1`; delivered only on 2xx + valid Core ack; 409 dead-letters |
| Config | Env names match Core's (see `docs/laravel-integration.md`); default port 8001 = Core's default origin |

Remaining gaps / not verified:

- No live Core → gateway call has been made yet (Laravel was not run here). Do a sandbox run before
  retiring the Laravel service.
- `bookings/retrieve` `mode: "b313_historical_batch"` is not implemented (returns 422).
- `catalogue/sync` requires a `mode`; Laravel's fixture `hotels` payload is not supported.
- SERP offers carry no quote token (preview only); Core opens the hotel page before booking.
- Attempt rows created by the Laravel service are not migrated; finish or reconcile them first.

---

## Original findings (before the compatibility work)

### Summary

**The Node gateway cannot be connected to Laravel Core as it stands.**

Laravel Core already has a working client for the supplier gateway:
- `app/Services/Suppliers/StandaloneRateHawkApiAdapter.php`
- `app/Services/Suppliers/Internal/InternalSupplierApiClient.php`

It was built against the existing **Laravel** standalone service in `supplier-engine/ratehawk/`. To replace that service, the Node gateway has to speak exactly the same wire contract.

The business logic largely matches: the ETG flow, the request field names and the commitment fields. What differs is the "plumbing":
- request authentication
- response acknowledgement
- the response envelope
- the offer and attempt shapes
- the attempt state names
- the event format and how events are delivered

Each of these on its own makes every call fail in Core.

| Area | Laravel contract | Node gateway now | Result |
|---|---|---|---|
| Request auth headers | `X-Internal-Key-Id/Timestamp/Nonce/Sender/Recipient/Environment/Contract-Version/Signature` | `X-RR-Key-Id/Timestamp/Nonce/Content-SHA256/Signature` | ❌ every request 401 |
| Canonical string | 11 lines: `METHOD, path, query, sha256(body), ts, nonce, key_id, sender, recipient, env, "v1"` | 5 lines: `METHOD, path?query, ts, nonce, sha256(body)` | ❌ |
| Secret format | raw string (`INTERNAL_API_RATEHAWK_SECRET`) | base64 key in `INTERNAL_CALLER_KEYS` | ❌ |
| Response ack | **every** response must carry `X-Internal-Ack-Signature` = HMAC(`ack|ts|nonce|status|sha256(body)|ratehawk|core`) | not sent | ❌ Core marks every call `INVALID_INTERNAL_ACK_SIGNATURE` → `reconciliation_required` |
| Per-route scopes | key `core_to_ratehawk_v1` with scopes (`search.execute`, `booking.commit` …) | none | ⚠️ needed for parity |
| Response envelope | flat: `{status:"ok", schema_version:"v1", offers:[…]}` / `{status:"error", error_code, message, schema_version:"v1"}` | `{schema_version:"1", ok, data:{…}, meta}` / `error.code` | ❌ Core reads `body.offers`, `body.attempt`, `body.error_code` |
| `GET /internal/v1/health` | HMAC-protected, flat body | unauthenticated | ⚠️ |
| Offer shape | flat: `quote_token_id, currency, net_amount_minor` (int), `selling_min_minor/max_minor`, `taxes_snapshot[].included_by_supplier`, `meal_code`, `meal_verification_status`, `is_refundable`, `cancellation_policies`, `occupancy_snapshot`, `extensions.book_hash/match_hash` … | nested `net.amount_minor`, `sell_price_limits`, `taxes`, `meal{}`; hashes hidden in `_private` | ❌ `mapOfferToDto` throws "missing integer net_amount_minor" |
| Prebook replacement hash | Core **requires** `offer.extensions.book_hash` starting `p-` | hashes never exposed | ❌ every prebook becomes `INVALID_REPLACEMENT_BOOK_HASH` |
| Prebook non-success | HTTP 410/422/502/504 with `status`, `error_code` | 200 + result field | ⚠️ |
| Attempt states | `prepared, prebooked, form_pending, finish_claimed, in_flight, supplier_confirmed, definitively_rejected, reconciliation_required, cancel_requested, cancel_claimed, cancelled, cancel_uncertain` (lowercase) | `COMMIT_ACCEPTED, FORM_REQUESTED, …, CONFIRMED, REJECTED, CANCELLATION_UNKNOWN` | ❌ Core only recognises `supplier_confirmed`, `in_flight`, `cancelled`, `reconciliation_required` |
| Commit response | `200 {status:"ok", attempt:{state:"in_flight"|"supplier_confirmed"|…}}` | `202` + envelope | ❌ |
| Commitment authorization | plain object, `authorized_amount_minor` **integer**; integrity comes from the request HMAC; no inner signature | requires inner `key_id` + `signature`, and amount as a string | ❌ every commit 403 |
| Commit idempotency | replay returns the stored response and HTTP code per `(caller, account, env, op, key)` | per attempt (equivalent idea) | ✅ semantics; shape needs alignment |
| Status lookup | `{attempt_reference}` **or** `{core_correlation_id: "ATT-…", partner_order_id}` (sender must be `core`), runs one status poll | lookup only, no inline poll | ⚠️ |
| Terminal evidence | `409 ATTEMPT_NOT_TERMINAL` unless `supplier_confirmed`/`definitively_rejected`; read-only | similar | ⚠️ codes/shape |
| Retrieve | `{partner_order_id}` → `{retrieval:{…}}`; also `mode:"b313_historical_batch"` | `{partner_order_id}` only | ⚠️ |
| Cancel | `{attempt_reference, reason}` → `{attempt:{state:"cancelled"|"cancel_uncertain"}}` | async via job | ⚠️ |
| Recovery evidence | flat fields `verified_clean, standalone_attempts, idempotency_*, commitment_*` | different shape | ⚠️ certification-only |
| Catalogue projection | `{limit, after_id}` → `{projections:[{id,hid,…,rooms:[…]}], pagination:{has_more,next_after_id}}` | cursor-based different shape | ❌ |
| Missing routes | `search/destinations` (returns 501), `hotels/details`, `offers/validate`, `bookings/reconcile`, `financial/evidence` | absent | ❌ |
| Extra Node routes | — | `search/region`, `search/geo`, `reference/countries`, `events/pending|ack|replay`, `catalogue/runs` | fine (Core never calls them) |
| Events | **push** to Core `POST /internal/v1/events/supplier`, signed with key `ratehawk_to_core_v1` (sender `ratehawk`, recipient `core`, scope `events.deliver`); the event counts as delivered only on 2xx **and** a valid ack from Core | push with X-RR scheme + pull endpoints | ❌ |
| Event envelope | `{event_id, schema_version:"v1", event_type:"ratehawk.attempt.<state>", supplier_code, supplier_account, environment, standalone_attempt_reference, core_correlation_id, state_version, occurred_at, payload:{attempt_reference, partner_order_id, supplier_order_id, core_correlation_id, state, error_code}}` | `{schema_version:"1", event_type:"supplier.booking.<state>", event_version, attempt:{…}}` | ❌ Core inbox returns 422; the processor only acts on `ratehawk.attempt.supplier_confirmed` / `…definitively_rejected` |
| Transport | `http_uds`: origin `http://127.0.0.1:8001` plus a Unix socket `RATEHAWK_INTERNAL_API_SOCKET`; origin allowlist | TCP or Unix socket supported | ✅ (set `LISTEN_SOCKET`, keep the origin in Core's allowlist) |
| Request field names | `checkin_date/checkout_date, residency (lowercase), currency, hids[], rooms[{adults, children_ages}]`, `hid` or `id`, `quote_token_id`, `price_increase_percent` | accepts the same names | ✅ |
| Supplier account default | `default` | configurable | ✅ set `SUPPLIER_ACCOUNT_ALIAS=default` |
| Money | integer minor units; Core divides by the ISO scale | BigInt → number when safe | ✅ (must be emitted as a JSON integer) |

### What had to change in the Node gateway (drop-in replacement)

1. **Auth**
   - Implement the `X-Internal-*` HMAC verifier byte-for-byte as in `HmacSignatureService`, using raw string secrets.
   - Check sender/recipient/environment/contract version; reject duplicate headers; keep the 300 s window and the nonce store.
   - Add per-route scopes.
   - Add golden tests built from PHP-generated vectors.
2. **Ack**
   - Sign every response, errors included, with `X-Internal-Ack-Signature`, plus `X-Internal-Correlation-Id`.
3. **Envelope**
   - Use flat `status/schema_version:"v1"` bodies and `{status:"error", error_code, message}`.
   - Match the HTTP codes used by the Laravel controller.
4. **Offer serializer**
   - Use the exact `serializeQuote` field set.
   - Expose `extensions.book_hash/match_hash`, because Core requires the `p-` hash after prebook.
5. **States**
   - Rename the lifecycle states to the Laravel names, or map them at the boundary.
   - Commit returns `200` with the current attempt state, normally `in_flight`.
6. **Commitment**
   - Drop the inner signature requirement and accept an integer amount.
   - Store it in a consumed-commitment table, as the Laravel service does.
   - Keep the `isolated_certification` guard: sandbox only, with a `CERT-IDEM-` key.
7. **Routes**
   - Add `search/destinations` (501), `hotels/details`, `offers/validate`, `bookings/reconcile`, `financial/evidence`.
   - Make `health` HMAC-protected.
   - Use `after_id` pagination for `catalogue/projection`.
   - Run one inline poll in `bookings/status`.
8. **Events**
   - Push the Laravel envelope to `/internal/v1/events/supplier` with the `ratehawk_to_core_v1` key.
   - Mark an event delivered only on 2xx with a valid Core ack.
   - Use event types `ratehawk.attempt.<state>`.
9. **Config/env names**
   - Accept `INTERNAL_API_CORE_SECRET` / `INTERNAL_API_OUTBOUND_KEY_ID` / `INTERNAL_API_OUTBOUND_SECRET` / `CORE_INTERNAL_API_ORIGIN` / `CORE_INTERNAL_API_SOCKET`, so the same `.env` values work on both sides.

### Laravel-side settings (no code changes)

```
USE_STANDALONE_RATEHAWK_ADAPTER=true
RATEHAWK_INTERNAL_API_ORIGIN=http://127.0.0.1:8001
RATEHAWK_INTERNAL_API_SOCKET=/run/rapidroomz/supplier-gateway.sock   # or leave empty for TCP
INTERNAL_API_RATEHAWK_KEY_ID=core_to_ratehawk_v1
INTERNAL_API_RATEHAWK_SECRET=<same secret as the gateway's INTERNAL_API_CORE_SECRET>
INTERNAL_API_RATEHAWK_INBOUND_SECRET=<same secret as the gateway's INTERNAL_API_OUTBOUND_SECRET>
RATEHAWK_SUPPLIER_ACCOUNT=default
RATEHAWK_ENV=sandbox
```

### Not verified (at the time)

- No live call between Core and either gateway was made; Laravel was not run here.
- `StandaloneBookingOrchestrationService` (1,547 lines) was only partly read. It may rely on further attempt fields, for example `evidence.*` and `provider_status`; the Laravel `serializeAttempt` shape should be copied exactly to be safe.
- `docs/laravel-integration.md` and `README.md` described the X-RR scheme at the time (since updated).
