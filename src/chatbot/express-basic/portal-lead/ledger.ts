import fs from 'node:fs';
import path from 'node:path';
import type { ZaloLeadLedgerEntry, ZaloLeadLedgerStore } from './types';

interface PersistedLedgerFile {
  entries: ZaloLeadLedgerEntry[];
}

export const DEFAULT_ZALO_LEAD_LEDGER_PATH = path.resolve(process.cwd(), '.express_basic_zalo_lead_ledger.json');

/** Atomic, owner-only JSON ledger isolated strictly for Zalo Express Basic sessions.
 * Never reads or writes call-monitoring-service/data/lead-ledger.jsonl. */
export function createZaloLeadFileLedger(filePath = DEFAULT_ZALO_LEAD_LEDGER_PATH): ZaloLeadLedgerStore {
  const file = path.resolve(filePath);
  let cache: Map<string, ZaloLeadLedgerEntry> | null = null;

  const ensureLoaded = (): Map<string, ZaloLeadLedgerEntry> => {
    if (cache) return cache;
    const map = new Map<string, ZaloLeadLedgerEntry>();
    try {
      const parsed: unknown = JSON.parse(fs.readFileSync(file, 'utf8'));
      const entries = Array.isArray(parsed)
        ? parsed
        : parsed && typeof parsed === 'object' && Array.isArray((parsed as PersistedLedgerFile).entries)
          ? (parsed as PersistedLedgerFile).entries
          : [];
      for (const entry of entries) {
        if (entry && typeof entry === 'object' && typeof (entry as ZaloLeadLedgerEntry).key === 'string') {
          map.set((entry as ZaloLeadLedgerEntry).key, entry as ZaloLeadLedgerEntry);
        }
      }
    } catch (error: any) {
      if (error?.code !== 'ENOENT') {
        console.error(`[ZALO_PORTAL_LEAD_LEDGER_LOAD_FAILED] file=${file} error=${error?.message || error}`);
        throw error;
      }
    }
    cache = map;
    return map;
  };

  const persist = (map: Map<string, ZaloLeadLedgerEntry>): void => {
    const tmp = `${file}.${process.pid}.tmp`;
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const payload: PersistedLedgerFile = { entries: [...map.values()] };
    fs.writeFileSync(tmp, JSON.stringify(payload, null, 2), { mode: 0o600 });
    fs.chmodSync(tmp, 0o600);
    fs.renameSync(tmp, file);
    fs.chmodSync(file, 0o600);
  };

  return {
    get(key) {
      const entry = ensureLoaded().get(key);
      return entry ? structuredClone(entry) : undefined;
    },
    set(entry) {
      const map = ensureLoaded();
      map.set(entry.key, structuredClone(entry));
      persist(map);
    },
    list() {
      return [...ensureLoaded().values()].map((e) => structuredClone(e));
    },
  };
}

export function createMemoryZaloLeadLedger(): ZaloLeadLedgerStore {
  const map = new Map<string, ZaloLeadLedgerEntry>();
  return {
    get(key) {
      const entry = map.get(key);
      return entry ? structuredClone(entry) : undefined;
    },
    set(entry) {
      map.set(entry.key, structuredClone(entry));
    },
    list() {
      return [...map.values()].map((e) => structuredClone(e));
    },
  };
}
