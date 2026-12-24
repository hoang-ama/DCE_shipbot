import fs from 'node:fs';
import path from 'node:path';
import type { QuoteWorkflowState, QuoteWorkflowStore } from './types';

/** Atomic, owner-only persistence for production and isolated Web Chat Test workflows. */
export function createQuoteWorkflowFileStore(filePath: string): QuoteWorkflowStore {
  const file = path.resolve(filePath);
  return {
    load() {
      try {
        const value: unknown = JSON.parse(fs.readFileSync(file, 'utf8'));
        return Array.isArray(value) ? value as QuoteWorkflowState[] : [];
      } catch (error: any) {
        if (error?.code === 'ENOENT') return [];
        console.error(`[QUOTE_WORKFLOW_STORAGE_LOAD_FAILED] file=${file} error=${error?.message || error}`);
        throw error;
      }
    },
    save(states) {
      const temporary = `${file}.${process.pid}.tmp`;
      try {
        fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
        fs.writeFileSync(temporary, JSON.stringify(states), { mode: 0o600 });
        fs.chmodSync(temporary, 0o600);
        fs.renameSync(temporary, file);
        fs.chmodSync(file, 0o600);
      } catch (error: any) {
        console.error(`[QUOTE_WORKFLOW_STORAGE_SAVE_FAILED] file=${file} error=${error?.message || error}`);
        throw error;
      }
    },
  };
}
