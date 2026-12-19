import './setup';
import assert from 'node:assert/strict';
import test from 'node:test';
import { expressBasicQuoteChatMessageId, shouldAppendExpressBasicQuoteMessage, shouldSyncExpressBasicQuoteToChat } from '../src/frontend/utils/express-basic-quote-sync';

test('CHAT workflow and FORM quotes are mirrored by polling with session-aware message identity', () => {
  assert.equal(shouldSyncExpressBasicQuoteToChat({ source: 'CHAT', quoteVersion: 1 }), true);
  assert.equal(shouldSyncExpressBasicQuoteToChat({ source: 'FORM', quoteVersion: 1 }), true);
  assert.equal(expressBasicQuoteChatMessageId('experiment-a', 2), 'main-test-quote-experiment-a-2');
  assert.equal(expressBasicQuoteChatMessageId('experiment-a', 2), expressBasicQuoteChatMessageId('experiment-a', 2));
  assert.notEqual(expressBasicQuoteChatMessageId('experiment-a', 2), expressBasicQuoteChatMessageId('experiment-b', 2));
  assert.notEqual(expressBasicQuoteChatMessageId('experiment-a', 2), expressBasicQuoteChatMessageId('experiment-a', 3));
  assert.notEqual(expressBasicQuoteChatMessageId('experiment-a', 2, 'session-one'), expressBasicQuoteChatMessageId('experiment-a', 2, 'session-two'));
  const ids: string[] = [];
  const messageId = expressBasicQuoteChatMessageId('experiment-a', 2, 'session-one');
  for (let i = 0; i < 3; i++) if (shouldAppendExpressBasicQuoteMessage(ids, messageId)) ids.push(messageId);
  assert.deepEqual(ids, [messageId]);
});
