// Typed gateway errors. Every error carries a stable machine code; HTTP status is derived.
export class GatewayError extends Error {
  constructor(code, message, { status = 400, details, provider, cause } = {}) {
    super(message);
    this.name = 'GatewayError';
    this.code = code;
    this.status = status;
    this.details = details;
    this.provider = provider; // { status, error, request_id, http_status }
    if (cause) this.cause = cause;
  }
}

export const Errors = {
  // Codes follow the Laravel internal contract (status:"error", error_code, message, schema_version:"v1").
  validation: (message, details) => new GatewayError('VALIDATION_ERROR', message, { status: 422, details }),
  unauthorized: (message = 'Unauthorized') => new GatewayError('UNAUTHORIZED', message, { status: 401 }),
  forbidden: (message = 'Forbidden', details) => new GatewayError('FORBIDDEN', message, { status: 403, details }),
  notFound: (what = 'Resource', code = 'NOT_FOUND') => new GatewayError(code, `${what} not found`, { status: 404 }),
  conflict: (code, message, details) => new GatewayError(code, message, { status: 409, details }),
  gone: (code, message, details) => new GatewayError(code, message, { status: 410, details }),
  unsupported: (capability) => new GatewayError('CAPABILITY_NOT_SUPPORTED', `Capability ${capability} is not supported for this account`, { status: 501 }),
  rateLimited: (endpoint, retryAfterMs) => new GatewayError('RATE_LIMITED', `Rate limit reached for ${endpoint}`, { status: 429, details: { retry_after_ms: retryAfterMs } }),
  rejected: (code, message, status = 422, details) => new GatewayError(code, message, { status, details }),
  provider: (code, message, provider, status = 502) => new GatewayError(code, message, { status, provider }),
};
