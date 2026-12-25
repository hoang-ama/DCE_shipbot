import fs from 'node:fs';
import path from 'node:path';
import type { QuoteCodeCounter, QuoteWorkflowState, QuoteWorkflowStore } from './types';

interface PersistedWorkflowFile {
  states: QuoteWorkflowState[];
  quoteCodeCounter?: QuoteCodeCounter | null;
}

function isQuoteCodeCounter(value: unknown): value is QuoteCodeCounter {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return typeof record.dateKey === 'string'
    && /^\d{4}-\d{2}-\d{2}$/u.test(record.dateKey)
    && typeof record.lastSequence === 'number'
    && Number.isInteger(record.lastSequence)
    && record.lastSequence >= 0;
}

/** Atomic, owner-only persistence for production and isolated Web Chat Test workflows. */
export function createQuoteWorkflowFileStore(filePath: string): QuoteWorkflowStore {
  const file = path.resolve(filePath);
  let lastStates: QuoteWorkflowState[] = [];
  let lastCounter: QuoteCodeCounter | null = null;

  const readFile = (): PersistedWorkflowFile => {
    try {
      const value: unknown = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (Array.isArray(value)) return { states: value as QuoteWorkflowState[], quoteCodeCounter: null };
      if (value && typeof value === 'object' && Array.isArray((value as PersistedWorkflowFile).states)) {
        const record = value as PersistedWorkflowFile;
        return {
          states: record.states,
          quoteCodeCounter: isQuoteCodeCounter(record.quoteCodeCounter) ? record.quoteCodeCounter : null,
        };
      }
      return { states: [], quoteCodeCounter: null };
    } catch (error: any) {
      if (error?.code === 'ENOENT') return { states: [], quoteCodeCounter: null };
      console.error(`[QUOTE_WORKFLOW_STORAGE_LOAD_FAILED] file=${file} error=${error?.message || error}`);
      throw error;
    }
  };

  const writeFile = (states: QuoteWorkflowState[], quoteCodeCounter: QuoteCodeCounter | null): void => {
    const temporary = `${file}.${process.pid}.tmp`;
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      const payload: PersistedWorkflowFile = quoteCodeCounter
        ? { states, quoteCodeCounter }
        : { states };
      fs.writeFileSync(temporary, JSON.stringify(payload), { mode: 0o600 });
      fs.chmodSync(temporary, 0o600);
      fs.renameSync(temporary, file);
      fs.chmodSync(file, 0o600);
    } catch (error: any) {
      console.error(`[QUOTE_WORKFLOW_STORAGE_SAVE_FAILED] file=${file} error=${error?.message || error}`);
      throw error;
    }
  };

  return {
    load() {
      const loaded = readFile();
      lastStates = loaded.states;
      lastCounter = loaded.quoteCodeCounter ?? null;
      return loaded.states;
    },
    save(states) {
      lastStates = states;
      writeFile(states, lastCounter);
    },
    loadQuoteCodeCounter() {
      const loaded = readFile();
      lastCounter = loaded.quoteCodeCounter ?? null;
      return lastCounter;
    },
    saveQuoteCodeCounter(counter) {
      lastCounter = counter;
      writeFile(lastStates, counter);
    },
  };
}
