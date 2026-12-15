import { normalizeVietnamPhone } from '../utils/phone.js';
import { PortalRejectedError } from './portal-client.js';

export class LeadService {
  constructor({ config, ledger, portal, emit = () => {} }) {
    Object.assign(this, { config, ledger, portal, emit });
    this.inflight = new Map();
    this.status = { enabled: config.autoLeadEnabled, created: 0, reused: 0, blocked: 0,
      rejected: 0, uncertain: 0, lastResult: null };
  }
  async getOrCreate(call) {
    const phone = normalizeVietnamPhone(call.phone);
    if (this.inflight.has(phone)) return this.inflight.get(phone);
    const job = this.#process(phone, call.uniqueid).finally(() => this.inflight.delete(phone));
    this.inflight.set(phone, job);
    return job;
  }
  async #process(phone, callId) {
    if (!this.config.autoLeadEnabled) return { status: 'dry-run', code: null };
    const gate = this.ledger.eligibility(phone);
    if (!gate.allowed) {
      if (gate.reason === 'reused') {
        this.status.reused++;
        this.status.lastResult = 'reused';
        this.emit('lead', `LEAD REUSED: call=${callId}, code=${gate.existing.code || 'none'}`);
        return { status: 'reused', code: gate.existing.code, id: gate.existing.leadId };
      }
      this.status.blocked++;
      this.status.lastResult = 'blocked';
      this.emit('warning', `LEAD BLOCKED: ***${phone.slice(-4)}; cần đối soát kết quả create trước đó`);
      return { status: 'blocked', code: null };
    }
    // The durable reservation MUST precede the outbound network call.
    if (!this.ledger.reserve(phone, callId)) return { status: 'blocked', code: null };
    try {
      const lead = await this.portal.create(phone);
      this.ledger.created(phone, callId, lead);
      this.status.created++;
      this.status.lastResult = 'created';
      this.emit('lead', `LEAD CREATED: call=${callId}, code=${lead.code}`);
      return { status: 'created', ...lead };
    } catch (error) {
      if (error instanceof PortalRejectedError) {
        this.ledger.rejected(phone, callId, error.message);
        this.status.rejected++;
        this.status.lastResult = 'rejected';
        this.emit('error', `LEAD REJECTED: call=${callId}, ${error.message}`);
        return { status: 'rejected', code: null };
      }
      // ANY uncertain/network/5xx/unparseable result blocks this phone until reconciliation.
      this.ledger.uncertain(phone, callId, error.name || 'unknown');
      this.status.uncertain++;
      this.status.lastResult = 'uncertain';
      this.emit('error', `LEAD UNCERTAIN: call=${callId}; đối soát Portal thủ công, không tự gửi lại`);
      return { status: 'uncertain', code: null };
    }
  }
}
