import test from 'node:test';
import assert from 'node:assert/strict';
import { createZaloWebhookRelay } from '../src/modules/zalo/webhook-relay';

const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

test('relay is a no-op when no forward URL is configured', () => {
  let calls = 0;
  const relay = createZaloWebhookRelay({
    forwardUrl: '',
    relaySecret: 'secret',
    fetchImpl: (async () => { calls += 1; return new Response(null, { status: 200 }); }) as typeof fetch,
  });

  relay.schedule({ event_name: 'user_send_text' });
  assert.equal(calls, 0);
  assert.equal(relay.getInFlightCount(), 0);
});

test('relay sends an unchanged payload with the configured bearer secret', async () => {
  const payload = { event_name: 'user_send_text', message: { text: 'hello' } };
  let request: { input: RequestInfo | URL; init?: RequestInit } | undefined;
  const relay = createZaloWebhookRelay({
    forwardUrl: 'http://test-bot/api/internal/zalo/webhook',
    relaySecret: 'shared-secret',
    fetchImpl: (async (input, init) => {
      request = { input, init };
      return new Response(null, { status: 202 });
    }) as typeof fetch,
  });

  relay.schedule(payload);
  await flush();
  assert.equal(String(request?.input), 'http://test-bot/api/internal/zalo/webhook');
  assert.equal(request?.init?.method, 'POST');
  assert.equal(new Headers(request?.init?.headers).get('authorization'), 'Bearer shared-secret');
  assert.equal(new Headers(request?.init?.headers).get('content-type'), 'application/json');
  assert.equal(request?.init?.body, JSON.stringify(payload));
  assert.equal(relay.getInFlightCount(), 0);
});

test('missing relay secret is logged without a request', () => {
  const logs: string[] = [];
  let calls = 0;
  const relay = createZaloWebhookRelay({
    forwardUrl: 'http://test-bot/api/internal/zalo/webhook',
    relaySecret: '',
    fetchImpl: (async () => { calls += 1; return new Response(null, { status: 200 }); }) as typeof fetch,
    log: (_level, message) => logs.push(message),
  });

  relay.schedule({ private: 'payload' });
  assert.equal(calls, 0);
  assert.equal(logs.length, 1);
  assert.match(logs[0], /secret is missing/);
  assert.doesNotMatch(logs[0], /payload|Bearer/);
});

test('relay failures are contained and logs do not include request data or secret', async () => {
  const logs: string[] = [];
  const relay = createZaloWebhookRelay({
    forwardUrl: 'http://test-bot/api/internal/zalo/webhook',
    relaySecret: 'do-not-log-this',
    fetchImpl: (async () => new Response(null, { status: 503 })) as typeof fetch,
    log: (_level, message) => logs.push(message),
  });
  relay.schedule({ sensitive: 'customer data' });
  await flush();
  assert.match(logs[0], /HTTP 503/);
  assert.doesNotMatch(logs.join('\n'), /do-not-log-this|customer data/);
  assert.equal(relay.getInFlightCount(), 0);

  const networkFailure = createZaloWebhookRelay({
    forwardUrl: 'http://test-bot/api/internal/zalo/webhook',
    relaySecret: 'do-not-log-this',
    fetchImpl: (async () => { throw Object.assign(new Error('includes customer payload'), { cause: { code: 'ECONNREFUSED' } }); }) as typeof fetch,
    log: (_level, message) => logs.push(message),
  });
  networkFailure.schedule({ sensitive: 'customer data' });
  await flush();
  assert.match(logs.at(-1) || '', /ECONNREFUSED/);
  assert.doesNotMatch(logs.join('\n'), /do-not-log-this|customer data|includes customer payload/);
  assert.equal(networkFailure.getInFlightCount(), 0);
});

test('relay timeout is handled as a detached failure', async () => {
  const logs: string[] = [];
  const relay = createZaloWebhookRelay({
    forwardUrl: 'http://test-bot/api/internal/zalo/webhook',
    relaySecret: 'shared-secret',
    timeoutMs: 1,
    fetchImpl: ((_input, init) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'TimeoutError')), { once: true });
    })) as typeof fetch,
    log: (_level, message) => logs.push(message),
  });

  relay.schedule({ event_name: 'user_send_text' });
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.match(logs[0], /TimeoutError/);
  assert.equal(relay.getInFlightCount(), 0);
});

test('schedule returns while fetch is pending and applies the in-flight limit', async () => {
  let resolveFetch!: (response: Response) => void;
  let calls = 0;
  const pending = new Promise<Response>((resolve) => { resolveFetch = resolve; });
  const logs: string[] = [];
  const relay = createZaloWebhookRelay({
    forwardUrl: 'http://test-bot/api/internal/zalo/webhook',
    relaySecret: 'shared-secret',
    maxInFlight: 1,
    fetchImpl: (async () => { calls += 1; return pending; }) as typeof fetch,
    log: (_level, message) => logs.push(message),
  });

  const startedAt = Date.now();
  const returned = relay.schedule({ event_name: 'user_send_text' });
  assert.equal(returned, undefined);
  assert.ok(Date.now() - startedAt < 100);
  assert.equal(relay.getInFlightCount(), 1);

  relay.schedule({ event_name: 'user_send_text', message: { text: 'second' } });
  assert.equal(calls, 1);
  assert.match(logs[0], /Skipped event/);

  resolveFetch(new Response(null, { status: 200 }));
  await flush();
  assert.equal(relay.getInFlightCount(), 0);
});

test('failed relay delivery cannot prevent independent request work from continuing', async () => {
  let release!: () => void;
  const pending = new Promise<Response>((_resolve, reject) => {
    release = () => reject(new Error('relay is unavailable'));
  });
  const relay = createZaloWebhookRelay({
    forwardUrl: 'http://test-bot/api/internal/zalo/webhook',
    relaySecret: 'shared-secret',
    fetchImpl: (() => pending) as typeof fetch,
    log: () => undefined,
  });

  let productionContinued = false;
  relay.schedule({ event_name: 'user_send_text' });
  productionContinued = true;
  assert.equal(productionContinued, true);
  release();
  await flush();
  assert.equal(relay.getInFlightCount(), 0);
});
