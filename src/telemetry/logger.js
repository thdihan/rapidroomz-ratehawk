import pino from 'pino';

export function createLogger({ level = 'info', name = 'supplier-gateway', environment } = {}) {
  return pino({
    name,
    level,
    base: { service: name, environment },
    timestamp: pino.stdTimeFunctions.isoTime,
    redact: {
      paths: [
        'req.headers.authorization', 'req.headers["x-rr-signature"]', '*.book_hash', '*.api_key', '*.password',
        '*.first_name', '*.last_name', '*.email', '*.phone', '*.user_ip', 'guest_details',
      ],
      censor: '[REDACTED]',
    },
  });
}
