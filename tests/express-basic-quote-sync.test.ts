import './setup';
import assert from 'node:assert/strict';
import test from 'node:test';
import { expressBasicQuoteChatMessageId, shouldSyncExpressBasicQuoteToChat } from '../src/frontend/utils/express-basic-quote-sync';

test('only FORM quotes are mirrored by polling; message identity deduplicates per experiment and quote version', () => {
  assert.equal(shouldSyncExpressBasicQuoteToChat({ source: 'CHAT', quoteVersion: 1 }), false);
  assert.equal(shouldSyncExpressBasicQuoteToChat({ source: 'FORM', quoteVersion: 1 }), true);
  assert.equal(expressBasicQuoteChatMessageId('experiment-a', 2), 'main-test-quote-experiment-a-2');
  assert.equal(expressBasicQuoteChatMessageId('experiment-a', 2), expressBasicQuoteChatMessageId('experiment-a', 2));
  assert.notEqual(expressBasicQuoteChatMessageId('experiment-a', 2), expressBasicQuoteChatMessageId('experiment-b', 2));
  assert.notEqual(expressBasicQuoteChatMessageId('experiment-a', 2), expressBasicQuoteChatMessageId('experiment-a', 3));
});
