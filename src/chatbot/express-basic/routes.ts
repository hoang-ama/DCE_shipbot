import { Router } from 'express';
import { processExpressBasic, validateShippingCollectionDraft } from './service';
import { commitSessionChanges, getExperimentIdempotentResult, getExperimentSession, getOrCreateSession, isCurrentSession, replaceClosedSessionWithNewOrder, resetExperimentSession, storeExperimentIdempotentResult, withExperimentSessionLock, withSessionLock } from './session';
import { getDraft, getDraftVersion } from './draft';
import { ensureConversationControl, pauseForGeminiFailure } from '../conversation/control';
import { buildGeminiFailureReply } from './failure-reply';
import { acknowledgeFlowDelivery, getCurrentRoute } from './flow';
import { buildPublicQuoteHistory } from './pricing/service';
import { zaloQuoteWorkflow } from './quote-workflow/zalo';
import type { QuoteWorkflowService } from './quote-workflow/service';
import type { ExpressBasicSession } from './types';

const EXPERIMENT_ID = /^[a-zA-Z0-9_-]{1,100}$/u;

export function createExpressBasicRouter(dependencies: {
  quoteWorkflow?: QuoteWorkflowService;
  processExpressBasic?: typeof processExpressBasic;
} = {}) {
const router = Router();
const quoteWorkflow = dependencies.quoteWorkflow || zaloQuoteWorkflow;
const processDraft = dependencies.processExpressBasic || processExpressBasic;

router.get('/api/express-basic/session/:experimentId', async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const experimentId = req.params.experimentId;
  if (!EXPERIMENT_ID.test(experimentId)) return res.status(400).json({ error: 'INVALID_EXPERIMENT_ID' });
  return withExperimentSessionLock(experimentId, async () => {
    const session = getExperimentSession(experimentId);
    if (!session) return res.status(404).json({ error: 'SESSION_NOT_FOUND' });
    return withSessionLock(session.sessionId, () => {
      if (getExperimentSession(experimentId) !== session || !isCurrentSession(session)) return res.status(404).json({ error: 'SESSION_NOT_FOUND' });
      return res.json({
        experimentId,
        sessionId: session.sessionId,
        status: session.status,
        version: getDraftVersion(session),
        draft: getDraft(session),
        formSent: session.formSent,
        route: 'A',
        stage: session.flow?.stage || 'COLLECTING_SHIPPING',
        closed: session.status === 'CLOSED',
        intent: session.lastIntent || null,
        validation: validateShippingCollectionDraft(session.draft, session.pendingUpdateIssues),
        quoteHistory: buildPublicQuoteHistory(session),
        aiTrace: { source: 'rule', reason: 'EXPRESS_BASIC_DRAFT_READ', architecture: 'EXPRESS_BASIC', elapsedMs: 0, steps: [{ node: 'draft_read', status: 'ok', reason: 'INTERNAL_CONTEXT_PANEL_POLL', detail: { draftVersion: session.draftVersion } }] },
      });
    });
  });
});

router.post('/api/express-basic/session/reset', async (req, res) => {
  const body: unknown = req.body;
  if (!body || typeof body !== 'object' || Array.isArray(body)) return res.status(400).json({ error: 'INVALID_PAYLOAD' });
  const experimentId = (body as Record<string, unknown>).experimentId;
  if (typeof experimentId !== 'string' || !EXPERIMENT_ID.test(experimentId)) return res.status(400).json({ error: 'INVALID_EXPERIMENT_ID' });
  const oldSessionId = await withExperimentSessionLock(experimentId, async () => {
    const session = getExperimentSession(experimentId);
    await resetExperimentSession(experimentId);
    return session?.sessionId;
  });
  if (oldSessionId) await quoteWorkflow.cancel(oldSessionId, 'WEB_SESSION_RESET');
  return res.json({ ok: true });
});

router.post('/api/express-basic/playground', async (req, res) => {
  const receivedAt = Date.now();
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  const contentLength = Number(req.get('content-length') || 0);
  if (contentLength > 64 * 1024) return res.status(413).json({ error: 'PAYLOAD_TOO_LARGE' });
  const body: unknown = req.body;
  if (!body || typeof body !== 'object' || Array.isArray(body)) return res.status(400).json({ error: 'INVALID_PAYLOAD' });
  const value = body as Record<string, unknown>;
  if (Object.keys(value).some((key) => !['experimentId', 'messageId', 'message'].includes(key))) return res.status(400).json({ error: 'UNEXPECTED_PAYLOAD_FIELD' });
  if (typeof value.experimentId !== 'string' || !EXPERIMENT_ID.test(value.experimentId)) return res.status(400).json({ error: 'INVALID_EXPERIMENT_ID' });
  if (typeof value.message !== 'string' || !value.message.trim() || value.message.length > 10_000) return res.status(400).json({ error: 'INVALID_MESSAGE' });
  if (value.messageId !== undefined && (typeof value.messageId !== 'string' || !/^[\w.-]{1,160}$/u.test(value.messageId))) return res.status(400).json({ error: 'INVALID_MESSAGE_ID' });
  const experimentId = value.experimentId;
  const messageId = typeof value.messageId === 'string' ? value.messageId : undefined;
  try {
    const outcome = await withExperimentSessionLock(experimentId, async () => {
      const session = getOrCreateSession(experimentId);
      let workflowSession: ExpressBasicSession | undefined = session;
      let workflowCancelSessionId: string | undefined;
      let workflowShouldUpdate = false;
      const result = await withSessionLock(session.sessionId, async () => {
      if (getExperimentSession(experimentId) !== session || !isCurrentSession(session)) throw new Error('EXPRESS_SESSION_SUPERSEDED');
      if (messageId) {
        const cached = getExperimentIdempotentResult(experimentId, messageId);
        if (cached) {
          if (session.isPaused) workflowCancelSessionId = session.sessionId;
          else workflowShouldUpdate = true;
          return cached;
        }
      }
      const working = structuredClone(session);
      ensureConversationControl(working);
      if (working.isPaused) {
        working.history.push({ role: 'user', content: value.message as string });
        if (working.history.length > 40) working.history.splice(0, working.history.length - 40);
        working.updatedAt = Date.now();
        commitSessionChanges(session, working);
        const pausedResult = {
          architecture: 'EXPRESS_BASIC' as const,
          intent: null,
          reply: '',
          formPath: null,
          formSent: session.formSent,
          closed: session.status === 'CLOSED',
          paused: true,
          suppressed: true,
          draft: session.draft,
          draftVersion: session.draftVersion,
          validation: validateShippingCollectionDraft(session.draft, session.pendingUpdateIssues),
          aiTrace: { source: 'rule' as const, reason: 'GEMINI_FAILURE_SESSION_LOCKED', architecture: 'EXPRESS_BASIC', replySource: 'RULE_BASE' as const, elapsedMs: 0, steps: [{ node: 'session_control', status: 'skip' as const, reason: 'GEMINI_FAILURE_SESSION_LOCKED', detail: { isPaused: true, pauseReason: working.pauseReason } }] },
        };
        if (messageId) storeExperimentIdempotentResult(experimentId, messageId, pausedResult);
        workflowCancelSessionId = session.sessionId;
        console.info(`[EXPRESS_BASIC_WEB_PAUSED_SKIP] experiment=${experimentId} reason=${working.pauseReason}`);
        return pausedResult;
      }
      const processed = await processDraft(working, value.message as string, undefined, { receivedAt, channel: 'WEB_TEST' });
      if (processed.geminiFailureCode) {
        working.history.push({ role: 'user', content: value.message as string });
        if (working.history.length > 40) working.history.splice(0, working.history.length - 40);
        const fallbackReply = buildGeminiFailureReply(working);
        const delivery = await pauseForGeminiFailure(working, () => {
          working.updatedAt = Date.now();
          commitSessionChanges(session, working);
        }, async () => true);
        processed.aiTrace?.steps.push({ node: 'session_pause', status: delivery.pauseCreated ? 'ok' : 'skip', reason: 'GEMINI_FAILURE', detail: { isPaused: working.isPaused, pauseReason: working.pauseReason, pausedAt: working.pausedAt, scope: 'WEB_TEST_SESSION' } });
        processed.aiTrace?.steps.push({ node: 'gemini_failure_fallback', status: delivery.sent ? 'ok' : 'error', reason: delivery.sent ? 'FALLBACK_RETURNED_TO_WEB_TEST' : delivery.pauseCreated ? 'FALLBACK_DELIVERY_FAILED' : 'FALLBACK_ALREADY_CLAIMED', detail: { deliveryStatus: delivery.sent ? 'RETURNED' : 'NOT_RETURNED', messageLength: fallbackReply.length } });
        if (delivery.sent) working.history.push({ role: 'model', content: fallbackReply });
        if (working.history.length > 40) working.history.splice(0, working.history.length - 40);
        working.updatedAt = Date.now();
        commitSessionChanges(session, working);
        processed.reply = delivery.sent ? fallbackReply : '';
        processed.paused = true;
        processed.suppressed = !delivery.sent;
        workflowCancelSessionId = session.sessionId;
        console.warn(`[EXPRESS_BASIC_WEB_GEMINI_FAILURE] experiment=${experimentId} code=${processed.geminiFailureCode} fallback=${delivery.sent ? 'RETURNED' : 'NOT_RETURNED'}`);
        if (messageId) storeExperimentIdempotentResult(experimentId, messageId, processed);
        return processed;
      }
      if (processed.reply.trim()) {
        acknowledgeFlowDelivery(working, processed.deliveryTransition);
        processed.route = processed.deliveryTransition?.type === 'SUMMARY' ? 'A' : getCurrentRoute(working);
        processed.stage = working.flow?.stage;
        processed.closed = working.status === 'CLOSED';
        processed.aiTrace?.steps.push({ node: processed.deliveryTransition?.type === 'SUMMARY' ? 'summary_delivery' : processed.deliveryTransition?.type === 'PAYMENT_GUIDE' ? 'payment_guide_delivery' : 'quote_delivery', status: 'info', reason: processed.deliveryTransition ? 'WEB_TEST_RESPONSE_ACKNOWLEDGED' : 'NO_FLOW_TRANSITION', detail: { channel: 'WEB_TEST', deliveryTransition: processed.deliveryTransition?.type ?? null, route: processed.route, stage: processed.stage } });
      }
      if (processed.newOrder) {
        workflowCancelSessionId = session.sessionId;
        workflowSession = replaceClosedSessionWithNewOrder(session, working);
        workflowShouldUpdate = true;
      } else {
        commitSessionChanges(session, working);
        workflowShouldUpdate = !session.isPaused;
        if (session.isPaused) workflowCancelSessionId = session.sessionId;
      }
      if (messageId) storeExperimentIdempotentResult(experimentId, messageId, processed);
      return processed;
      });
      return {
        result,
        workflowSession,
        workflowCancelSessionId,
        workflowShouldUpdate,
        responseSessionId: workflowSession?.sessionId || getExperimentSession(experimentId)?.sessionId,
      };
    });
    if (outcome.workflowCancelSessionId) await quoteWorkflow.cancel(outcome.workflowCancelSessionId, 'WEB_SESSION_REPLACED_OR_PAUSED');
    if (outcome.workflowSession && outcome.workflowShouldUpdate) await quoteWorkflow.updateDraft(outcome.workflowSession);
    return res.status(200).json({ ...outcome.result, experimentId, sessionId: outcome.responseSessionId });
  } catch (error) {
    console.error('[Express Basic Playground]', error instanceof Error ? error.message : 'request failed');
    return res.status(500).json({ error: 'EXPRESS_BASIC_REQUEST_FAILED' });
  }
});

return router;
}

export const expressBasicRouter = createExpressBasicRouter();
