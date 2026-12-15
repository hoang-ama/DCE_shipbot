import React, { useEffect, useState } from 'react';
import { ExpressBasicContextView, type ExpressBasicContextState } from './ExpressBasicContextView';

type Props = { userId: string; conversationSessionId: string };

export function ZaloExpressContextPanel({ userId, conversationSessionId }: Props) {
  const [state, setState] = useState<ExpressBasicContextState | null>(null);
  const [syncState, setSyncState] = useState('Đang tải thông tin vận chuyển...');

  useEffect(() => {
    let active = true;
    let timer: number | undefined;
    let controller: AbortController | undefined;
    setState(null);
    setSyncState('Đang tải thông tin vận chuyển...');
    if (!userId || !conversationSessionId) {
      setSyncState('Khách hàng chưa có phiên Express Basic.');
      return () => { active = false; };
    }

    const poll = async () => {
      try {
        if (document.visibilityState !== 'visible') return;
        controller = new AbortController();
        const query = new URLSearchParams({ sessionId: conversationSessionId });
        const response = await fetch(`/api/crm/customers/${encodeURIComponent(userId)}/express-context?${query}`, {
          cache: 'no-store', signal: controller.signal,
        });
        if (!active) return;
        if (response.status === 404) {
          setState(null);
          setSyncState('Chưa có dữ liệu Express Basic.');
          return;
        }
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const result = await response.json();
        if (!active) return;
        if (!result.draft || typeof result.draft !== 'object' || !Array.isArray(result.draft.items) || !Number.isSafeInteger(result.version)) {
          throw new Error('INVALID_EXPRESS_CONTEXT');
        }
        setState({ formSent: Boolean(result.formSent), closed: Boolean(result.closed), intent: result.intent || null,
          draft: result.draft, draftVersion: result.version, validation: result.validation,
          quoteHistory: Array.isArray(result.quoteHistory) ? result.quoteHistory : [] });
        setSyncState(`Đồng bộ · v${result.version}`);
      } catch {
        if (active) setSyncState('Mất kết nối hoặc không thể tải dữ liệu mới.');
      } finally {
        if (active) timer = window.setTimeout(() => { void poll(); }, 3_000);
      }
    };
    void poll();
    return () => { active = false; controller?.abort(); if (timer !== undefined) window.clearTimeout(timer); };
  }, [userId, conversationSessionId]);

  if (!state) return <section className="flex h-full items-center justify-center rounded-2xl border bg-white p-6"><p className="text-sm text-slate-500">{syncState}</p></section>;
  return <ExpressBasicContextView state={state} syncState={syncState} mode="ZALO" />;
}
