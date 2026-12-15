import { existsSync, readFileSync, writeFileSync, renameSync, unlinkSync, chmodSync, openSync, closeSync, fsyncSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

const KEYS = ['ZBS_ACCESS_TOKEN', 'ZBS_REFRESH_TOKEN', 'ZBS_ACCESS_TOKEN_ISSUED_AT'];

/** Read just the ZBS secrets from the actual .env on disk; never print them. */
export function readEnvTokens(envPath) {
  const path = resolve(envPath);
  if (!existsSync(path)) throw new Error('Không tìm thấy .env để lưu ZBS tokens');
  const contents = readFileSync(path, 'utf8');
  const result = {};
  for (const line of contents.split(/\r?\n/)) {
    const m = line.match(/^\s*(ZBS_ACCESS_TOKEN|ZBS_REFRESH_TOKEN|ZBS_ACCESS_TOKEN_ISSUED_AT)\s*=\s*(.*?)\s*$/);
    if (!m) continue;
    if (Object.hasOwn(result, m[1])) throw new Error(`Trùng biến ${m[1]} trong .env`);
    let value = m[2];
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    result[m[1]] = value;
  }
  return {
    accessToken: result.ZBS_ACCESS_TOKEN || '',
    refreshToken: result.ZBS_REFRESH_TOKEN || '',
    issuedAt: result.ZBS_ACCESS_TOKEN_ISSUED_AT || '',
  };
}

/**
 * Replace the full OA token pair and issue timestamp in one atomic .env rename.
 * Any other .env fields (AMI, Portal JWT, comments, etc.) are preserved exactly.
 * A single live process is required (scripts/run.sh already holds flock).
 */
export function persistEnvTokenPair(envPath, { accessToken, refreshToken, issuedAt }) {
  const path = resolve(envPath);
  if (!existsSync(path)) throw new Error('Không tìm thấy .env; từ chối ghi token');
  const values = {
    ZBS_ACCESS_TOKEN: accessToken,
    ZBS_REFRESH_TOKEN: refreshToken,
    ZBS_ACCESS_TOKEN_ISSUED_AT: issuedAt,
  };
  for (const key of KEYS) {
    if (typeof values[key] !== 'string' || !values[key] || /[\r\n]/.test(values[key])) {
      throw new Error(`Giá trị ${key} không hợp lệ`);
    }
  }
  const old = readFileSync(path, 'utf8');
  const newLine = old.includes('\r\n') ? '\r\n' : '\n';
  let updated = old;
  for (const key of KEYS) {
    const matcher = new RegExp(`^[ \t]*${key}[ \t]*=.*$`, 'gm');
    const matches = [...updated.matchAll(matcher)];
    if (matches.length > 1) throw new Error(`Trùng biến ${key} trong .env; từ chối ghi đè`);
    if (matches.length === 1) {
      updated = updated.replace(matcher, `${key}=${values[key]}`);
    } else {
      if (updated && !updated.endsWith('\n')) updated += newLine;
      updated += `${key}=${values[key]}${newLine}`;
    }
  }
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
  try {
    writeFileSync(tmp, updated, { mode: 0o600, flag: 'wx' });
    const fd = openSync(tmp, 'r');
    try { fsyncSync(fd); } finally { closeSync(fd); }
    renameSync(tmp, path);
    chmodSync(path, 0o600);
    // Persist directory rename metadata when supported by the underlying FS.
    const dir = openSync(dirname(path), 'r');
    try { fsyncSync(dir); } finally { closeSync(dir); }
  } finally {
    if (existsSync(tmp)) unlinkSync(tmp);
  }
}
