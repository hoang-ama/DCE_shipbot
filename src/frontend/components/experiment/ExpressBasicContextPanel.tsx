import React, { useEffect, useRef, useState } from 'react';
import { shouldSyncExpressBasicQuoteToChat } from '../../utils/express-basic-quote-sync';
import type { ExpressBasicQuoteSessionIdentity } from '../../utils/express-basic-quote-sync';
import { ExpressBasicContextView, type ExpressBasicContextState, type ExpressBasicQuoteView } from '../express-basic/ExpressBasicContextView';

export type { ExpressBasicQuoteView };
type State = ExpressBasicContextState;

type Props = {
  experimentId: string;
  state: State;
  onDraftUpdate: (next: Partial<State>) => void;
  onReset: () => void;
  onQuoteAvailable: (quote: ExpressBasicQuoteView, identity: ExpressBasicQuoteSessionIdentity) => void;
};

export function ExpressBasicContextPanel({ experimentId, state, onDraftUpdate, onReset, onQuoteAvailable }: Props) {
  const updateRef = useRef(onDraftUpdate);
  const quoteRef = useRef(onQuoteAvailable);
  const [syncState, setSyncState] = useState('Đang kết nối');
  useEffect(() => { updateRef.current = onDraftUpdate; }, [onDraftUpdate]);
  useEffect(() => { quoteRef.current = onQuoteAvailable; }, [onQuoteAvailable]);
  useEffect(() => {
    if (state.closed) { setSyncState('Phiên đã kết thúc'); return; }
    let active = true;
    let timer: number | undefined;
    const poll = async () => {
      try {
        if (document.visibilityState !== 'visible') return;
        const response = await fetch(`/api/express-basic/session/${encodeURIComponent(experimentId)}`, { cache: 'no-store' });
        if (response.status === 404) {
          if (active) {
            updateRef.current({ experimentId, sessionId: '', draftVersion: 0, quoteHistory: [] });
            setSyncState('Chưa có dữ liệu phiên');
          }
          return;
        }
        if (!response.ok) throw new Error('SESSION_READ_FAILED');
        const result = await response.json();
        if (!active) return;
        if (result.experimentId !== experimentId || typeof result.sessionId !== 'string' || !Number.isInteger(result.version)) return;
        updateRef.current({ formSent: Boolean(result.formSent), closed: Boolean(result.closed), intent: result.intent || null,
          experimentId, sessionId: result.sessionId, draft: result.draft, draftVersion: result.version,
          validation: result.validation, quoteHistory: result.quoteHistory || [] });
        const quote = Array.isArray(result.quoteHistory) ? result.quoteHistory.at(-1) as ExpressBasicQuoteView | undefined : undefined;
        if (quote?.reply && quote.draftVersion === result.version && shouldSyncExpressBasicQuoteToChat(quote)) {
          quoteRef.current(quote, { experimentId, sessionId: result.sessionId, draftVersion: result.version });
        }
        setSyncState(`Đồng bộ · v${result.version}`);
      } catch { if (active) setSyncState('Không thể đồng bộ'); }
      finally { if (active) timer = window.setTimeout(() => { void poll(); }, 3_000); }
    };
    void poll();
    return () => { active = false; if (timer !== undefined) window.clearTimeout(timer); };
  }, [experimentId, state.closed]);

  return <ExpressBasicContextView state={state} syncState={syncState} mode="EXPERIMENT" onReset={onReset} />;
}
