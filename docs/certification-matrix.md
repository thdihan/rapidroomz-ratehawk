# Certification & acceptance tracking (ticket APIR-60836)

Status legend: **LOCAL-MOCK** = automated test against the local RateHawk simulator (fault coverage
only — *not* sandbox evidence); **GATEWAY-READY** = gateway behaviour implemented, needs Core wiring +
real sandbox run; **CORE** = Laravel responsibility; **OPEN** = needs ETG/owner decision.
No row may be marked PASS for certification from mock data. Final acceptance is ETG's written approval.

## Official scenarios (handover §12)

| ID | Scenario | Gateway implementation | Automated local test | Sandbox evidence |
| --- | --- | --- | --- | --- |
| RH01 | 10004834 & 8819557 searchable with official info | SERP + catalogue `hotels`/`full` sync, official provenance | `catalogue-outbox.test.js` S01 (mock) | TODO: real dump run + projection |
| RH02 | 1 room, 2 adults, GB: one HP + one prebook, confirm, order info, cancel | Full lifecycle | `booking-flow.test.js` RH02 | TODO |
| RH03 | 2 rooms asymmetric ages | Ordered guests through SERP/HP/prebook/finish | RH03 | TODO |
| RH04 | children 0 & 17 | Age bounds validated, preserved | S06/S07 + unit | TODO |
| RH05 | Residency UZ | Full ISO list, lowercase to ETG | S06/S07 | TODO |
| RH06 | Monaco + children 0 & 17 | as above | S06/S07 | TODO |
| RH07 | 8819557 +10% at tolerance 0 | `price_increase_percent` capped by policy; increase → `unavailable` | RH07 | TODO (document N/A for higher tolerance) |
| RH08 | `unknown_success` | Finish once, poll to ok | RH08 | TODO |
| RH09 | `unknown_soldout` | Final failure, `ratehawk.attempt.definitively_rejected` event (Core releases auth) | RH09/10 | TODO |
| RH10 | `unknown_book_limit` | as above | RH09/10 | TODO |
| RH11 | Booking cutoff | Deadline from first durable dispatch, RECONCILIATION_REQUIRED | B10/RH11 | OPEN: negotiated cutoff with ETG |

## ETG feedback (18 Dec) crosswalk

| Item | Gateway side | Core side |
| --- | --- | --- |
| 1/7 Prebook loop | Once per selection, idempotent replay, `prebook_ok` has no consent | CORE: no checkbox for `prebook_ok`; never prebook on checkout POST |
| 3 Workflow | SERP → one HP → prebook → form/finish/status → order info; every call in `supplier_transactions` with request id | CORE: preserve context through navigation/login |
| 4 Static content | Official dump ingestion, generations, provenance; mock data flagged non-official | CORE: remove synthetic fallback from reviewer data |
| 5 Important info | check-in/out + metapolicy passed through, never invented | CORE: render in hotel/package/checkout/booking views |
| 6 Rooms | Exact rg_ext mapping, images/amenities with ETG conflict rules, honest fallback | CORE: render |
| 8 Multiroom | Ordered occupancy, single HP, guest composition validated at commit | CORE: no reset in checkout |
| 9 Tax | Per-instance taxes + `property_payable_totals`, included taxes informational | CORE: show once, exclude from online charge |
| 10 Cancellation | UTC timestamps, full schedule, `null` free deadline ⇒ non-refundable | CORE: show "(UTC)" everywhere; penalty markup = OPEN owner decision |
| 11 Citizenship | Required, full list endpoint, UZ/MC | CORE: empty placeholder, no IP default |
| 12 Names | Full `room_name` (suffixes kept) + `original_rate_name` | CORE: identical in checkout/confirmation |
| Meal | `meal_data.value` consistently | CORE: glossary display |

## Search / pricing / booking matrices

| ID | Status |
| --- | --- |
| S01 S02 S03 S04 S05 S06 S07 S17 | LOCAL-MOCK tests present |
| S08 (one HP per open) | LOCAL-MOCK (RH02 counts) |
| S09 (429/timeout) | GATEWAY-READY: limiter + typed errors; add sandbox evidence |
| S10–S14 (pricing/eligibility) | CORE (gateway returns net + limits only) |
| S15 S16 | LOCAL-MOCK (taxes/cancellation normalization) |
| B01 B02 B03 B07 B08 B09 B10 B13 | LOCAL-MOCK |
| B04 B05 B06 B11 B12 B16 | CORE |
| B14 (delayed order info) | GATEWAY-READY (retry until found, bounded) |
| B15 (uncertain cancel) | GATEWAY-READY (CANCELLATION_UNKNOWN + reconcile) |
| I01 (PHP parity golden vectors) | Done: `tests/fixtures/laravel-hmac-vectors.json` generated from the Laravel classes; unit-tested |
| I02 I03 I10 | LOCAL-MOCK |
| I04 | LOCAL-MOCK (outbox retry, signed delivery) |
| I05 | GATEWAY-READY (shared MySQL limiter) |
| I06–I09, I11–I14 | CORE / release process |

## Evidence format (per row, in the master report)

Test ID · expected/observed · environment (local-mock vs provider sandbox) · UTC date · release hash ·
redacted provider request ids (`supplier_transactions.provider_request_id`) · Core attempt ·
`partner_order_id` · final status · cancellation/refund outcome · screenshot path · PASS/FAIL/BLOCKED/N/A + reason.
