import test from 'node:test';
import assert from 'node:assert/strict';
import { getConversationGeneration, invalidateConversationGeneration } from '../src/chatbot/conversation/locks';
import { geminiState } from '../src/chatbot/models/gemini';
import { runExpressAgent } from '../src/chatbot/express-agent/agent';

test('generation invalidation covers individual linked aliases, independent of alias-set composition', () => {
  const customerId = `generation-customer-${Date.now()}`;
  const appId = `${customerId}-app`;
  const before = getConversationGeneration([customerId, appId]);
  const next = invalidateConversationGeneration([appId]);
  assert.ok(next > before);
  assert.equal(getConversationGeneration([customerId, appId]), next);
  const nextAll = invalidateConversationGeneration([customerId, appId]);
  assert.ok(nextAll > next);
  assert.equal(getConversationGeneration([customerId]), nextAll);
});

test('Express Agent drops a Gemini result when the human-pause generation changes in flight', async (t) => {
  const previousAi = geminiState.ai;
  let resolveRequest!: (value: any) => void;
  geminiState.ai = { models: { generateContent: () => new Promise((resolve) => { resolveRequest = resolve; }) } } as any;
  let current = true;
  t.after(() => { geminiState.ai = previousAi; });

  const response = runExpressAgent({
    message: 'Need a delivery quote',
    shouldContinue: async () => current,
  });
  await new Promise((resolve) => setImmediate(resolve));
  current = false;
  resolveRequest({
    candidates: [{ content: { role: 'model', parts: [{ text: 'I can help with that.' }] } }],
    functionCalls: [],
    text: 'I can help with that.',
  });
  const result = await response;
  assert.equal('humanPauseSuperseded' in result && result.humanPauseSuperseded, true);
  assert.equal(result.reply, '');
});
