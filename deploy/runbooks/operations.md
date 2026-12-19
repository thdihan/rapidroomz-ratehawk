# Operations runbook — Supplier Gateway

> Planning/handover material. Deployment to the reviewer sandbox requires owner approval; production
> requires written ETG certification and explicit owner go-live authorization.

## 1. First install on an isolated sandbox (owner-approved)

> On the Hostinger VPS that runs RapidRoomz Core, follow
> [`docs/deployment-hostinger-vps.md`](../../docs/deployment-hostinger-vps.md) (HAProxy backend swap, socket
> groups, secrets copied from the Laravel engine, cut-over and rollback). The steps below are the generic outline.

1. Read-only preflight (handover §13): Apache vhosts, systemd units, sockets, DB names, egress IP,
   installed release manifest. Do **not** restart shared PHP-FPM/Apache or touch production.
2. `sudo useradd --system --no-create-home rrz-supplier-sandbox`
3. MySQL: run `deploy/config/mysql-setup.sql` (fill the password from the secret store).
4. `/etc/rapidroomz-supplier/sandbox.env` from `deploy/config/sandbox.env.template`,
   `chown root:rrz-supplier-sandbox`, `chmod 0640`. Keys: `npm run keys:generate -- sandbox`.
5. Release directory `/opt/rapidroomz-supplier/sandbox/releases/<release-id>` →
   `npm ci --omit=dev` → symlink `current`.
6. Migrations (forward-only, after a schema backup):
   `sudo -u rrz-supplier-sandbox env $(cat /etc/rapidroomz-supplier/sandbox.env | xargs) npx knex --knexfile knexfile.js migrate:latest`
7. Install units from `deploy/systemd/`, `systemctl daemon-reload`,
   `systemctl enable --now rapidroomz-supplier-gateway@sandbox rapidroomz-supplier-worker@sandbox`.
8. Readiness with bounded retry (socket races startup):
   `for i in $(seq 1 20); do curl -sf --unix-socket /run/rapidroomz-supplier-sandbox/gateway.sock http://x/health && break; sleep 1; done`
9. Give the Core FPM user access to the socket (group membership), then flip the Core feature flag
   for the **sandbox** account only.

## 2. Release / rollback discipline

- One signed release ZIP per revision: manifest (target env, predecessor id/hash, path allowlist,
  file hashes, migrations), detached Ed25519 signature + SHA-256 sidecar. Verify the trusted key
  from a secure source, never from inside the ZIP.
- Rollback = point `current` back and restart **this service only**. New attempts move back; the
  gateway DB/outbox is retained — never restore an old DB over live events, never roll back
  committed supplier orders.

## 3. Catalogue

- Enable `CATALOGUE_AUTOSYNC=true` only in approved scope. Schedules (UTC): region Sun 02:00,
  full Sun 03:00, incremental daily 04:00. Runs are serialized per account.
- Manual: `node scripts/catalogue-sync.js hotels 10004834,8819557`, `... full`, `... region`.
- Evidence: `GET /internal/v1/catalogue/runs` (state, counts, `artifact_sha256`, `source_last_update`).
- Rejected/failed runs keep the previous generation. Quarantined rows: table `catalogue_quarantine`.

## 4. Troubleshooting (trace one correlation id end-to-end first)

| Symptom | Checks |
| --- | --- |
| No rates | Dates/passport/rooms context → HID mapping → `supplier_transactions` row for `search/hp` (provider_request_id, error) → `diagnostics.provider_rates` vs `eligible_rates` and `ineligible` reasons → Core view model |
| Repeated price notice loop | `prebook_records` for the quote: one row per selection; `result` should be `prebook_ok` for unchanged price; Core must not call prebook on every checkout POST |
| Booking stuck pending | `booking_attempts.state`, `status_deadline_at`, `poll_attempts`; `jobs` where `type='booking.status'`; `RECONCILIATION_REQUIRED` ⇒ bounded reconcile job + ETG support |
| Cancellation unknown | `CANCELLATION_UNKNOWN` ⇒ `booking.order_info` reconcile job; no refund until order info shows `cancelled` |
| Core not updating | `outbox_events` state/`last_error`/`delivery_attempts`; `invalid_ack_signature` ⇒ `INTERNAL_API_OUTBOUND_SECRET` ≠ Core's `INTERNAL_API_RATEHAWK_INBOUND_SECRET`; dead events ⇒ fix inbox then `POST /internal/v1/events/replay` (ops key with `events.replay` scope) |
| 401/403 from gateway | `error_code` says which check: `TIMESTAMP_OUT_OF_WINDOW` (clock skew, `INTERNAL_API_TIMESTAMP_TOLERANCE`), `UNKNOWN_KEY_ID`/`INVALID_SIGNATURE` (`INTERNAL_API_CORE_*` ≠ Core's `INTERNAL_API_RATEHAWK_*`), `ENVIRONMENT_MISMATCH` (`INTERNAL_API_ENVIRONMENT` ≠ `RATEHAWK_ENV`), `REPLAYED_NONCE` |
| Core logs `INVALID_INTERNAL_ACK_SIGNATURE` | Gateway and Core secrets differ, or a proxy rewrote the response body |
| 429 | `rate_limit_buckets`; verify `/overview` limits; HP default is 10/min per account |

Useful SQL:

```sql
SELECT attempt_reference, state, partner_order_id, provider_status, last_error_code, poll_attempts, status_deadline_at
FROM booking_attempts ORDER BY id DESC LIMIT 20;
SELECT operation, http_status, provider_status, provider_error, transport_error, provider_request_id, duration_ms, created_at
FROM supplier_transactions WHERE correlation_id = ? ORDER BY id;
SELECT type, state, COUNT(*) FROM jobs GROUP BY type, state;
SELECT state, COUNT(*) FROM outbox_events GROUP BY state;
```

## 5. Alerts (log lines prefixed `ALERT:`)

Status unresolved at cutoff, reconciliation exhausted, liability mismatch, outbox dead-letter,
account/contract errors at booking form. Wire these to on-call with thresholds based on baseline
traffic.

## 6. Retention

Quotes expire (status only, never deleted while referenced). `evidence_blobs` hold encrypted raw
provider payloads and guest details — retain per agreement for disputes; no auto-purge of legal
evidence. `request_nonces` and `rate_limit_buckets` are cleaned by the worker housekeeping task.
