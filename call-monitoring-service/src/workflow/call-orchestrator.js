/** Couples a call's lead result to its terminal status. Does not infer MISSED after AMI loss. */
export class CallOrchestrator {
  constructor({ leads, zbs, emit = () => {} }) {
    Object.assign(this, { leads, zbs, emit });
    this.active = new Map();
    this.processingEnabled = true;
    this.processingGeneration = 0;
    this.status = { received: 0, missed: 0, answered: 0, unknown: 0, sent: 0, skipped: 0 };
  }
  setProcessingEnabled(enabled) {
    if (typeof enabled !== 'boolean') throw new TypeError('enabled must be a boolean');
    this.processingEnabled = enabled;
    this.processingGeneration++;
    if (!enabled) this.active.clear();
  }
  onIncoming(call) {
    if (!this.processingEnabled) return;
    if (!call.phone) {
      this.emit('warning', `Không tạo Lead: call=${call.uniqueid} có số không hợp lệ`);
      return;
    }
    if (this.active.has(call.uniqueid)) return;
    this.status.received++;
    const result = this.leads.getOrCreate(call).catch(e => {
      this.emit('error', `Lead workflow lỗi: call=${call.uniqueid}, ${e.message}`);
      return { status: 'error', code: null };
    });
    this.active.set(call.uniqueid, result);
  }
  async onFinished(call) {
    if (!this.processingEnabled) return { status: 'processing-paused' };
    const generation = this.processingGeneration;
    if (call.status === 'UNKNOWN') this.status.unknown++;
    else if (call.status === 'ANSWERED') this.status.answered++;
    else if (call.status === 'MISSED') this.status.missed++;
    const result = this.active.get(call.uniqueid);
    this.active.delete(call.uniqueid);
    if (call.status !== 'MISSED') return { status: 'not-missed' };
    if (!result) return { status: 'missing-incoming' };
    const lead = await result;
    if (!this.processingEnabled || generation !== this.processingGeneration) {
      return { status: 'processing-paused' };
    }
    if (!lead?.code) {
      this.status.skipped++;
      this.emit('warning', `MISSED SKIPPED: call=${call.uniqueid}; không có mã Lead`);
      return { status: 'no-lead-code' };
    }
    const outcome = await this.zbs.sendMissed({ ...call, leadCode: lead.code,
      // stable across all missed calls for the same lead within its 24-hour window
      zbsKey: `lead:${lead.id || lead.code}` });
    if (outcome.status === 'sent') this.status.sent++;
    else this.status.skipped++;
    return outcome;
  }
  onDisconnect() {
    // Incoming lead create requests may already be in-flight. Do not cancel or retry them.
    this.active.clear();
  }
}
