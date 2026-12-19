# Connecting the gateway to RapidRoomz Core (Laravel)

This gateway is a **drop-in replacement** for the Laravel `supplier-engine/ratehawk` service in
[`ePorichoy/rapidroomz-ecosystem`](https://github.com/ePorichoy/rapidroomz-ecosystem). Core keeps
using its existing `App\Services\Suppliers\StandaloneRateHawkApiAdapter` and
`InternalSupplierApiClient`; nothing in Laravel changes. Only Core's environment is pointed at this
gateway.

Laravel Core stays the OTA (customer accounts, selling price, checkout, Stripe, booking records,
refunds, Finance/Taxora). The gateway owns supplier NET, provider hashes, the provider booking
lifecycle and supplier evidence.

Contract sources this gateway mirrors (ecosystem paths):

| Concern | Laravel source | Gateway |
| --- | --- | --- |
| Request signing, verification, ack | `supplier-engine/ratehawk/.../HmacSignatureService.php`, `VerifyInternalHmacMiddleware.php` | `src/security/signing.js`, `src/http/middleware.js` |
| Core-side signing (incl. `idempotency-key` line) | `app/Services/Suppliers/Internal/CoreInternalHmacService.php` | `canonicalRequest({ idempotencyKey })` |
| Routes, scopes, response shapes | `InternalSupplierGatewayController.php`, `routes/api.php` | `src/http/routes.js`, `src/http/contract.js` |
| Commit validation + idempotency ledger | `RateHawkBookingLifecycleService.php`, `InternalIdempotencyService.php` | `src/services/bookingService.js` (`internal_idempotency_keys`, `commitment_authorizations`) |
| Events to Core | `OutboxDeliveryService.php` → Core `CoreSupplierEventInboxController` | `src/services/outboxService.js` |

## 1. Configure both sides

Generate secrets once (`npm run keys:generate -- sandbox`) and keep them in the secret store.

| Core `.env` | Gateway env | Notes |
| --- | --- | --- |
| `USE_STANDALONE_RATEHAWK_ADAPTER=true` | — | Routes RateHawk through the internal API |
| `RATEHAWK_INTERNAL_API_ORIGIN=http://127.0.0.1:8001` | `HTTP_HOST=127.0.0.1`, `HTTP_PORT=8001` | Core's default origin is `http://127.0.0.1:8001` |
| `RATEHAWK_INTERNAL_API_SOCKET=/run/…/gateway.sock` (optional) | `HTTP_SOCKET_PATH=/run/…/gateway.sock` | Unix-socket transport (recommended on the VPS) |
| `RATEHAWK_ENV=sandbox` | `INTERNAL_API_ENVIRONMENT=sandbox` | Sent as `X-Internal-Environment`; mismatch ⇒ 403 `ENVIRONMENT_MISMATCH` |
| `RATEHAWK_SUPPLIER_ACCOUNT=default` | `RATEHAWK_SUPPLIER_ACCOUNT=default` | Commitment scope check |
| `INTERNAL_API_RATEHAWK_KEY_ID=core_to_ratehawk_v1` | `INTERNAL_API_CORE_KEY_ID=core_to_ratehawk_v1` | Core → gateway key |
| `INTERNAL_API_RATEHAWK_SECRET=<s1>` | `INTERNAL_API_CORE_SECRET=<s1>` | Raw string secret (no base64 decoding) |
| `INTERNAL_API_RATEHAWK_INBOUND_KEY_ID=ratehawk_to_core_v1` | `INTERNAL_API_OUTBOUND_KEY_ID=ratehawk_to_core_v1` | Gateway → Core events key |
| `INTERNAL_API_RATEHAWK_INBOUND_SECRET=<s2>` | `INTERNAL_API_OUTBOUND_SECRET=<s2>` | |
| (Core's own internal origin) | `CORE_INTERNAL_API_ORIGIN`, `CORE_INTERNAL_ALLOWED_ORIGINS`, optional `CORE_INTERNAL_API_SOCKET` | Events go to `{origin}/internal/v1/events/supplier` |

Key rotation: add `INTERNAL_API_CORE_NEXT_KEY_ID` / `INTERNAL_API_CORE_NEXT_SECRET` on the gateway,
switch Core to the new key, then promote it and remove the old one. A key with
`INTERNAL_API_CORE_KEY_STATUS=revoked|disabled` is rejected with `KEY_REVOKED_OR_DISABLED`.

## 2. Wire format

Request headers (Core → gateway): `X-Internal-Key-Id`, `X-Internal-Timestamp`, `X-Internal-Nonce`,
`X-Internal-Sender` (`core`), `X-Internal-Recipient` (`ratehawk`), `X-Internal-Environment`,
`X-Internal-Contract-Version` (`v1`), `X-Internal-Signature`, optional `X-Correlation-ID`.

```
canonical = METHOD\n/path\nquery\nsha256hex(raw body)\ntimestamp\nnonce\nkeyId\nsender\nrecipient\nenvironment\nversion[\nidempotency-key:<key>]
signature = hex(HMAC-SHA256(rawSecret, canonical))
```

Every response — success and handled errors — carries `X-Internal-Ack-Signature`:

```
ack = hex(HMAC-SHA256(rawSecret, "ack|<ts>|<nonce>|<http status>|sha256hex(response body)|ratehawk|core"))
```

Core treats a response without a valid ack as `INVALID_INTERNAL_ACK_SIGNATURE` (reconciliation
required), so the gateway serializes each JSON body once and signs exactly those bytes. Requests
rejected by the HMAC middleware carry no ack, as in Laravel.

Envelope: success is a flat `{"status":"ok","schema_version":"v1", ...}`; errors are
`{"status":"error","error_code":"…","message":"…","schema_version":"v1"}`.

Golden vectors produced by the PHP classes are in `tests/fixtures/laravel-hmac-vectors.json`; the unit
tests check the JS implementation against them. Regenerate with:

```bash
php scripts/golden/generate-laravel-hmac-vectors.php /path/to/rapidroomz-ecosystem > tests/fixtures/laravel-hmac-vectors.json
```

## 3. Flow as Core drives it

1. **Search**: `POST /search/hotels` (`hids`) or `/search/region` returns flat `offers[]` in Laravel's
   offer shape. SERP offers are previews (`quote_token_id: null`).
2. **Hotel page**: `POST /hotels/availability` with `{checkin_date, checkout_date, residency, rooms, hid}`.
   One HP call. Each offer has `quote_token_id`, integer `net_amount_minor`, `occupancy_snapshot`,
   `taxes_snapshot`, `cancellation_policies` and `extensions.book_hash` (`h-…`).
3. **Prebook**: `POST /offers/prebook` `{quote_token_id, price_increase_percent}` returns `status`
   `prebook_ok | price_changed | conditions_changed` with a replacement `offer` whose
   `extensions.book_hash` starts with `p-` (Core requires this). Failures follow Laravel's mapping:
   504 `TRANSPORT_TIMEOUT`, 502 `TRANSPORT_EXCEPTION`, 401 `AUTHENTICATION_FAILURE`, 410
   `PROVIDER_RATE_EXPIRED`, 422 `PROVIDER_INVALID_PARAMETERS`, 502 `PROVIDER_UNAVAILABLE`.
4. **Commit**: `POST /bookings/commit` with `idempotency_key`, `core_correlation_id` (Core's
   `ATT-…`), `quote_token_id`, `guest_details` (rooms/guests plus Core's merged context and optional
   `partner_order_id`, `user_ip`, `language`), `commitment_authorization` and, for certification,
   `certification_context`.
   - Validation errors: 422 `VALIDATION_ERROR` (not recorded in the ledger).
   - Ledger: same key with a different body ⇒ 409 `IDEMPOTENCY_PAYLOAD_CONFLICT`; concurrent ⇒ 409
     `OPERATION_IN_PROGRESS`; completed ⇒ the current attempt is returned again.
   - Commitment checks: `QUOTE_NOT_FOUND`, `COMMITMENT_QUOTE_MISMATCH`, `COMMITMENT_SCOPE_MISMATCH`,
     `COMMITMENT_EXPIRED`, `COMMITMENT_AMOUNT_MISMATCH`, `UNSUPPORTED_COMMERCIAL_CURRENCY_OR_AMOUNT`,
     `COMMITMENT_TYPE_NOT_ALLOWED`, `CERT_COMMITMENT_UNAUTHORIZED`, `COMMITMENT_ALREADY_CONSUMED`.
   - Form + finish then run inline (≤ `COMMIT_INLINE_BUDGET_MS`) and the response is
     `{status:"ok", attempt:{state:"in_flight", …}}`. Core treats `in_flight` as accepted and polls.
5. **Status**: `POST /bookings/status` with `attempt_reference`, or `core_correlation_id` +
   `partner_order_id`. In-flight attempts get one inline ETG status poll. `attempt.state` reaches
   `supplier_confirmed`, `definitively_rejected` or `reconciliation_required`. `attempt.evidence`
   holds `finish_response`, `first_status_response`, `terminal_status_response` and
   `latest_status_response` for Core's certification validator.
6. **Events**: every contract-state change is pushed to Core as `ratehawk.attempt.<state>` with
   Laravel's envelope (`event_id`, `schema_version`, `supplier_code`, `supplier_account`,
   `environment`, `standalone_attempt_reference`, `core_correlation_id`, `state_version`,
   `occurred_at`, `payload`). An event counts as delivered only on 2xx **with a valid Core ack**. A
   409 `EVENT_PAYLOAD_CONFLICT` dead-letters it; other failures retry with `min(3600, 15·2ⁿ)` s
   backoff and the same `event_id`.
7. **After booking**: `bookings/terminal-evidence`, `bookings/retrieve` (`{retrieval}`),
   `bookings/cancel`, `bookings/reconcile`, `bookings/recovery-evidence`, `financial/evidence`.

## 4. Switching over from the Laravel service

1. Finish or reconcile in-flight attempts in the Laravel service; its attempt rows are not migrated.
2. Deploy the gateway with the env above and run migrations. Check it with
   `node scripts/sign-request.js GET /internal/v1/health`.
3. Stop the Laravel `supplier-engine/ratehawk` service and point Core's
   `RATEHAWK_INTERNAL_API_ORIGIN` / `RATEHAWK_INTERNAL_API_SOCKET` at the gateway.
4. Run Core's sandbox journey (search → HP → prebook → commit → status → events) and compare it with
   an earlier Laravel run before retiring the old service.

Orders made by the Laravel service stay retrievable through `bookings/retrieve`, because both use the
same ETG account.
