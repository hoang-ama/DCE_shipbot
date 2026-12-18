import express, { Router } from 'express';
import path from 'node:path';
import type { ErrorRequestHandler } from 'express';
import { ROOT_DIR } from '../../config/paths';
import { validateExpressForm } from './express/validator';
import { clearResolvedPendingUpdateIssues, getDraft, getDraftVersion, rememberPendingUpdateIssues, updateDraft } from '../../chatbot/express-basic/draft';
import { getSessionByFormToken, isCurrentSession, withSessionLock } from '../../chatbot/express-basic/session';
import { resolveExpressBasicAddress } from '../../chatbot/express-basic/info/address';
import { callGemini } from '../../chatbot/services/gemini-client';
import { createEmptyDraft } from '../../chatbot/express-basic/draft';
import type { ExpressAddressResolutionState } from './express/types';
import { buildPublicQuoteHistory, getCurrentValidation } from '../../chatbot/express-basic/pricing/service';
import { resetShippingFlow } from '../../chatbot/express-basic/flow';
import { getHumanPauseUntil } from '../../chatbot/conversation/handover/pause';
import { getLinkedZaloIds } from '../zalo/messaging/outbound-tracking';
import { findExistingConversationSession } from '../../chatbot/conversation/service';
import { getTestSessionById, isCurrentTestSession } from '../../chatbot/conversation/test-session';
import { recordTestTrace } from '../../chatbot/conversation/test-session';
import { safeDetail } from '../../chatbot/chains/trace';

export const formsRouter = Router();

const publicDir = path.join(ROOT_DIR, 'src/modules/forms/public');

formsRouter.use(['/form/express', '/api/forms/express'], (_req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Cache-Control', 'no-store');
  next();
});

formsRouter.get('/form/express', (_req, res, next) => {
  res.sendFile(path.join(publicDir, 'express.html'), (error) => {
    if (error) next(error);
  });
});

formsRouter.get('/form/express/style.css', (_req, res, next) => {
  res.type('text/css').sendFile(path.join(publicDir, 'express.css'), (error) => {
    if (error) next(error);
  });
});

formsRouter.get('/form/express/form.js', (_req, res, next) => {
  res.type('application/javascript').sendFile(path.join(publicDir, 'express.js'), (error) => {
    if (error) next(error);
  });
});

const FORM_TOKEN = /^[a-f0-9]{64}$/u;

async function isZaloAutomationPaused(session: NonNullable<ReturnType<typeof getSessionByFormToken>>): Promise<boolean> {
  if (session.owner.channel !== 'ZALO') return false;
  const owner = session.owner;
  if (owner.mode === 'TEST') {
    const test = getTestSessionById(owner.conversationSessionId);
    if (!test || test.oaId !== owner.oaId || test.recipientUserId !== owner.recipientUserId || !isCurrentTestSession(test) || !isCurrentSession(session)) return true;
    const until = await getHumanPauseUntil([...new Set([...test.aliases, ...test.aliases.flatMap(getLinkedZaloIds)])]);
    return !isCurrentTestSession(test) || !isCurrentSession(session) || test.isPaused || Boolean(until && until > Date.now());
  }
  const linkedIds = new Set([
    owner.customerId,
    owner.recipientUserId,
    ...getLinkedZaloIds(owner.customerId),
    ...getLinkedZaloIds(owner.recipientUserId),
  ]);
  const pauseUntil = await getHumanPauseUntil(Array.from(linkedIds));
  const conversation = findExistingConversationSession(Array.from(linkedIds), owner.conversationSessionId);
  return Boolean((pauseUntil && pauseUntil > Date.now()) || !conversation || conversation.isPaused);
}

formsRouter.get('/api/forms/express/session/:token', async (req, res) => {
  const token = req.params.token;
  if (!FORM_TOKEN.test(token)) return res.status(410).json({ error: 'FORM_SESSION_EXPIRED' });
  const initial = getSessionByFormToken(token);
  if (!initial) return res.status(410).json({ error: 'FORM_SESSION_EXPIRED' });
  return withSessionLock(initial.sessionId, () => {
    const session = getSessionByFormToken(token);
    if (!session) return res.status(410).json({ error: 'FORM_SESSION_EXPIRED' });
    return res.json({
      status: session.status,
      version: getDraftVersion(session),
      draft: getDraft(session),
      validation: getCurrentValidation(session),
      quoteHistory: buildPublicQuoteHistory(session),
      aiTrace: { source: 'rule', reason: 'EXPRESS_FORM_DATA_LOADED', architecture: 'EXPRESS_BASIC', elapsedMs: 0, steps: [{ node: 'form_data_loaded', status: 'ok', reason: 'SESSION_DRAFT_READ', detail: { source: 'FORM', draftVersion: session.draftVersion, addressResolution: session.draft.addressResolution } }] },
    });
  });
});

formsRouter.patch('/api/forms/express/session/:token', express.json({ limit: '64kb', strict: true }), async (req, res) => {
  const token = req.params.token;
  if (!FORM_TOKEN.test(token)) return res.status(410).json({ error: 'FORM_SESSION_EXPIRED' });
  const body: unknown = req.body;
  if (!body || typeof body !== 'object' || Array.isArray(body)) return res.status(400).json({ error: 'INVALID_PAYLOAD' });
  const value = body as Record<string, unknown>;
  if (Object.keys(value).some((key) => !['version', 'patch'].includes(key)) || !Number.isInteger(value.version) || !Object.hasOwn(value, 'patch')) {
    return res.status(400).json({ error: 'INVALID_PATCH_REQUEST' });
  }
  const initial = getSessionByFormToken(token);
  if (!initial) return res.status(410).json({ error: 'FORM_SESSION_EXPIRED' });
  return withSessionLock(initial.sessionId, async () => {
    const session = getSessionByFormToken(token);
    if (!session || !isCurrentSession(session)) return res.status(410).json({ error: 'FORM_SESSION_EXPIRED' });
    const currentVersion = getDraftVersion(session);
    if (value.version !== currentVersion) {
      return res.status(409).json({
        error: 'DRAFT_VERSION_CONFLICT', status: session.status, version: currentVersion, draft: getDraft(session),
        aiTrace: { source: 'rule', reason: 'DRAFT_VERSION_CONFLICT', architecture: 'EXPRESS_BASIC', elapsedMs: 0, steps: [{ node: 'draft_version_conflict', status: 'info', reason: 'CLIENT_VERSION_IS_STALE', detail: { source: 'FORM', submittedVersion: value.version, currentVersion } }] },
      });
    }
    if (!value.patch || typeof value.patch !== 'object' || Array.isArray(value.patch)) return res.status(400).json({ error: 'INVALID_PATCH' });
    const patch = { ...(value.patch as Record<string, unknown>) };
    const addressUpdates: Partial<Record<'pickup' | 'destination', ExpressAddressResolutionState>> = {};
    const addressTrace = [];
    for (const field of ['pickup', 'destination'] as const) {
      const candidate = patch[field];
      if (typeof candidate !== 'string' || !candidate.trim()) continue;
      const automationPaused = await isZaloAutomationPaused(session);
      if (automationPaused) {
        const issue = { field, code: 'AUTOMATION_PAUSED_ADDRESS_REVIEW', message: 'Địa chỉ đã được lưu và sẽ được kiểm tra khi nhân viên tiếp tục hỗ trợ.' };
        addressUpdates[field] = { rawAddress: candidate, normalizedAddress: null, status: 'UNRESOLVED', source: 'FORM', reason: 'AUTOMATION_PAUSED', issue };
        addressTrace.push({ node: 'address_resolution_result', status: 'skip', reason: 'AUTOMATION_PAUSED', detail: { field, geminiCalls: 0 } });
        delete patch[field];
        continue;
      }
      const resolution = await resolveExpressBasicAddress(
        session.draft,
        field,
        candidate,
        'FORM',
        callGemini,
        () => isZaloAutomationPaused(session).then((paused) => !paused),
        session.history.map(({ role, content }) => ({ role, content })),
      );
      if (!isCurrentSession(session) || getSessionByFormToken(token) !== session || session.status !== 'ACTIVE') {
        return res.status(410).json({ error: 'FORM_SESSION_EXPIRED' });
      }
      // OPS takeover may happen while address normalization is in flight.
      // Drop that result and persist the customer's raw input for staff review.
      if (await isZaloAutomationPaused(session)) {
        const issue = { field, code: 'AUTOMATION_PAUSED_ADDRESS_REVIEW', message: 'Địa chỉ đã được lưu và sẽ được kiểm tra khi nhân viên tiếp tục hỗ trợ.' };
        addressUpdates[field] = { rawAddress: candidate, normalizedAddress: null, status: 'UNRESOLVED', source: 'FORM', reason: 'AUTOMATION_PAUSED', issue };
        addressTrace.push({ node: 'address_resolution_result', status: 'skip', reason: 'AUTOMATION_PAUSED', detail: { field, geminiCalls: resolution.geminiCalls, resultDiscarded: true } });
        delete patch[field];
        continue;
      }
      addressTrace.push(...resolution.traceSteps);
      addressUpdates[field] = resolution.state;
      if (resolution.valueToSave) patch[field] = resolution.valueToSave;
      else delete patch[field];
    }
    if (!isCurrentSession(session) || getSessionByFormToken(token) !== session || session.status !== 'ACTIVE') {
      return res.status(410).json({ error: 'FORM_SESSION_EXPIRED' });
    }
    const result = updateDraft(session, patch, 'FORM', addressUpdates);
    clearResolvedPendingUpdateIssues(session, result.acceptedFields);
    rememberPendingUpdateIssues(session, result.rejectedFields);
    if (result.changedFields.length) resetShippingFlow(session);
    const quoteResult = { quote: null, created: false, validation: getCurrentValidation(session), traceSteps: [{ node: 'pricing', status: 'skip' as const, reason: result.changedFields.length ? 'FORM_UPDATE_REQUIRES_CHAT_CONFIRMATION' : 'FORM_NO_SHIPPING_CHANGE', detail: { source: 'FORM', draftVersion: session.draftVersion } }] };
    session.lastValidation = structuredClone(quoteResult.validation);
    if (!isCurrentSession(session) || getSessionByFormToken(token) !== session) return res.status(410).json({ error: 'FORM_SESSION_EXPIRED' });
    const formAiTrace = safeDetail({ source: 'rule', reason: 'EXPRESS_FORM_DATA_UPDATED', architecture: 'EXPRESS_BASIC', elapsedMs: 0, steps: [...addressTrace,
      { node: 'draft_validation', status: result.rejectedFields.length ? 'info' : 'ok', reason: 'FORM_PATCH_VALIDATION', detail: { source: 'FORM', acceptedFields: result.acceptedFields, rejectedFields: result.rejectedFields.map((issue) => ({ field: issue.field, code: issue.code })) } },
      { node: 'draft_update', status: result.changedFields.length ? 'ok' : 'info', reason: result.changedFields.length ? 'SESSION_DRAFT_UPDATED' : 'NO_DRAFT_CHANGE', detail: { source: 'FORM', versionBefore: result.versionBefore, versionAfter: result.versionAfter, changedFields: result.changedFields } },
      ...quoteResult.traceSteps,
      { node: 'form_data_updated', status: 'ok', reason: 'FORM_PATCH_PROCESSED', detail: { draftVersion: session.draftVersion } },
    ] });
    if (session.owner.channel === 'ZALO' && session.owner.mode === 'TEST') {
      const test = getTestSessionById(session.owner.conversationSessionId);
      if (test && test.oaId === session.owner.oaId && isCurrentTestSession(test) && isCurrentSession(session)) {
        recordTestTrace(test, {
          source: 'FORM',
          deliveryStatus: 'NOT_APPLICABLE',
          aiTrace: formAiTrace,
          detail: {
            versionBefore: result.versionBefore,
            versionAfter: result.versionAfter,
            acceptedFields: result.acceptedFields,
            rejectedFields: result.rejectedFields,
            validation: quoteResult.validation,
            quoteVersion: null,
            deliveryStatus: null,
          },
        });
      }
    }
    return res.json({
      status: session.status,
      version: getDraftVersion(session),
      draft: getDraft(session),
      acceptedFields: result.acceptedFields,
      rejected: result.rejectedFields,
      validation: quoteResult.validation,
      quoteHistory: buildPublicQuoteHistory(session),
      aiTrace: formAiTrace,
    });
  });
});

formsRouter.post(
  '/api/forms/express/validate',
  express.json({ limit: '64kb', strict: true }),
  async (req, res) => {
    if (!req.is('application/json')) {
      return res.status(415).json({ error: 'UNSUPPORTED_CONTENT_TYPE' });
    }
    if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) {
      return res.status(400).json({ error: 'INVALID_PAYLOAD' });
    }
    const input = { ...(req.body as Record<string, unknown>) };
    const draft = createEmptyDraft();
    const addressResults = [];
    for (const field of ['pickup', 'destination'] as const) {
      const candidate = input[field];
      if (typeof candidate !== 'string' || !candidate.trim()) continue;
      const resolution = await resolveExpressBasicAddress(draft, field, candidate, 'FORM', callGemini);
      addressResults.push(resolution);
      if (resolution.valueToSave) input[field] = resolution.valueToSave;
    }
    const trustedAddressResolution = Object.fromEntries(
      addressResults.map((item) => [item.field, item.state]),
    ) as Partial<Record<'pickup' | 'destination', ExpressAddressResolutionState>>;
    const base = validateExpressForm(input, trustedAddressResolution, { cargoPolicy: 'EXPRESS_BASIC' });
    const unresolved = addressResults.filter((item) => item.state.status !== 'RESOLVED').map((item) => item.state.issue).filter((issue): issue is NonNullable<typeof issue> => Boolean(issue));
    const rejected = [...base.rejected, ...unresolved];
    const seen = new Set<string>();
    const uniqueRejected = rejected.filter((issue) => {
      const key = `${issue.field}:${issue.code}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    const result = { ...base, status: uniqueRejected.length ? 'NEED_CLARIFICATION' as const : 'VALID' as const, rejected: uniqueRejected };
    if (addressResults.length) (result.accepted as Record<string, unknown>).addressResolution = Object.fromEntries(addressResults.map((item) => [item.field, item.state]));
    return res.status(result.status === 'VALID' ? 200 : 422).json(result);
  },
);

const formJsonErrorHandler: ErrorRequestHandler = (error, _req, res, next) => {
  if (error?.type === 'entity.parse.failed' || error?.status === 400) {
    return res.status(400).json({ error: 'INVALID_JSON' });
  }
  if (error?.type === 'entity.too.large' || error?.status === 413) {
    return res.status(413).json({ error: 'PAYLOAD_TOO_LARGE' });
  }
  return next(error);
};

formsRouter.use(formJsonErrorHandler);
