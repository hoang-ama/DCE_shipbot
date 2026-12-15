import {
  appendFileSync,
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync
} from 'node:fs';

import { dirname, resolve } from 'node:path';
import { normalizeVietnamPhone } from '../utils/phone.js';
import { compactJsonl } from './compact-jsonl.js';

export class LeadLedger {
  constructor(
    path = resolve('data/lead-ledger.jsonl'),
    {
      now = () => Date.now(),
      windowMs = 86_400_000
    } = {}
  ) {
    this.path = path;
    this.now = now;
    this.windowMs = windowMs;
    this.byPhone = new Map();

    mkdirSync(dirname(path), {
      recursive: true,
      mode: 0o700
    });

    if (existsSync(path)) {
      const data = readFileSync(path, 'utf8');

      for (const [index, line] of data.split('\n').entries()) {
        if (!line) continue;

        let record;

        try {
          record = JSON.parse(line);
        } catch {
          throw new Error(
            `Lead ledger hỏng tại dòng ${index + 1}; DỪNG để tránh tạo Lead trùng.`
          );
        }

        if (!record.phone || !record.state) {
          throw new Error(
            `Lead ledger thiếu dữ liệu dòng ${index + 1}`
          );
        }

        this.byPhone.set(record.phone, record);
      }
    }
  }

  entry(phone) {
    return this.byPhone.get(normalizeVietnamPhone(phone)) || null;
  }

  eligibility(phone) {
    const existing = this.entry(phone);

    if (!existing || existing.state === 'rejected') {
      return { allowed: true, existing };
    }

    if (existing.state === 'created') {
      const created = Date.parse(existing.createdAt);

      if (!Number.isFinite(created)) {
        return {
          allowed: false,
          reason: 'invalid-record',
          existing
        };
      }

      if (this.now() - created >= this.windowMs) {
        return { allowed: true, existing };
      }

      return {
        allowed: false,
        reason: 'reused',
        existing
      };
    }

    return {
      allowed: false,
      reason: 'blocked',
      existing
    };
  }

  append(record) {
    const loggedAt = new Date(this.now()).toISOString();

    const entry = {
      loggedAt,
      ...record
    };

    const fd = openSync(this.path, 'a', 0o600);

    try {
      appendFileSync(fd, JSON.stringify(entry) + '\n');
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }

    this.byPhone.set(record.phone, entry);
  }

  reserve(phone, callId) {
    phone = normalizeVietnamPhone(phone);

    if (!this.eligibility(phone).allowed) {
      return false;
    }

    this.append({
      phone,
      state: 'reserved',
      callId,
      reservedAt: new Date(this.now()).toISOString()
    });

    return true;
  }

  created(phone, callId, lead) {
    phone = normalizeVietnamPhone(phone);

    const current = this.entry(phone);

    if (
      current?.state !== 'reserved' ||
      current.callId !== callId
    ) {
      throw new Error(
        'Lead reserve không khớp; không cập nhật.'
      );
    }

    this.append({
      phone,
      state: 'created',
      callId,
      createdAt: new Date(this.now()).toISOString(),
      leadId: lead.id || '',
      code: lead.code || ''
    });
  }

  uncertain(phone, callId, reason = 'unknown') {
    this.#complete(phone, callId, 'uncertain', reason);
  }

  rejected(phone, callId, reason = 'rejected') {
    this.#complete(phone, callId, 'rejected', reason);
  }

  #complete(phone, callId, state, reason) {
    phone = normalizeVietnamPhone(phone);

    const current = this.entry(phone);

    if (
      current?.state !== 'reserved' ||
      current.callId !== callId
    ) {
      throw new Error(
        'Lead reserve không khớp; không cập nhật.'
      );
    }

    this.append({
      phone,
      state,
      callId,
      reason: String(reason).slice(0, 100)
    });
  }

  reconcileCreated(phone, code, leadId = '') {
    phone = normalizeVietnamPhone(phone);

    if (!/^[\w-]{2,80}$/.test(code)) {
      throw new Error('Mã Lead không hợp lệ');
    }

    this.append({
      phone,
      state: 'created',
      callId: `manual-${Date.now()}`,
      createdAt: new Date(this.now()).toISOString(),
      code,
      leadId
    });
  }

  reconcileRejected(phone) {
    phone = normalizeVietnamPhone(phone);

    this.append({
      phone,
      state: 'rejected',
      callId: `manual-${Date.now()}`,
      reason: 'operator-confirmed-not-created'
    });
  }

  // Thu gọn dữ liệu Lead.
  compact() {
    const kept = new Map();

    for (const [phone, record] of this.byPhone) {

      // Lead bị từ chối không cần chống trùng.
      if (record.state === 'rejected') {
        continue;
      }

      // Lead đã tạo: xóa khi hết hạn 24 giờ.
      if (record.state === 'created') {
        const created = Date.parse(record.createdAt);

        if (
          Number.isFinite(created) &&
          this.now() - created >= this.windowMs
        ) {
          continue;
        }
      }

      // Giữ created còn hạn, reserved, uncertain.
      kept.set(phone, record);
    }

    if (kept.size === 0 && !existsSync(this.path)) {
      return { kept: 0, removed: 0 };
    }

    compactJsonl(this.path, [...kept.values()]);

    const removed = this.byPhone.size - kept.size;

    this.byPhone = kept;

    return {
      kept: kept.size,
      removed
    };
  }
}