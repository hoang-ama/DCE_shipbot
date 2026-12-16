import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';

export function createAmiProcessingState({ file, defaultEnabled, emit = () => {} }) {
  let enabled = Boolean(defaultEnabled);

  if (existsSync(file)) {
    try {
      const saved = JSON.parse(readFileSync(file, 'utf8'));
      if (typeof saved.enabled !== 'boolean') throw new Error('Invalid AMI processing state');
      enabled = saved.enabled;
    } catch {
      enabled = false;
      emit('error', 'Không đọc được AMI processing state; tạm dừng xử lý sự kiện để an toàn.');
    }
  }

  return {
    getEnabled() { return enabled; },
    setEnabled(value) {
      if (typeof value !== 'boolean') throw new TypeError('enabled must be a boolean');
      // OFF takes effect immediately, even if persistence later fails.
      if (!value) enabled = false;
      mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      const temporary = `${file}.tmp`;
      try {
        writeFileSync(temporary, JSON.stringify({ enabled: value, updatedAt: new Date().toISOString() }), { mode: 0o600 });
        renameSync(temporary, file);
      } catch (error) {
        if (!value) enabled = false;
        throw error;
      }
      enabled = value;
      return enabled;
    },
  };
}
