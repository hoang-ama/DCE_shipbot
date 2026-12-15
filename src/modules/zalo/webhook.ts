import { Router, type Request, type Response } from 'express';
import { handleZaloConversationEvent } from '../../chatbot/conversation/controller';
import { constantTimeEquals } from '../../shared/access-guard';
import { verifyZaloWebhookSignature } from './webhook-signature';
import { createZaloWebhookRelay } from './webhook-relay';

type ZaloEventProcessor = (payload: unknown, auth: { authenticated: boolean }) => Promise<void> | void;

interface DirectWebhookOptions {
  processEvent?: ZaloEventProcessor;
  appId?: () => string;
  appSecret?: () => string;
  relaySecret?: () => string;
  relayOnly?: () => boolean;
  forwardEnabled?: () => boolean;
  relay?: { schedule(payload: unknown): void };
}

/** Exported factory keeps HTTP verification testable without replacing the production controller. */
export function createZaloWebhookRouter(options: DirectWebhookOptions = {}) {
  const router = Router();
  const processEvent = options.processEvent || handleZaloConversationEvent;
  const configuredAppId = options.appId || (() => process.env.ZALO_APP_ID || '');
  const configuredAppSecret = options.appSecret || (() => process.env.ZALO_WEBHOOK_SIGNATURE_SECRET || process.env.ZALO_OA_SECRET_KEY || process.env.ZALO_APP_SECRET || '');
  const configuredRelaySecret = options.relaySecret || (() => process.env.ZALO_WEBHOOK_RELAY_SECRET || '');
  const relayOnly = options.relayOnly || (() => process.env.ZALO_WEBHOOK_RELAY_ONLY === 'true');
  const forwardEnabled = options.forwardEnabled || (() => process.env.ZALO_WEBHOOK_FORWARD_ENABLED === 'true');
  const relay = options.relay || createZaloWebhookRelay({
    forwardUrl: process.env.ZALO_WEBHOOK_FORWARD_URL || '',
    relaySecret: process.env.ZALO_WEBHOOK_RELAY_SECRET || '',
  });

  function dispatchEvent(payload: unknown, source: 'Direct' | 'Relay'): void {
    const eventName = typeof (payload as any)?.event_name === 'string'
      ? (payload as any).event_name
      : 'unknown';

    console.info(`[Zalo ${source}] Received event: ${eventName}`);
    setImmediate(() => {
      void Promise.resolve()
        .then(() => processEvent(payload, { authenticated: true }))
        .catch((error: unknown) => {
          const message = error instanceof Error ? error.message : 'unknown error';
          console.error(`[Zalo ${source}] Processing failed: ${message}`);
        });
    });
  }

  router.post('/api/zalo/webhook', (req: Request, res: Response) => {
    if (relayOnly()) {
      return res.status(410).json({
        error: 'Zalo events must arrive through the internal relay.',
      });
    }

    const payload = req.body;
    const validSignature = verifyZaloWebhookSignature({
      payload,
      rawBody: (req as Request & { rawBody?: Buffer }).rawBody,
      signature: req.get('x-zevent-signature'),
      appSecret: configuredAppSecret(),
      expectedAppId: configuredAppId(),
    });

    if (!validSignature) {
      console.warn('[Zalo Direct] Invalid webhook signature');
      return res.status(401).json({ error: 'Invalid webhook signature.' });
    }

    res.status(200).json({ error: 0, message: 'Received' });
    dispatchEvent(payload, 'Direct');
    if (forwardEnabled()) relay.schedule(payload);
  });

  router.post('/api/internal/zalo/webhook', (req: Request, res: Response) => {
    const expectedSecret = configuredRelaySecret().trim();
    if (!expectedSecret) {
      return res.status(503).json({ error: 'Webhook relay is not configured.' });
    }

    const authorization = req.get('authorization') || '';
    const suppliedSecret = /^Bearer\s+/i.test(authorization)
      ? authorization.replace(/^Bearer\s+/i, '').trim()
      : '';

    if (!suppliedSecret || !constantTimeEquals(suppliedSecret, expectedSecret)) {
      console.warn('[Zalo Relay] Unauthorized relay request');
      return res.status(401).json({ error: 'Unauthorized relay request.' });
    }

    const payload = req.body;
    if (
      !payload ||
      typeof payload !== 'object' ||
      Array.isArray(payload) ||
      typeof payload.event_name !== 'string' ||
      !payload.event_name.trim()
    ) {
      return res.status(400).json({ error: 'Invalid webhook payload.' });
    }

    const expectedAppId = configuredAppId().trim();
    const receivedAppId = String(payload.app_id || '').trim();
    if (!expectedAppId || receivedAppId !== expectedAppId) {
      return res.status(403).json({ error: 'Unexpected Zalo App ID.' });
    }

    res.status(202).json({ accepted: true });
    dispatchEvent(payload, 'Relay');
  });

  router.get('/api/zalo/webhook', (_req, res) => res.status(200).send('ZALO_WEBHOOK_OK'));

  return router;
}

export const messageRouter = createZaloWebhookRouter();
