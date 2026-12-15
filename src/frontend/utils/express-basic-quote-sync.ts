export interface ExpressBasicQuoteSyncIdentity {
  source: 'CHAT' | 'FORM';
  quoteVersion: number;
}

/** Only form-originated quotes are mirrored from polling into the chat. */
export function shouldSyncExpressBasicQuoteToChat(quote: ExpressBasicQuoteSyncIdentity): boolean {
  return quote.source === 'FORM';
}

/** Message identity also acts as the experimentId + quoteVersion dedup key. */
export function expressBasicQuoteChatMessageId(experimentId: string, quoteVersion: number): string {
  return `main-test-quote-${experimentId}-${quoteVersion}`;
}
