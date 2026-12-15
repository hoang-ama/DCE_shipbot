import './setup';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import express from 'express';
import test from 'node:test';
import { expressBasicRouter } from '../src/chatbot/express-basic/routes';
import { buildGeminiFailureReply } from '../src/chatbot/express-basic/failure-reply';
import { clearExpressBasicSessionsForTests, getExperimentSession } from '../src/chatbot/express-basic/session';

test('Web Test returns the Gemini failure fallback once and suppresses later turns in that session', async () => {
  clearExpressBasicSessionsForTests();
  const app = express();
  app.use(express.json());
  app.use(expressBasicRouter);
  const server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const experimentId = `web-pause-${Date.now()}`;
  const base = `http://127.0.0.1:${address.port}`;
  try {
    const firstResponse = await fetch(`${base}/api/express-basic/playground`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ experimentId, messageId: 'first', message: 'Chào bạn' }),
    });
    assert.equal(firstResponse.status, 200);
    const first = await firstResponse.json() as any;
    assert.equal(first.paused, true);
    const session = getExperimentSession(experimentId);
    assert.ok(session);
    assert.equal(first.reply, buildGeminiFailureReply(session));
    assert.equal(first.geminiFailureCode, 'GEMINI_NO_CLIENT');
    assert.equal(session.isPaused, true);
    assert.equal(session.pauseReason, 'GEMINI_FAILURE');
    assert.deepEqual(session.history.map((entry) => entry.role), ['user', 'model']);

    const secondResponse = await fetch(`${base}/api/express-basic/playground`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ experimentId, messageId: 'second', message: 'Xin chào lại' }),
    });
    assert.equal(secondResponse.status, 200);
    const second = await secondResponse.json() as any;
    assert.equal(second.paused, true);
    assert.equal(second.suppressed, true);
    assert.equal(second.reply, '');
    assert.equal(second.aiTrace.steps[0].reason, 'GEMINI_FAILURE_SESSION_LOCKED');
    assert.deepEqual(session.history.map((entry) => entry.role), ['user', 'model', 'user']);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    clearExpressBasicSessionsForTests();
  }
});
