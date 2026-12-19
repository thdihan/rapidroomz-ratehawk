# Connecting the Laravel Core to the Supplier Gateway

The gateway is a **private** service. Laravel Core stays the OTA: customer accounts, search
presentation, **selling price**, checkout, Stripe, booking records, refunds and Central
Finance/Taxora. The gateway owns supplier NET, provider hashes, the provider booking lifecycle and
official catalogue content. Core must never call RateHawk directly for an attempt handled by the
gateway.

> Before switching anything, follow the handover's discovery tasks: inspect
> `StandaloneRateHawkApiAdapter`, the internal client's signing scheme, `config/supplier_gateway.php`,
> `CoreSupplierEventProcessor` and the deployed cert.8 contract. If Laravel's existing scheme or
> payload names differ from this document, adapt **this gateway** (`src/security/signing.js`,
> `src/http/routes.js`, serializers) — do not mutate Laravel's private API — and capture golden
> vectors first.

## 1. Configuration in Laravel

```php
// config/supplier_gateway.php (illustrative — merge with the existing file)
return [
    'enabled'         => env('SUPPLIER_GATEWAY_NODE_ENABLED', false),   // feature flag, sandbox only first
    'base_url'        => env('SUPPLIER_GATEWAY_URL', 'http://127.0.0.1:8090'),
    'socket'          => env('SUPPLIER_GATEWAY_SOCKET'),                // e.g. /run/rapidroomz-supplier-sandbox/gateway.sock
    'key_id'          => env('SUPPLIER_GATEWAY_KEY_ID'),                // matches INTERNAL_CALLER_KEYS id
    'key_secret'      => env('SUPPLIER_GATEWAY_KEY_SECRET'),            // base64
    'commit_key_id'   => env('SUPPLIER_GATEWAY_COMMIT_KEY_ID'),         // matches COMMITMENT_SIGNING_KEYS id
    'commit_secret'   => env('SUPPLIER_GATEWAY_COMMIT_SECRET'),
    'event_key_id'    => env('SUPPLIER_GATEWAY_EVENT_KEY_ID'),          // matches CORE_EVENT_SIGNING_KEYS id
    'event_secret'    => env('SUPPLIER_GATEWAY_EVENT_SECRET'),
    'account'         => env('SUPPLIER_GATEWAY_ACCOUNT', 'ratehawk-sandbox'),
    'environment'     => env('SUPPLIER_GATEWAY_ENVIRONMENT', 'sandbox'),
    'timeout'         => 65,
];
```

## 2. Signed HTTP client (PHP)

Canonical string: `METHOD\nPATH_WITH_QUERY\nTIMESTAMP\nNONCE\nSHA256_HEX(BODY)`; signature is
hex HMAC-SHA256 with the base64-decoded secret. **Sign the exact bytes you send.**

```php
use Illuminate\Support\Facades\Http;
use Illuminate\Support\Str;

final class SupplierGatewayClient
{
    public function post(string $path, array $payload, ?string $correlationId = null): array
    {
        $cfg   = config('supplier_gateway');
        $body  = json_encode($payload, JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE | JSON_THROW_ON_ERROR);
        $ts    = (string) time();
        $nonce = (string) Str::uuid();
        $digest = hash('sha256', $body);
        $canonical = implode("\n", ['POST', $path, $ts, $nonce, $digest]);
        $sig = hash_hmac('sha256', $canonical, base64_decode($cfg['key_secret']));

        $req = Http::timeout($cfg['timeout'])->withHeaders([
            'Content-Type'        => 'application/json',
            'X-RR-Key-Id'         => $cfg['key_id'],
            'X-RR-Timestamp'      => $ts,
            'X-RR-Nonce'          => $nonce,
            'X-RR-Content-SHA256' => $digest,
            'X-RR-Signature'      => $sig,
            'X-RR-Correlation-Id' => $correlationId ?? (string) Str::uuid(),
        ]);
        if ($cfg['socket']) {
            $req = $req->withOptions(['curl' => [CURLOPT_UNIX_SOCKET_PATH => $cfg['socket']]]);
        }
        $res = $req->withBody($body, 'application/json')->post(rtrim($cfg['base_url'], '/') . $path);
        return ['status' => $res->status(), 'json' => $res->json()];
    }
}
```

Each nonce is single use (replays get HTTP 401). A retried request must be **re-signed**
(new nonce); idempotency is provided by `idempotency_key` / `selection_key`, not by the nonce.

## 3. Request mapping (customer journey)

| Customer step | Core action | Gateway call |
| --- | --- | --- |
| Destination results | Select mapped HIDs from the local projection | `POST /internal/v1/search/hotels` (`hids`, dates, `residency`, `currency`, ordered `rooms[{adults, children_ages}]`) — preview only |
| Open hotel | Preserve exact context (dates/passport/rooms) | `POST /internal/v1/hotels/availability` — exactly once per open; returns `offers[].quote_token_id` |
| Price display | **Core** applies `CentralizedPricingEngine` once to `net.amount_minor` + `sell_price_limits` | — (gateway never computes selling price) |
| Select rate | Immediately, once per selection | `POST /internal/v1/offers/prebook` with `quote_token_id`, `price_increase_percent: 0`, a stable `selection_key` |
| Checkout | `prebook_ok` → no checkbox/modal. `price_changed`/`conditions_changed` → show exact old/new + deltas, require one-time consent, keep `consent_fingerprint` | — |
| Pay | Core commits local hold + attempt UUID, creates Stripe manual-capture authorization (`requires_capture`) | — |
| Book | Sign commitment for the **supplier NET** of the prebooked quote | `POST /internal/v1/bookings/commit` (202) |
| Wait | Poll or consume events | `POST /internal/v1/bookings/status` / event inbox |
| Confirmed | Capture once, send traveller confirmation | — |
| Rejected | Cancel the uncaptured authorization exactly once | — |
| Cancel | Show expected penalty first | `POST /internal/v1/bookings/cancel` |

Selling price reference (Core, ODR-15/BR-018): standard B2C `sell = ceil(net / 0.85)` at currency
minor precision (100.00 → 117.65), respecting `sell_price_limits.min/max` in the limits currency;
fail closed when unresolved. Never add a second markup in the adapter/DTO.

Taxes: `offers[].taxes.taxes[]` keeps every source instance; `property_payable_totals` are taxes
**not** included by the supplier — show them once, in original currency, separate from the online
total. Cancellation timestamps are UTC (`cancellation.timezone = "UTC"`); a `null`
`free_cancellation_before` means **no free cancellation**.

## 4. Commitment authorization (PHP)

```php
function signCommitment(array $c, string $keyId, string $secretB64): array
{
    $fields = ['commitment_id','core_attempt_reference','supplier_code','supplier_account','environment',
               'quote_token_id','currency','authorized_amount_minor','authorization_type',
               'authorization_reference','expires_at'];
    $p = [];
    foreach ($fields as $f) { $p[$f] = $c[$f] ?? null; }
    $p['authorized_amount_minor'] = $p['authorized_amount_minor'] === null ? null : (string) $p['authorized_amount_minor'];
    ksort($p);
    $canonical = json_encode($p, JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE);
    return $c + ['key_id' => $keyId, 'signature' => hash_hmac('sha256', $canonical, base64_decode($secretB64))];
}
```

`authorized_amount_minor` must equal the prebooked quote's `net_amount_minor` (supplier NET, not
retail) and `currency` its net currency. `authorization_type` is `stripe_manual_capture` (or
`isolated_certification` in local/sandbox only). Note: PHP `json_encode` escapes differ from JS for
some characters — keep commitment values ASCII (ids, ISO codes, ISO timestamps) or add a golden test.

Commit body:

```json
{
  "idempotency_key": "<stable Core attempt UUID>",
  "core_correlation_id": "<correlation>",
  "quote_token_id": "<prebooked quote id>",
  "consent_fingerprint": "<only if prebook required consent>",
  "user_ip": "<actual client IP from trusted proxy chain>",
  "guest_details": {
    "rooms": [
      {"guests": [{"first_name": "Alex", "last_name": "Example", "is_child": false},
                  {"first_name": "Sam", "last_name": "Example", "is_child": true, "age": 3}]}
    ],
    "comment": "optional, <= 500 chars, not guaranteed"
  },
  "commitment_authorization": { "...": "signed fields above" }
}
```

Rooms/adults/children ages must match the quoted occupancy exactly; at least one named adult per
room. The same `idempotency_key` with the same body returns the same attempt; a different body
returns `409 IDEMPOTENCY_CONFLICT`.

## 5. Event inbox (gateway → Core)

When `CORE_EVENT_INBOX_URL` is set, the worker POSTs each outbox event signed with
`CORE_EVENT_SIGNING_KEYS` using the same header scheme, plus `X-RR-Event-Id`. Core must:

1. Verify signature, timestamp window and nonce; dedupe by `event_id` (unique inbox row).
2. Accept only `event_version` greater than the last applied version for that `attempt_reference`
   (store newer truth, ignore stale/out-of-order).
3. Return 2xx **only after durable acceptance**. Non-2xx ⇒ the same event is retried with backoff,
   then dead-lettered (`/internal/v1/events/replay` for ops).

Event types: `supplier.booking.commit_accepted`, `.form_requested`, `.form_ready`,
`.finish_dispatched`, `.processing`, `.confirmed`, `.rejected`, `.reconciliation_required`,
`.order_info`, `.order_info_unavailable`, `.cancellation_requested`, `.cancelled`,
`.cancellation_unknown`. Payload: `{schema_version, event_id, event_type, event_version,
occurred_at, supplier_code, supplier_account, environment, attempt{...}}`.

Pull alternative: `POST /internal/v1/events/pending` + `POST /internal/v1/events/ack`.

Map `attempt.state` to Core enums with an explicit translation table, e.g.
`CONFIRMED → supplier_confirmed (capture)`, `REJECTED → supplier_rejected (release auth)`,
`RECONCILIATION_REQUIRED → pending_reconciliation (hold auth, alert)`, `CANCELLED → cancelled
(refund per accepted policy)`.

## 6. Catalogue projection

Core pulls `POST /internal/v1/catalogue/projection` with `after_id` = last stored cursor, `limit`
≤ 200, `include_synthetic=false`. Persist `next_after_id` only after the page is stored. Each row
change gets a new monotonic cursor; tombstones arrive as `is_active=false`. Refresh only
supplier-owned fields; never overwrite Direct Property edits or reviews.

## 7. Wiring checklist (from the handover)

- `StandaloneRateHawkApiAdapter` / internal client: route only the isolated sandbox account/environment
  to this gateway behind a feature flag; keep legacy paths for existing orders (pinned to their engine).
- `SupplierOfferService` / `SearchService` / `UnifiedHotelSearchService` / `CentralizedPricingEngine`:
  single-pass price; no gateway-fee gate at availability; suppression before public token.
- `PropertyController`, `BookingController`, `BookingStoreRequest`, `PriceRevalidationService`,
  `BookingService`, `StandaloneBookingOrchestrationService`: per-room context, prebook once at selection,
  idempotent checkout, local commit before HTTP (no network I/O inside DB transactions), capture
  only after `CONFIRMED`.
- Public HTML/JSON must never contain `net`, provider hashes or `quote_token_id` internals beyond an
  opaque Core token.
