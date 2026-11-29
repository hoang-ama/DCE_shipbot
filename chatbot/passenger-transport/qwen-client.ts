import { getQwenEndpoint, getQwenTarget, getQwenTimeout } from '../../src/chatbot/services/qwen-routing';

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export async function callPassengerQwen(system: string, input: unknown, maxNewTokens = 700, requestedTimeoutMs = 180_000) {
  const endpoint = getQwenEndpoint();
  const timeoutMs = getQwenTimeout(requestedTimeoutMs);
  const deadline = Date.now() + timeoutMs;
  const started = Date.now();
  const jobKey = globalThis.crypto?.randomUUID?.() || `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const headers: Record<string, string> = { 'content-type': 'application/json', 'x-qwen-job-key': jobKey };
  if (endpoint.token) headers.authorization = `Bearer ${endpoint.token}`;
  let jobId: string | undefined;
  let retryDelay = 400;

  // Submit idempotently. If the connection drops after the worker accepts the task,
  // resubmitting the same job key returns the existing job instead of running inference twice.
  while (!jobId && Date.now() < deadline) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.min(5_000, Math.max(1, deadline - Date.now())));
    try {
      const response = await fetch(`${endpoint.url}/jobs`, {
        method: 'POST', headers, signal: controller.signal,
        body: JSON.stringify({ system, input, max_new_tokens: maxNewTokens }),
        cache: 'no-store',
      });
      const body = await response.json().catch(() => ({})) as { job_id?: string; error?: string };
      if (response.ok && body.job_id) jobId = body.job_id;
      else if (response.status >= 400 && response.status < 500) throw new Error(body.error || `QWEN_HTTP_${response.status}`);
    } catch (error) {
      if (error instanceof Error && !['AbortError', 'TypeError'].includes(error.name)) throw error;
    } finally {
      clearTimeout(timer);
    }
    if (!jobId) {
      await wait(Math.min(retryDelay, Math.max(0, deadline - Date.now())));
      retryDelay = Math.min(2_000, retryDelay * 2);
    }
  }
  if (!jobId) throw new Error(`QWEN_TIMEOUT: could not connect within ${timeoutMs}ms`);

  retryDelay = 400;
  while (Date.now() < deadline) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.min(5_000, Math.max(1, deadline - Date.now())));
    try {
      const response = await fetch(`${endpoint.url}/jobs/${encodeURIComponent(jobId)}`, {
        headers: endpoint.token ? { authorization: `Bearer ${endpoint.token}` } : undefined,
        signal: controller.signal,
        cache: 'no-store',
      });
      const body = await response.json().catch(() => ({})) as {
        status?: 'running' | 'done' | 'error'; text?: string; elapsed_ms?: number; model?: string; error?: string;
      };
      if (response.ok && body.status === 'done' && typeof body.text === 'string') {
        return { text: body.text, model: body.model || 'Qwen/Qwen3-0.6B', elapsedMs: body.elapsed_ms ?? Date.now() - started };
      }
      if (body.status === 'error') throw new Error(body.error || 'QWEN_GENERATION_FAILED');
      if (response.status === 404) throw new Error('QWEN_JOB_NOT_FOUND');
      if (response.status >= 400 && response.status < 500) throw new Error(body.error || `QWEN_HTTP_${response.status}`);
      retryDelay = 400;
    } catch (error) {
      if (error instanceof Error && !['AbortError', 'TypeError'].includes(error.name)) throw error;
      // A lost poll does not cancel inference; reconnect and read the same job ID.
      retryDelay = Math.min(2_000, retryDelay * 2);
    } finally {
      clearTimeout(timer);
    }
    await wait(Math.min(retryDelay, Math.max(0, deadline - Date.now())));
  }
  throw new Error(`QWEN_TIMEOUT: no completed result within ${timeoutMs}ms (${getQwenTarget()} target)`);
}

export function parsePassengerQwenJson(text: string): any {
  const cleaned = text.replace(/<think>[\s\S]*?<\/think>/giu, '').replace(/^\s*`{3}(?:json)?/iu, '').replace(/`{3}\s*$/u, '').trim();
  const candidate = cleaned.match(/\{[\s\S]*\}/u)?.[0];
  if (!candidate) throw new Error('QWEN_JSON_MISSING');
  return JSON.parse(candidate);
}
