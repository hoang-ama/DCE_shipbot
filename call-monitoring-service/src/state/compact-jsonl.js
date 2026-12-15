import { randomUUID } from 'node:crypto';
import {
  closeSync,
  fsyncSync,
  openSync,
  renameSync,
  unlinkSync,
  writeFileSync
} from 'node:fs';

// Ghi file tạm, sau đó thay thế file cũ.
export function compactJsonl(path, records) {
  const temp = `${path}.${randomUUID()}.tmp`;
  let fd;

  try {
    fd = openSync(temp, 'wx', 0o600);

    const data = records
      .map(item => JSON.stringify(item))
      .join('\n');

    writeFileSync(fd, data + (records.length ? '\n' : ''));

    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;

    renameSync(temp, path);

  } catch (error) {
    if (fd !== undefined) closeSync(fd);

    try {
      unlinkSync(temp);
    } catch {}

    throw error;
  }
}