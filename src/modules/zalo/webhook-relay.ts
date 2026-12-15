export type ZaloWebhookRelayOptions = {
  forwardUrl: string;
  relaySecret: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  maxInFlight?: number;
  log?: (level: 'info' | 'warn' | 'error', message: string) => void;
};

/** Best-effort fan-out. Relay delivery must never hold up the production webhook. */
export function createZaloWebhookRelay(options: ZaloWebhookRelayOptions) {
  const forwardUrl = options.forwardUrl.trim();
  const relaySecret = options.relaySecret.trim();
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? 2200;
  const maxInFlight = options.maxInFlight ?? 10;
  const log = options.log ?? ((level, message) => {
    const write = level === 'info' ? console.info : level === 'warn' ? console.warn : console.error;
    write(message);
  });
  let inFlight = 0;

  async function forward(payload: unknown): Promise<void> {
    try {
      const response = await fetchImpl(forwardUrl, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${relaySecret}`,
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!response.ok) {
        log('warn', `[Zalo Webhook Relay] Receiver returned HTTP ${response.status}; production processing continues.`);
        return;
      }
      log('info', `[Zalo Webhook Relay] Forwarded event; status=${response.status}.`);
    } catch (error: any) {
      const code = error?.cause?.code || error?.name || 'Error';
      log('warn', `[Zalo Webhook Relay] Forward failed (${String(code)}); production processing continues.`);
    } finally {
      inFlight -= 1;
    }
  }

  return {
    schedule(payload: unknown): void {
      if (!forwardUrl) return;
      if (!relaySecret) {
        log('error', '[Zalo Webhook Relay] Forward URL is configured but relay secret is missing; production processing continues.');
        return;
      }
      if (inFlight >= maxInFlight) {
        log('warn', `[Zalo Webhook Relay] Skipped event; ${maxInFlight} forwards are already in flight.`);
        return;
      }

      inFlight += 1;
      // Deliberately detached from the webhook request; no retries or queue.
      void forward(payload);
    },
    getInFlightCount(): number {
      return inFlight;
    },
  };
}
