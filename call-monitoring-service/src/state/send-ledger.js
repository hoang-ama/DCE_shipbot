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
import { compactJsonl } from './compact-jsonl.js';

export class SendLedger {
  constructor(path = resolve('data/send-ledger.jsonl')) {
    this.path = path;
    this.seen = new Set();

    mkdirSync(dirname(path), {
      recursive: true
    });

    if (existsSync(path)) {
      for (const line of readFileSync(path, 'utf8').split('\n')) {
        if (!line) continue;

        try {
          const entry = JSON.parse(line);

          if (entry.key) {
            this.seen.add(entry.key);
          }

        } catch {
          throw new Error(
            'SendLedger JSONL bị lỗi; dừng để không gửi trùng'
          );
        }
      }
    }
  }

  write(entry) {
    const fd = openSync(this.path, 'a', 0o600);

    try {
      appendFileSync(
        fd,
        JSON.stringify({
          at: new Date().toISOString(),
          ...entry
        }) + '\n'
      );

      fsyncSync(fd);

    } finally {
      closeSync(fd);
    }
  }

  reserve(key, details) {
    if (this.seen.has(key)) {
      return false;
    }

    this.write({
      key,
      status: 'reserved',
      ...details
    });

    this.seen.add(key);

    return true;
  }

  mark(key, status, details = {}) {
    this.write({
      key,
      status,
      ...details
    });
  }

  // Thu gọn lịch sử ZBS.
  compact({
    retentionMs = 7 * 86_400_000,
    now = () => Date.now()
  } = {}) {

    if (!existsSync(this.path)) {
      return { kept: 0, removed: 0 };
    }

    const latest = new Map();
    let lines = 0;

    const data = readFileSync(this.path, 'utf8');

    for (const line of data.split('\n')) {
      if (!line.trim()) continue;

      lines++;

      let record;

      try {
        record = JSON.parse(line);
      } catch {
        throw new Error(
          'SendLedger JSONL bị lỗi; không thu gọn để tránh mất dữ liệu'
        );
      }

      if (
        !record ||
        typeof record.key !== 'string' ||
        !record.key
      ) {
        throw new Error(
          'SendLedger thiếu key; không thu gọn'
        );
      }

      // Chỉ giữ trạng thái mới nhất của mỗi key.
      latest.set(record.key, record);
    }

    const keep = [...latest.values()].filter(record => {

      // Reserved và uncertain không tự xóa.
      if (!['sent', 'rejected'].includes(record.status)) {
        return true;
      }

      const at = Date.parse(record.at);

      // Không xóa bản ghi thiếu thời gian hợp lệ.
      if (!Number.isFinite(at)) {
        return true;
      }

      // Giữ bản ghi chưa hết 7 ngày.
      return now() - at < retentionMs;
    });

    compactJsonl(this.path, keep);

    // Đồng bộ lại bộ nhớ RAM.
    this.seen = new Set(
      keep.map(record => record.key)
    );

    return {
      kept: keep.length,
      removed: lines - keep.length
    };
  }
}