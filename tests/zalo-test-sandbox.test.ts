import './setup';
import test from 'node:test';
import assert from 'node:assert/strict';
import { clearExpressBasicSessionsForTests, ensureFormToken, getOrCreateZaloSession, getSessionByFormToken, getTestExpressSession, getZaloSessionForCrm, isCurrentSession } from '../src/chatbot/express-basic/session';
import { addAuthenticatedAliases, clearTestSessionsForTests, findTestSession, getTestSessionById, isCurrentTestSession, isPublicTestEnabled, recordTestTrace, startTestSession } from '../src/chatbot/conversation/test-session';

function withTestOwner(testSession: ReturnType<typeof startTestSession>['session']) {
  return {
    channel: 'ZALO' as const,
    mode: 'TEST' as const,
    oaId: testSession.oaId,
    customerId: testSession.customerId,
    recipientUserId: testSession.recipientUserId,
    conversationSessionId: testSession.id,
    customerAliases: testSession.aliases,
    testExpiresAt: testSession.expiresAt,
  };
}

test('#test sandbox is enabled by default and can be explicitly disabled', () => {
  const previous = process.env.ZALO_TEST_OPEN;
  try {
    delete process.env.ZALO_TEST_OPEN;
    assert.equal(isPublicTestEnabled(), true);
    process.env.ZALO_TEST_OPEN = 'false';
    assert.equal(isPublicTestEnabled(), false);
  } finally {
    if (previous === undefined) delete process.env.ZALO_TEST_OPEN;
    else process.env.ZALO_TEST_OPEN = previous;
  }
});

test('two customers receive isolated, fixed 30-minute sandbox sessions', () => {
  const previous = process.env.ZALO_TEST_OPEN;
  process.env.ZALO_TEST_OPEN = 'true';
  try {
    const a = startTestSession({ oaId: 'oa-1', customerId: 'user-a', recipientUserId: 'user-a', aliases: ['user-a'] }).session;
    const b = startTestSession({ oaId: 'oa-1', customerId: 'user-b', recipientUserId: 'user-b', aliases: ['user-b'] }).session;
    assert.notEqual(a.id, b.id);
    a.customerMessageCount = 10;
    assert.equal(b.customerMessageCount, 0);
    const first = startTestSession({ oaId: 'oa-1', customerId: 'user-a', recipientUserId: 'user-a', aliases: ['user-a'] });
    assert.equal(first.created, false);
    assert.equal(first.session.id, a.id);
    assert.equal(first.session.expiresAt, a.expiresAt);
  } finally {
    clearTestSessionsForTests();
    if (previous === undefined) delete process.env.ZALO_TEST_OPEN;
    else process.env.ZALO_TEST_OPEN = previous;
  }
});

test('TEST Express Basic namespace cannot replace or mutate the NORMAL session and tokens', () => {
  const previous = process.env.ZALO_TEST_OPEN;
  process.env.ZALO_TEST_OPEN = 'true';
  clearExpressBasicSessionsForTests();
  try {
    const normalOwner = { channel: 'ZALO' as const, oaId: 'oa-2', customerId: 'shared-user', recipientUserId: 'shared-user', conversationSessionId: 'CHAT-normal' };
    const normal = getOrCreateZaloSession(normalOwner, ['shared-user']).session;
    normal.draft.pickup = 'NORMAL pickup';
    normal.history.push({ role: 'user', content: 'normal history' });
    const normalToken = ensureFormToken(normal);
    const normalSnapshot = structuredClone(normal);

    const sandbox = startTestSession({ oaId: 'oa-2', customerId: 'shared-user', recipientUserId: 'shared-user', aliases: ['shared-user'] }).session;
    const isolated = getOrCreateZaloSession(withTestOwner(sandbox), sandbox.aliases).session;
    isolated.draft.destination = 'TEST destination';
    isolated.history.push({ role: 'user', content: 'test history' });
    const testToken = ensureFormToken(isolated);

    assert.notEqual(normal.sessionId, isolated.sessionId);
    assert.deepEqual(normal, normalSnapshot);
    assert.equal(getTestExpressSession('oa-2', sandbox.id), isolated);
    assert.equal(getZaloSessionForCrm('shared-user', sandbox.id), undefined);
    assert.equal(getSessionByFormToken(normalToken), normal);
    assert.equal(getSessionByFormToken(testToken), isolated);
  } finally {
    clearTestSessionsForTests();
    clearExpressBasicSessionsForTests();
    if (previous === undefined) delete process.env.ZALO_TEST_OPEN;
    else process.env.ZALO_TEST_OPEN = previous;
  }
});

test('destroy and fixed expiry revoke sandbox session, Express state and form token', () => {
  const previous = process.env.ZALO_TEST_OPEN;
  process.env.ZALO_TEST_OPEN = 'true';
  clearExpressBasicSessionsForTests();
  try {
    const normalOwner = { channel: 'ZALO' as const, oaId: 'oa-3', customerId: 'same', recipientUserId: 'same', conversationSessionId: 'CHAT-normal-3' };
    const normal = getOrCreateZaloSession(normalOwner, ['same']).session;
    const normalSessionId = normal.sessionId;
    const normalToken = ensureFormToken(normal);
    const sandbox = startTestSession({ oaId: 'oa-3', customerId: 'same', recipientUserId: 'same', aliases: ['same'] }).session;
    const isolated = getOrCreateZaloSession(withTestOwner(sandbox), sandbox.aliases).session;
    const testToken = ensureFormToken(isolated);
    sandbox.expiresAt = Date.now() - 1;

    assert.equal(getTestSessionById(sandbox.id), undefined);
    assert.equal(isCurrentSession(isolated), false);
    assert.equal(getSessionByFormToken(testToken), undefined);
    assert.equal(getSessionByFormToken(normalToken), normal);
    assert.equal(getTestExpressSession('oa-3', sandbox.id), undefined);

    const replacement = startTestSession({ oaId: 'oa-3', customerId: 'same', recipientUserId: 'same', aliases: ['same'] });
    assert.equal(replacement.created, true);
    assert.notEqual(replacement.session.id, sandbox.id);
    assert.equal(normal.sessionId, normalSessionId);
    assert.equal(getSessionByFormToken(normalToken), normal);
  } finally {
    clearTestSessionsForTests();
    clearExpressBasicSessionsForTests();
    if (previous === undefined) delete process.env.ZALO_TEST_OPEN;
    else process.env.ZALO_TEST_OPEN = previous;
  }
});

test('authenticated alias additions reject collisions instead of merging two test sessions', () => {
  const previous = process.env.ZALO_TEST_OPEN;
  process.env.ZALO_TEST_OPEN = 'true';
  try {
    const a = startTestSession({ oaId: 'oa-4', customerId: 'a', recipientUserId: 'a', aliases: ['a'] }).session;
    startTestSession({ oaId: 'oa-4', customerId: 'b', recipientUserId: 'b', aliases: ['b'] });
    assert.throws(() => addAuthenticatedAliases(a, ['b']), /TEST_SESSION_OWNER_CONFLICT/);
    assert.equal(findTestSession('oa-4', ['a'])?.id, a.id);
  } finally {
    clearTestSessionsForTests();
    if (previous === undefined) delete process.env.ZALO_TEST_OPEN;
    else process.env.ZALO_TEST_OPEN = previous;
  }
});

test('test trace events are retained per session, redact form tokens, and are cleared on expiry', () => {
  const previous = process.env.ZALO_TEST_OPEN;
  process.env.ZALO_TEST_OPEN = 'true';
  try {
    const session = startTestSession({ oaId: 'oa-trace', customerId: 'trace-user', recipientUserId: 'trace-user', aliases: ['trace-user'] }).session;
    for (let index = 0; index < 12; index += 1) {
      recordTestTrace(session, {
        source: index % 2 ? 'FORM' : 'CHAT',
        deliveryStatus: index % 2 ? 'NOT_APPLICABLE' : 'SENT',
        customerMessage: `message-${index}`,
        aiTrace: { steps: [{ node: 'final', detail: { formUrl: `https://example.test/form?t=${'a'.repeat(64)}` } }] },
      });
    }

    assert.equal(session.traceEvents.length, 12);
    assert.equal(session.traceEvents[0].customerMessage, 'message-0');
    assert.equal(session.traceEvents[11].source, 'FORM');
    assert.equal(JSON.stringify(session.traceEvents).includes('a'.repeat(64)), false);

    session.expiresAt = Date.now() - 1;
    assert.equal(isCurrentTestSession(session), false);
    assert.equal(session.traceEvents.length, 0);
    recordTestTrace(session, { source: 'CONTROL', deliveryStatus: 'SUPPRESSED' });
    assert.equal(session.traceEvents.length, 0);
  } finally {
    clearTestSessionsForTests();
    if (previous === undefined) delete process.env.ZALO_TEST_OPEN;
    else process.env.ZALO_TEST_OPEN = previous;
  }
});
