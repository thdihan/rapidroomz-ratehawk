// ETG outcome classification per stage (handover §13 "Exact ETG error classification").
// Unknown codes are NEVER treated as definitive.

export const Outcome = {
  OK: 'ok',
  RETRY_NEW_FORM: 'retry_new_form', // form: retry with a new partner_order_id
  FORM_FAILED: 'form_failed', // form: definitive failure
  POLL: 'poll', // finish/status: keep polling status
  FINISH_FAILED: 'finish_failed', // finish: documented failure
  CONFIRMED: 'confirmed', // status ok
  FINAL_FAILURE: 'final_failure', // status: definitive failure, stop polling
  UNKNOWN: 'unknown',
};

const FORM_RETRYABLE = new Set(['timeout', 'unknown', 'double_booking_form', 'duplicate_reservation']);
const FORM_DEFINITIVE = new Set(['contract_mismatch', 'insufficient_b2b_balance', 'reservation_is_not_allowed', 'rate_not_found', 'sandbox_restriction']);
const FINISH_DEFINITIVE = new Set(['booking_form_expired', 'rate_not_found', 'return_path_required']);
const STATUS_PENDING = new Set(['processing', 'timeout', 'unknown']);
const STATUS_FINAL_FAILURE = new Set([
  'block', 'charge', '3ds', 'soldout', 'provider', 'book_limit', 'not_allowed', 'booking_finish_did_not_succeed',
]);
// Documented failure codes that need classification + financial reconciliation, not blind success/failure.
export const STATUS_OTHER_DOCUMENTED = new Set([
  'decoding_json', 'endpoint_exceeded_limit', 'endpoint_not_active', 'endpoint_not_found', 'incorrect_credentials',
  'invalid_auth_header', 'invalid_params', 'lock', 'no_auth_header', 'not_allowed_host', 'order_not_found',
  'overdue_debt', 'unexpected_method',
]);

/** r: { transportError?, httpStatus, status, error } */
function is5xx(r) {
  return r.httpStatus >= 500 && r.httpStatus <= 599;
}
function errCode(r) {
  return r.transportError ? 'timeout' : (r.error ?? null);
}

export function classifyForm(r) {
  if (!r.transportError && r.status === 'ok' && !r.error) return Outcome.OK;
  const code = errCode(r);
  if (r.transportError || is5xx(r) || FORM_RETRYABLE.has(code)) return Outcome.RETRY_NEW_FORM;
  if (FORM_DEFINITIVE.has(code)) return Outcome.FORM_FAILED;
  return Outcome.FORM_FAILED; // other explicit provider errors at form stage stop the selection (no finish sent yet)
}

export function classifyFinish(r) {
  if (!r.transportError && r.status === 'ok' && !r.error) return Outcome.POLL; // finish ok still requires status
  const code = errCode(r);
  if (FINISH_DEFINITIVE.has(code)) return Outcome.FINISH_FAILED;
  return Outcome.POLL; // timeout / unknown / 5xx / anything else: never resend finish; poll status
}

export function classifyStatus(r) {
  const code = errCode(r);
  if (!r.transportError && r.status === 'ok' && !r.error) return Outcome.CONFIRMED;
  if (r.transportError || is5xx(r) || STATUS_PENDING.has(code) || r.status === 'processing') return Outcome.POLL;
  if (STATUS_FINAL_FAILURE.has(code)) return Outcome.FINAL_FAILURE;
  return Outcome.UNKNOWN; // includes STATUS_OTHER_DOCUMENTED: keep polling until cutoff, then reconcile
}

export function classifyCancel(r) {
  if (!r.transportError && r.status === 'ok' && !r.error) return Outcome.OK;
  if (r.transportError || is5xx(r) || ['timeout', 'unknown'].includes(errCode(r))) return Outcome.UNKNOWN;
  return Outcome.FINAL_FAILURE;
}
