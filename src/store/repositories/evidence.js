// Encrypted evidence storage + redacted supplier transaction log.
import { sha256Hex, canonicalJson } from '../../security/canonical.js';

export class EvidenceRepository {
  constructor(db, cipher) {
    this.db = db;
    this.cipher = cipher;
  }

  async store(kind, payload, trx = this.db) {
    if (payload === null || payload === undefined) return null;
    const text = typeof payload === 'string' ? payload : canonicalJson(payload);
    const [id] = await trx('evidence_blobs').insert({ kind, sha256: sha256Hex(text), ciphertext: this.cipher.encrypt(text) });
    return id;
  }

  async load(id) {
    const row = await this.db('evidence_blobs').where({ id }).first();
    return row ? { ...row, payload: JSON.parse(this.cipher.decrypt(row.ciphertext)) } : null;
  }

  /** Record one provider call. Request/response bodies are encrypted; the row itself has no PII. */
  async recordTransaction({ accountId, attemptId = null, operation, operationKey = null, correlationId = null, request, result }) {
    const reqId = await this.store('provider_request', request);
    const resId = await this.store('provider_response', result.raw ?? { status: result.status, error: result.error, data: result.data });
    const [id] = await this.db('supplier_transactions').insert({
      account_id: accountId,
      attempt_id: attemptId,
      operation,
      operation_key: operationKey,
      correlation_id: correlationId,
      http_status: result.httpStatus ?? null,
      provider_status: result.status ?? null,
      provider_error: result.error ?? null,
      transport_error: result.transportError ?? null,
      provider_request_id: result.requestId ?? null,
      duration_ms: result.latencyMs ?? null,
      request_evidence_id: reqId,
      response_evidence_id: resId,
    });
    return { id, requestEvidenceId: reqId, responseEvidenceId: resId };
  }
}
