import { normalizeVietnamPhone } from '../utils/phone.js';

const idOf = value => value === undefined || value === null ? '' : String(value);

/**
 * Monitors a DIRECT inbound hotline (no IVR).
 * Public workflow status remains MISSED for backward compatibility, meaning
 * NOT_ANSWERED. UNKNOWN is fail-closed: never send ZBS on incomplete evidence.
 */
export class MissedCallMonitor {
  constructor({ hotline, onMissed = () => {}, onIncoming = () => {},
    onFinished = () => {}, emit = () => {}, decisionMs = 700,
    staleTimeoutMs = 4 * 60 * 60 * 1000 }) {
    Object.assign(this, { hotline, onMissed, onIncoming, onFinished, emit,
      decisionMs, staleTimeoutMs });
    this.calls = new Map(); // inbound Uniqueid => call
    this.channelToCall = new Map(); // channel Uniqueid => inbound Uniqueid
    this.linkedToCall = new Map(); // Linkedid => inbound Uniqueid
    this.status = { totalIncoming: 0, answered: 0, missed: 0, unknown: 0,
      currentlyActive: 0, lastCallAt: null, lastDecision: null };
  }

  rootFor(event) {
    const ids = [event.Uniqueid, event.UniqueID, event.SrcUniqueID,
      event.SrcUniqueid, event.Uniqueid1, event.Uniqueid2,
      event.DestUniqueID, event.DestUniqueid];
    for (const raw of ids) {
      const id = idOf(raw);
      if (id && this.channelToCall.has(id)) return this.channelToCall.get(id);
    }
    const linked = idOf(event.Linkedid || event.LinkedID || event.SrcLinkedid || event.DestLinkedid);
    return linked ? (this.linkedToCall.get(linked) || this.channelToCall.get(linked) || null) : null;
  }

  trackChannel(id, root) {
    id = idOf(id);
    if (!id || !this.calls.has(root)) return;
    const existing = this.channelToCall.get(id);
    // A transferred leg may be mentioned by multiple calls; do not steal it.
    if (existing && existing !== root) return;
    this.channelToCall.set(id, root);
    this.calls.get(root).channels.add(id);
  }

  refreshStaleTimer(call) {
    clearTimeout(call.staleTimer);
    if (!this.staleTimeoutMs || call.ended) return;
    call.staleTimer = setTimeout(() => {
      if (!this.calls.has(call.uniqueid)) return;
      this.emit('warning', `Cuộc gọi ${call.uniqueid} không có Hangup sau thời gian chờ: UNKNOWN.`);
      this.finish(call.uniqueid, true);
    }, this.staleTimeoutMs);
    call.staleTimer.unref?.();
  }

  markAnswered(root, reason) {
    const call = this.calls.get(root);
    if (call && !call.answered) {
      call.answered = true;
      this.emit('answered', `Cuộc gọi ${root} đã được trả lời (${reason}).`);
    }
  }

  startCall(event) {
    const uid = idOf(event.Uniqueid);
    if (!uid || this.calls.has(uid)) return;
    const raw = String(event.CallerIDNum || '');
    let phone = null;
    try { phone = normalizeVietnamPhone(raw); } catch { /* report UNKNOWN at finish */ }
    const call = { uniqueid: uid, phone, hotline: this.hotline,
      answered: false, ended: false, timer: null, staleTimer: null,
      channels: new Set([uid]), bridges: new Map(), startedAt: new Date().toISOString() };
    this.calls.set(uid, call);
    this.trackChannel(uid, uid);
    const linked = idOf(event.Linkedid || event.LinkedID);
    if (linked && !this.linkedToCall.has(linked)) this.linkedToCall.set(linked, uid);
    // Some Asterisk channels provide Linkedid=Uniqueid; support both.
    this.linkedToCall.set(uid, uid);
    this.refreshStaleTimer(call);
    this.status.totalIncoming++;
    this.status.currentlyActive = this.calls.size;
    this.status.lastCallAt = new Date().toISOString();
    this.emit('call', `Cuộc gọi đến ${this.hotline}: callId=${uid}, khách=***${raw.slice(-4)}.`);
    // Lead creation is asynchronous and NEVER blocks processing later AMI events.
    Promise.resolve().then(() => this.onIncoming(call)).catch(error =>
      this.emit('error', `onIncoming ${uid}: ${error.message}`));
  }

  onEvent(event) {
    const kind = String(event.Event || '');
    if (!kind) return;

    if (kind === 'Newchannel' && String(event.Exten || '') === this.hotline &&
        String(event.Context || '').toLowerCase().includes('trunk')) {
      const uid = idOf(event.Uniqueid);
      const linked = idOf(event.Linkedid || event.LinkedID);
      const existing = linked && this.linkedToCall.get(linked);
      // A trunk-related child can expose the same Exten; do not create a
      // second incoming call for a channel sharing an active Linkedid.
      if (existing && uid !== existing) this.trackChannel(uid, existing);
      else if (uid && !this.channelToCall.has(uid)) this.startCall(event);
      return;
    }

    const root = this.rootFor(event);
    if (!root) return;
    const call = this.calls.get(root);
    if (!call) return;
    this.refreshStaleTimer(call);

    if (kind === 'Newchannel') {
      // A child channel often shares Linkedid but has its own Uniqueid.
      this.trackChannel(event.Uniqueid, root);
    }
    if (kind === 'DialBegin' || (kind === 'Dial' && String(event.SubEvent || '').toLowerCase() === 'begin')) {
      this.trackChannel(event.DestUniqueID || event.DestUniqueid, root);
    }
    if (kind === 'DialEnd' || (kind === 'Dial' && String(event.SubEvent || '').toLowerCase() === 'end')) {
      if (String(event.DialStatus || '').toUpperCase() === 'ANSWER') {
        this.markAnswered(root, 'DialStatus=ANSWER');
      }
    }
    if (kind === 'Newstate' && String(event.ChannelStateDesc || '').toUpperCase() === 'UP') {
      if (this.channelToCall.get(idOf(event.Uniqueid)) === root) {
        this.markAnswered(root, 'Newstate=Up');
      }
    }
    // Legacy Asterisk Bridge event: a Link connects two channel legs.
    if (kind === 'Bridge' && String(event.BridgeState || '').toLowerCase() === 'link') {
      this.markAnswered(root, 'BridgeState=Link');
    }
    // A single BridgeEnter is NOT proof of a two-party answered call.
    if (kind === 'BridgeEnter' && event.BridgeUniqueid && event.Uniqueid) {
      const bridgeId = String(event.BridgeUniqueid);
      if (!call.bridges.has(bridgeId)) call.bridges.set(bridgeId, new Set());
      const peers = call.bridges.get(bridgeId);
      peers.add(String(event.Uniqueid));
      if (peers.size >= 2 && peers.has(root)) {
        this.markAnswered(root, 'BridgeEnter: two linked channels');
      }
    }
    if (kind === 'BridgeLeave' && event.BridgeUniqueid && event.Uniqueid) {
      const bridgeId = String(event.BridgeUniqueid);
      const peers = call.bridges.get(bridgeId);
      peers?.delete(String(event.Uniqueid));
      if (peers && peers.size === 0) call.bridges.delete(bridgeId);
    }

    // Only inbound leg Hangup completes this inbound call. Other channel
    // Hangups are not sufficient evidence that the caller disconnected.
    if (kind === 'Hangup' && idOf(event.Uniqueid) === root && !call.ended) {
      call.ended = true;
      this.emit('call', `AMI Hangup nhận được: callId=${root}, cause=${event.Cause || 'n/a'}, answered=${call.answered}.`);
      clearTimeout(call.staleTimer);
      call.staleTimer = null;
      call.timer = setTimeout(() => this.finish(root), this.decisionMs);
      call.timer.unref?.();
    }
  }

  finish(root, forceUnknown = false) {
    const call = this.calls.get(root);
    if (!call) return;
    clearTimeout(call.timer);
    clearTimeout(call.staleTimer);
    this.calls.delete(root);
    for (const id of call.channels) {
      if (this.channelToCall.get(id) === root) this.channelToCall.delete(id);
    }
    for (const [id, parent] of this.linkedToCall) {
      if (parent === root) this.linkedToCall.delete(id);
    }
    this.status.currentlyActive = this.calls.size;

    if (forceUnknown || !call.ended) {
      this.status.unknown++;
      this.status.lastDecision = `UNKNOWN (${root})`;
      this.emit('warning', `Không gửi ZBS cho ${root}: thiếu sự kiện kết thúc hoặc số điện thoại không hợp lệ.`);
      void this.dispatchFinished({ ...call, status: 'UNKNOWN' });
      return;
    }
    if (call.answered) {
      this.status.answered++;
      this.status.lastDecision = `ANSWERED (${root})`;
      this.emit('answered', `Kết thúc ${root}: đã trả lời; không gửi ZBS.`);
      void this.dispatchFinished({ ...call, status: 'ANSWERED' });
      return;
    }
    if (!call.phone) {
      this.status.unknown++;
      this.status.lastDecision = `UNKNOWN (${root}; invalid phone)`;
      this.emit('warning', `Không gửi ZBS cho ${root}: số gọi đến không hợp lệ.`);
      void this.dispatchFinished({ ...call, status: 'UNKNOWN' });
      return;
    }
    this.status.missed++;
    this.status.lastDecision = `MISSED (${root})`;
    this.emit('missed', `MISSED (NOT_ANSWERED): callId=${root}, khách=***${call.phone.slice(-4)}.`);
    // Keep legacy callback; live workflow sends ZBS via onFinished only.
    Promise.resolve().then(() => this.onMissed(call)).catch(error =>
      this.emit('error', `onMissed ${root}: ${error.message}`));
    void this.dispatchFinished({ ...call, status: 'MISSED' });
  }

  dispatchFinished(call) {
    return Promise.resolve().then(() => this.onFinished(call)).catch(error =>
      this.emit('error', `onFinished ${call.uniqueid}: ${error.message}`));
  }

  resetOnDisconnect() {
    if (this.calls.size) {
      this.status.unknown += this.calls.size;
      this.status.lastDecision = `UNKNOWN (AMI disconnected; ${this.calls.size} calls)`;
      this.emit('warning', `Mất AMI khi còn ${this.calls.size} cuộc gọi: UNKNOWN, không gửi ZBS.`);
    }
    for (const call of this.calls.values()) {
      clearTimeout(call.timer);
      clearTimeout(call.staleTimer);
    }
    this.calls.clear();
    this.channelToCall.clear();
    this.linkedToCall.clear();
    this.status.currentlyActive = 0;
  }

  pauseProcessing() {
    const count = this.calls.size;
    for (const call of this.calls.values()) {
      clearTimeout(call.timer);
      clearTimeout(call.staleTimer);
    }
    this.calls.clear();
    this.channelToCall.clear();
    this.linkedToCall.clear();
    this.status.currentlyActive = 0;
    if (count) {
      this.emit('system', `Đã tạm dừng xử lý AMI; đã bỏ theo dõi ${count} cuộc gọi đang diễn ra mà không phân loại MISSED.`);
    }
    return { clearedCalls: count };
  }

  stop() { this.resetOnDisconnect(); }
}
