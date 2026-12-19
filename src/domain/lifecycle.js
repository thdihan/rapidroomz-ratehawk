// Supplier-side booking attempt state machine (handover §06 "Booking lifecycle").
// Core-owned states (CORE_HOLD, PAYMENT_AUTHORIZED, CAPTURED, REFUNDED...) live in Core;
// the gateway owns the supplier states below and emits one event per transition.

export const State = {
  COMMIT_ACCEPTED: 'COMMIT_ACCEPTED',
  FORM_REQUESTED: 'FORM_REQUESTED',
  FORM_READY: 'FORM_READY',
  FINISH_DISPATCHED: 'FINISH_DISPATCHED',
  PROCESSING: 'PROCESSING',
  CONFIRMED: 'CONFIRMED',
  REJECTED: 'REJECTED',
  RECONCILIATION_REQUIRED: 'RECONCILIATION_REQUIRED',
  CANCELLATION_REQUESTED: 'CANCELLATION_REQUESTED',
  CANCELLED: 'CANCELLED',
  CANCELLATION_UNKNOWN: 'CANCELLATION_UNKNOWN',
};

const T = State;
export const TRANSITIONS = {
  [T.COMMIT_ACCEPTED]: [T.FORM_REQUESTED, T.REJECTED],
  [T.FORM_REQUESTED]: [T.FORM_REQUESTED, T.FORM_READY, T.REJECTED, T.RECONCILIATION_REQUIRED],
  [T.FORM_READY]: [T.FINISH_DISPATCHED, T.REJECTED],
  [T.FINISH_DISPATCHED]: [T.PROCESSING, T.CONFIRMED, T.REJECTED, T.RECONCILIATION_REQUIRED],
  [T.PROCESSING]: [T.PROCESSING, T.CONFIRMED, T.REJECTED, T.RECONCILIATION_REQUIRED],
  [T.RECONCILIATION_REQUIRED]: [T.CONFIRMED, T.REJECTED, T.PROCESSING],
  [T.CONFIRMED]: [T.CANCELLATION_REQUESTED],
  [T.CANCELLATION_REQUESTED]: [T.CANCELLED, T.CANCELLATION_UNKNOWN, T.CONFIRMED],
  [T.CANCELLATION_UNKNOWN]: [T.CANCELLED, T.CONFIRMED, T.CANCELLATION_UNKNOWN],
  [T.REJECTED]: [],
  [T.CANCELLED]: [],
};

export const TERMINAL = new Set([T.REJECTED, T.CANCELLED]);

export function canTransition(from, to) {
  return (TRANSITIONS[from] ?? []).includes(to);
}

/** Customer-safe summary used by Core for traveller-facing display mapping. */
export function publicStatus(state) {
  switch (state) {
    case T.CONFIRMED: return 'confirmed';
    case T.REJECTED: return 'failed';
    case T.CANCELLED: return 'cancelled';
    case T.CANCELLATION_REQUESTED:
    case T.CANCELLATION_UNKNOWN: return 'cancellation_pending';
    case T.RECONCILIATION_REQUIRED: return 'pending_reconciliation';
    default: return 'pending';
  }
}

/**
 * Laravel contract state names (RateHawkBookingAttempt::STATE_*), consumed by Core's
 * StandaloneRateHawkApiAdapter and CoreSupplierEventProcessor. Core treats:
 *   supplier_confirmed -> success, in_flight -> keep polling, definitively_rejected -> rejected,
 *   anything else at commit -> pending reconciliation.
 * FINISH_DISPATCHED maps to in_flight: the durable dispatch marker is written before Finish is sent and Finish
 * is never resent, so status polling is the only (and correct) recovery path from that point.
 */
const CONTRACT_STATE = {
  [T.COMMIT_ACCEPTED]: 'prepared',
  [T.FORM_REQUESTED]: 'form_pending',
  [T.FORM_READY]: 'form_pending',
  [T.FINISH_DISPATCHED]: 'in_flight',
  [T.PROCESSING]: 'in_flight',
  [T.CONFIRMED]: 'supplier_confirmed',
  [T.REJECTED]: 'definitively_rejected',
  [T.RECONCILIATION_REQUIRED]: 'reconciliation_required',
  [T.CANCELLATION_REQUESTED]: 'cancel_requested',
  [T.CANCELLED]: 'cancelled',
  [T.CANCELLATION_UNKNOWN]: 'cancel_uncertain',
};

export function contractState(state) {
  return CONTRACT_STATE[state] ?? 'reconciliation_required';
}
