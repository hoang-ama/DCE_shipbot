import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';

export function createZbsRuntimeState({ file, defaultEnabled, emit = () => {} }) {
  let enabled = Boolean(defaultEnabled);

  if (existsSync(file)) {
    try {
      const saved = JSON.parse(readFileSync(file, 'utf8'));
      if (typeof saved.enabled !== 'boolean') throw new Error('Invalid ZBS state');
      enabled = saved.enabled;
    } catch {
      enabled = false;
      emit('error', 'Không đọc được ZBS runtime state; chuyển sang DRY RUN.');
    }
  }

  return {
    getEnabled() { return enabled; },
    setEnabled(value) {
      if (typeof value !== 'boolean') throw new TypeError('enabled must be a boolean');
      // Keep the in-memory value safe even if persisting OFF fails.
      if (!value) enabled = false;
      mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      const temporary = `${file}.tmp`;
      writeFileSync(temporary, JSON.stringify({ enabled: value, updatedAt: new Date().toISOString() }), { mode: 0o600 });
      renameSync(temporary, file);
      enabled = value;
      return enabled;
    },
  };
}
