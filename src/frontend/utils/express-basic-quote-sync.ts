export interface ExpressBasicQuoteSyncIdentity {
  source: 'CHAT' | 'FORM';
  quoteVersion: number;
  draftVersion?: number;
}

export interface ExpressBasicQuoteSessionIdentity {
  experimentId: string;
  sessionId: string;
  draftVersion: number;
}

/** CHAT workflow quotes and FORM quotes are mirrored from polling into the chat. */
export function shouldSyncExpressBasicQuoteToChat(quote: ExpressBasicQuoteSyncIdentity): boolean {
  return (quote.source === 'CHAT' || quote.source === 'FORM')
    && Number.isInteger(quote.quoteVersion) && quote.quoteVersion > 0;
}

export function isCurrentExpressBasicQuote(
  quote: ExpressBasicQuoteSyncIdentity,
  quoteSession: ExpressBasicQuoteSessionIdentity,
  current: ExpressBasicQuoteSessionIdentity,
): boolean {
  return shouldSyncExpressBasicQuoteToChat(quote)
    && quote.draftVersion === quoteSession.draftVersion
    && quoteSession.experimentId === current.experimentId
    && quoteSession.sessionId === current.sessionId
    && quoteSession.draftVersion === current.draftVersion;
}

/** Message identity deduplicates polling by experiment, session, and quote version. */
export function expressBasicQuoteChatMessageId(experimentId: string, quoteVersion: number, sessionId?: string): string {
  return sessionId
    ? `main-test-quote-${experimentId}-${sessionId}-${quoteVersion}`
    : `main-test-quote-${experimentId}-${quoteVersion}`;
}

export function expressBasicQuoteChatMessagePrefix(experimentId: string, sessionId: string): string {
  return `main-test-quote-${experimentId}-${sessionId}-`;
}

export function shouldAppendExpressBasicQuoteMessage(existingMessageIds: string[], messageId: string): boolean {
  return !existingMessageIds.includes(messageId);
}
