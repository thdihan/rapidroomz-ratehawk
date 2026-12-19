// Supplier adapter contract (handover §02 "Adapter capabilities to expose").
// Every adapter is bound to ONE supplier_code + account + environment. Unsupported capabilities
// must raise CAPABILITY_UNSUPPORTED — never map "unsupported" to an empty successful result.
import { Errors } from '../domain/errors.js';

export const CAPABILITIES = [
  'SearchByHotels', 'SearchByRegion', 'SearchByGeo', 'HotelAvailability', 'Prebook', 'PrepareBooking',
  'CommitBooking', 'GetStatus', 'RetrieveOrder', 'Cancel', 'SyncCatalogue', 'ProjectCatalogue', 'Reconcile',
  'Capabilities',
];

export class SupplierAdapter {
  constructor({ supplierCode, account, environment, capabilities }) {
    this.supplierCode = supplierCode;
    this.account = account; // { id, alias }
    this.environment = environment;
    this.capabilitySet = new Set([...capabilities, 'Capabilities']);
  }

  supports(capability) {
    return this.capabilitySet.has(capability);
  }

  require(capability) {
    if (!this.supports(capability)) throw Errors.unsupported(capability);
  }

  capabilities() {
    return {
      supplier_code: this.supplierCode,
      supplier_account: this.account.alias,
      environment: this.environment,
      capabilities: CAPABILITIES.filter((c) => this.capabilitySet.has(c)),
    };
  }
}
