import './setup';
import assert from 'node:assert/strict';
import test from 'node:test';
import { chatbotAI } from '../src/config/chatbot-ai';
import { ChainError } from '../src/chatbot/chains/trace';
import { geminiState } from '../src/chatbot/models/gemini';
import { callGemini, ThinkingLevel } from '../src/chatbot/services/gemini-client';

test('callGemini defaults to LOW and accepts the legacy positional or options thinking level', async () => {
  const original = geminiState.ai;
  const configs: Array<Record<string, any>> = [];
  geminiState.ai = { models: { generateContent: async (request: any) => {
    configs.push(request.config);
    return { text: '{"intent":"GREETING"}', usageMetadata: { thoughtsTokenCount: 1, promptTokenCount: 4, candidatesTokenCount: 3, totalTokenCount: 8 } };
  } } } as any;
  try {
    await callGemini('system', {}, {});
    await callGemini('system', {}, {}, ThinkingLevel.MINIMAL);
    await callGemini('system', {}, {}, { thinkingLevel: ThinkingLevel.MINIMAL });
    assert.equal(configs[0].thinkingConfig.thinkingLevel, ThinkingLevel.LOW);
    assert.equal(configs[1].thinkingConfig.thinkingLevel, ThinkingLevel.MINIMAL);
    assert.equal(configs[2].thinkingConfig.thinkingLevel, ThinkingLevel.MINIMAL);
  } finally { geminiState.ai = original; }
});

test('callGemini timeout preserves request configuration and code', async () => {
  const originalClient = geminiState.ai;
  const originalTimeout = chatbotAI.gemini.timeoutMs;
  geminiState.ai = { models: { generateContent: async () => new Promise(() => {}) } } as any;
  chatbotAI.gemini.timeoutMs = 5;
  try {
    await assert.rejects(callGemini('system', {}, {}, ThinkingLevel.MINIMAL), (error: unknown) => {
      assert.ok(error instanceof ChainError);
      assert.equal(error.code, 'GEMINI_TIMEOUT');
      assert.deepEqual(error.detail.requestConfig, {
        model: chatbotAI.gemini.model,
        thinkingLevel: ThinkingLevel.MINIMAL,
        timeoutMs: 5,
        temperature: 0.1,
        responseMimeType: 'application/json',
      });
      return true;
    });
  } finally {
    geminiState.ai = originalClient;
    chatbotAI.gemini.timeoutMs = originalTimeout;
  }
});

test('callGemini accepts per-call model and timeout overrides', async () => {
  const original = geminiState.ai;
  const configs: Array<Record<string, any>> = [];
  geminiState.ai = { models: { generateContent: async (request: any) => {
    configs.push({ model: request.model, ...request.config });
    return { text: '{"valid":true,"reply":"ok"}', usageMetadata: {} };
  } } } as any;
  try {
    const result = await callGemini('system', {}, {}, { model: 'gemini-3.1-flash-lite', thinkingLevel: ThinkingLevel.MINIMAL, timeoutMs: 30_000 });
    assert.equal(configs[0].model, 'gemini-3.1-flash-lite');
    assert.equal(configs[0].thinkingConfig.thinkingLevel, ThinkingLevel.MINIMAL);
    assert.equal((result.detail.requestConfig as any).timeoutMs, 30_000);
  } finally { geminiState.ai = original; }
});
