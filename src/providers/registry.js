// Adapter registry keyed by supplier_code + account alias + environment.
// Requests naming a different account/environment are denied BEFORE any provider call (I02).
import { Errors } from '../domain/errors.js';

export class AdapterRegistry {
  constructor(environment) {
    this.environment = environment;
    this.adapters = new Map();
    this.defaults = new Map();
  }

  register(adapter, { isDefault = true } = {}) {
    if (adapter.environment !== this.environment) throw new Error('Adapter environment does not match the process binding');
    const key = `${adapter.supplierCode}:${adapter.account.alias}`;
    this.adapters.set(key, adapter);
    if (isDefault || !this.defaults.has(adapter.supplierCode)) this.defaults.set(adapter.supplierCode, adapter);
  }

  /** Resolve from request fields { supplier_code, supplier_account, environment }. */
  resolve({ supplier_code: code = 'ratehawk', supplier_account: alias, environment } = {}) {
    if (environment && environment !== this.environment) {
      throw Errors.forbidden('environment mismatch', { reason: 'environment_mismatch', expected: this.environment });
    }
    const adapter = alias ? this.adapters.get(`${code}:${alias}`) : this.defaults.get(code);
    if (!adapter) throw Errors.forbidden('unknown supplier account', { reason: 'unknown_account', supplier_code: code });
    return adapter;
  }

  byAccountId(accountId) {
    for (const a of this.adapters.values()) if (String(a.account.id) === String(accountId)) return a;
    throw Errors.notFound('Supplier account');
  }

  list() {
    return [...this.adapters.values()];
  }
}
