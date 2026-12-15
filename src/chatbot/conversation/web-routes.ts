import path from 'node:path';
import fs from 'node:fs';
import { port } from '../../config/env';
import { ROOT_DIR } from '../../config/paths';
import { Request, Response } from 'express';
import { calculateDCExpressPriceFromShippingInfo } from '../../modules/pricing/engine';
import { Router } from 'express';
import { processChatPipeline } from '../engine';
import { runExpressAgent } from '../express-agent/agent';
import { pricingState } from '../../modules/pricing/state';
import { errorDetail } from '../chains/trace';
import { randomUUID } from 'node:crypto';
import { applySpamAssessment, ensureConversationControl, getPauseReason, MAX_CUSTOMER_MESSAGES, PAUSE_SUPPORT_REPLY, pauseConversation, withKeyedSerialLock } from './control';
import { conversationLocks } from './locks';
// Web chat
export const chatRouter = Router();
const CHAT_JOB_TIMEOUT_MS = 180_000;
const CHAT_JOB_TTL_MS = 10 * 60_000;
type ChatJob = {
  id: string;
  requestId: string;
  createdAt: number;
  status: 'running' | 'done' | 'error';
  result?: any;
  error?: string;
  aiTrace?: any;
};
const chatJobs = new Map<string, ChatJob>();
const chatRequestJobs = new Map<string, string>();
type PlaygroundControl = { consecutiveSpamCount: number; customerMessageCount: number; isPaused: boolean; pauseReason: string | null; pausedAt: string | null; processedCustomerMessageIds: string[]; startedAt: number; expiresAt: number };
const expressAgentPlaygroundSessions = new Map<string, PlaygroundControl>();
const PLAYGROUND_SESSION_CACHE_FILE = path.join(ROOT_DIR, '.express_agent_sessions.json');
let playgroundSessionsLoaded = false;
function loadPlaygroundSessions() {
  if (playgroundSessionsLoaded) return;
  playgroundSessionsLoaded = true;
  try {
    if (!fs.existsSync(PLAYGROUND_SESSION_CACHE_FILE)) return;
    const saved = JSON.parse(fs.readFileSync(PLAYGROUND_SESSION_CACHE_FILE, 'utf8'));
    const now = Date.now();
    for (const [id, raw] of Object.entries(saved || {})) {
      const state = raw as PlaygroundControl;
      if (state.expiresAt > now && Number.isFinite(state.customerMessageCount) && Array.isArray(state.processedCustomerMessageIds)) { ensureConversationControl(state); expressAgentPlaygroundSessions.set(id, state); }
    }
  } catch (error: any) { console.warn('[Express Agent Playground] Could not restore session-control cache:', error?.message || error); }
}
function savePlaygroundSessions() {
  try { fs.writeFileSync(PLAYGROUND_SESSION_CACHE_FILE, JSON.stringify(Object.fromEntries(expressAgentPlaygroundSessions), null, 2), 'utf8'); }
  catch (error: any) { console.warn('[Express Agent Playground] Could not persist session-control cache:', error?.message || error); }
}

function pruneChatJobs() {
  const cutoff = Date.now() - CHAT_JOB_TTL_MS;
  for (const [id, job] of chatJobs) if (job.createdAt < cutoff) chatJobs.delete(id);
  for (const [requestId, jobId] of chatRequestJobs) if (!chatJobs.has(jobId)) chatRequestJobs.delete(requestId);
}

function startChatJob(job: ChatJob, rawMessage: string, history: any[], currentInfo: any, debug: boolean, channel: 'web' | 'zalo') {
  const started = Date.now();
  const timer = setTimeout(() => {
    if (job.status !== 'running') return;
    job.status = 'error';
    job.error = 'CHAT_JOB_TIMEOUT';
    job.aiTrace = { source: 'error', reason: 'CHAT_JOB_TIMEOUT', elapsedMs: Date.now() - started, steps: [{ node: 'chat_job', status: 'error', reason: 'THREE_MINUTE_DEADLINE', detail: { requestId: job.requestId, timeoutMs: CHAT_JOB_TIMEOUT_MS } }] };
    console.error(`[CHAT JOB] id=${job.id} timed out elapsed_ms=${Date.now() - started}`);
  }, CHAT_JOB_TIMEOUT_MS);
  timer.unref?.();

  void (async () => {
    const result = await processChatPipeline(rawMessage, history, currentInfo, {
      debug,
      channel,
    });
    if (job.status !== 'running') return;
    const pricing = result.shippingInfo.subVertical === 'express'
      ? calculateDCExpressPriceFromShippingInfo(result.shippingInfo, pricingState.activeStandardRoutes)
      : null;
    job.result = { ...result, pricing };
    job.status = 'done';
    console.info(`[CHAT JOB] id=${job.id} completed elapsed_ms=${Date.now() - started}`);
  })()
    .catch((error) => {
      if (job.status !== 'running') return;
      const detail = errorDetail(error);
      job.status = 'error';
      job.error = 'CHAT_PROCESSING_ERROR';
      job.aiTrace = { source: 'error', reason: 'CHAT_PROCESSING_ERROR', elapsedMs: Date.now() - started, steps: [{ node: 'chat_job', status: 'error', reason: 'CHAT_PROCESSING_ERROR', detail: { requestId: job.requestId, error: detail } }] };
      console.error(`[CHAT JOB] id=${job.id} failed`, detail);
    })
    .finally(() => clearTimeout(timer));
}

// Async endpoint: the browser gets a job ID immediately and polls for its result.
// Server-side work continues if the browser closes a polling request.
function enqueueChatJob(req: Request, res: Response) {
  const { message: rawMessage, history = [], currentInfo = {} } = req.body || {};
  const channel: 'web' | 'zalo' = req.body?.channel === 'zalo' ? 'zalo' : 'web';
  if (!rawMessage || typeof rawMessage !== 'string') return res.status(400).json({ error: 'Message is required' });

  pruneChatJobs();
  const suppliedId = req.get('X-Chat-Request-Id');
  const requestId = suppliedId && /^[a-zA-Z0-9_-]{1,80}$/.test(suppliedId) ? suppliedId : randomUUID();
  const existingId = chatRequestJobs.get(requestId);
  const existing = existingId ? chatJobs.get(existingId) : undefined;
  if (existing) {
    res.setHeader('Cache-Control', 'no-store');
    return res.status(202).json({ jobId: existing.id, status: existing.status });
  }

  const job: ChatJob = { id: randomUUID(), requestId, createdAt: Date.now(), status: 'running' };
  chatJobs.set(job.id, job);
  chatRequestJobs.set(requestId, job.id);
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Chat-Request-Id', requestId);

  const loopback = ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress || '');
  const origin = req.get('origin');
  const expectedOrigins = [`http://localhost:${port}`, `http://127.0.0.1:${port}`, `http://[::1]:${port}`];
  const expectedHosts = expectedOrigins.map(value => new URL(value).host);
  const sameOrigin = origin ? expectedOrigins.includes(origin) : req.get('sec-fetch-site') === 'same-origin';
  const debug = loopback && expectedHosts.includes(req.get('host') || '') && sameOrigin && req.get('sec-fetch-site') !== 'cross-site';
  console.info(`[CHAT JOB] id=${job.id} request_id=${requestId} started deadline_ms=${CHAT_JOB_TIMEOUT_MS}`);
  startChatJob(job, rawMessage, Array.isArray(history) ? history : [], currentInfo, debug, channel);
  return res.status(202).json({ jobId: job.id, status: 'running', timeoutMs: CHAT_JOB_TIMEOUT_MS });
}

chatRouter.post('/api/chat', enqueueChatJob);
chatRouter.post('/api/chat/jobs', enqueueChatJob);
chatRouter.post('/api/chat', enqueueChatJob);

chatRouter.get('/api/chat/jobs/:jobId', (req: Request, res: Response) => {
  pruneChatJobs();
  const job = chatJobs.get(req.params.jobId);
  res.setHeader('Cache-Control', 'no-store');
  if (!job) return res.status(404).json({ status: 'error', error: 'CHAT_JOB_NOT_FOUND' });
  if (job.status === 'running') return res.status(202).json({ jobId: job.id, status: 'running', elapsedMs: Date.now() - job.createdAt });
  if (job.status === 'error') return res.status(job.error === 'CHAT_JOB_TIMEOUT' ? 504 : 500).json({ jobId: job.id, status: 'error', error: job.error, aiTrace: job.aiTrace });
  return res.json({ jobId: job.id, status: 'done', result: job.result });
});

// Experimental Express Agent endpoint. Every external side effect is mocked here.
chatRouter.post('/api/express-agent/playground', async (req: Request, res: Response) => {
  const { message, history = [], currentInfo = {} } = req.body || {};
  const experimentId = String(req.body?.experimentId || '').trim();
  const messageId = String(req.body?.messageId || '').trim();
  if (typeof message !== 'string' || !message.trim()) return res.status(400).json({ error: 'Message is required' });
  if (!experimentId || !/^[a-zA-Z0-9_-]{1,100}$/.test(experimentId)) return res.status(400).json({ error: 'Valid experimentId is required' });
  try {
    return await withKeyedSerialLock(conversationLocks, `playground:${experimentId}`, async () => {
      loadPlaygroundSessions();
      const now = Date.now();
      for (const [id, state] of expressAgentPlaygroundSessions) if (state.expiresAt <= now) expressAgentPlaygroundSessions.delete(id);
      let state = expressAgentPlaygroundSessions.get(experimentId);
      if (!state) {
        state = { consecutiveSpamCount: 0, customerMessageCount: 0, isPaused: false, pauseReason: null, pausedAt: null, processedCustomerMessageIds: [], startedAt: now, expiresAt: now + 24 * 60 * 60 * 1000 };
        expressAgentPlaygroundSessions.set(experimentId, state);
      }
      const spamCountBefore = state.consecutiveSpamCount;
      const messageCountBefore = state.customerMessageCount;
      const traceSkip = (reason: string) => ({ node: 'session_control', status: 'info', reason, detail: { isPaused: state!.isPaused, pauseReason: state!.pauseReason, messageLimit: { count: state!.customerMessageCount, max: MAX_CUSTOMER_MESSAGES } } });
      if (messageId && state.processedCustomerMessageIds.includes(messageId)) return res.json({ reply: '', shippingInfo: currentInfo, quickReplies: [], source: 'duplicate', paused: state.isPaused, aiTrace: { source: 'rule', steps: [traceSkip('DUPLICATE_MESSAGE_ID')] } });
      if (messageId) state.processedCustomerMessageIds.push(messageId);
      if (state.isPaused) {
        savePlaygroundSessions();
        console.info(`[CHAT_PAUSED_SKIP] playground=${experimentId} message_id=${messageId || 'none'} reason=${state.pauseReason}`);
        return res.json({ reply: '', shippingInfo: currentInfo, quickReplies: [], source: 'paused', paused: true, aiTrace: { source: 'rule', steps: [traceSkip('CHAT_PAUSED_SKIP')] } });
      }
      if (state.customerMessageCount >= MAX_CUSTOMER_MESSAGES) {
        pauseConversation(state, 'MESSAGE_LIMIT_REACHED');
        savePlaygroundSessions();
        console.info(`[CHAT_PAUSED_SKIP] playground=${experimentId} message_id=${messageId || 'none'} reason=MESSAGE_LIMIT_REACHED`);
        return res.json({ reply: '', shippingInfo: currentInfo, quickReplies: [], source: 'paused', paused: true, aiTrace: { source: 'rule', steps: [traceSkip('CHAT_PAUSED_SKIP')] } });
      }
      state.customerMessageCount += 1;
      savePlaygroundSessions();
      const result: any = await runExpressAgent({ message: message.trim(), history: Array.isArray(history) ? history : [], currentInfo, debug: true, consecutiveSpamCount: spamCountBefore });
      const spam = applySpamAssessment(state, result.spamDetection);
      const reason = result.pauseChat ? 'CONSECUTIVE_SPAM_LIMIT' : getPauseReason(state);
      const trace = result.aiTrace ||= { source: result.source || 'gemini', steps: [] };
      trace.steps ||= [];
      trace.steps.push({ node: 'session_control', status: reason ? 'ok' : spam.valid ? 'info' : 'error', reason: reason || (spam.valid ? 'SESSION_CONTINUES' : 'NO_VALID_GEMINI_ASSESSMENT'), detail: { spamDetection: { isSpam: spam.isSpam, reason: spam.reason, countBefore: spam.countBefore, countAfter: spam.countAfter }, messageLimit: { count: state.customerMessageCount, max: MAX_CUSTOMER_MESSAGES, countBefore: messageCountBefore }, sessionControl: { isPaused: Boolean(reason), pauseReason: reason || null } } });
      if (reason) {
        pauseConversation(state, reason);
        savePlaygroundSessions();
        result.reply = PAUSE_SUPPORT_REPLY;
        result.pauseChat = true;
        console.info(`[Express Agent Playground] Paused experiment=${experimentId} reason=${reason}`);
      }
      savePlaygroundSessions();
      if (result.handoverToOps && !result.pauseChat) {
        result.reply = 'Em chưa đủ căn cứ để xử lý chính xác yêu cầu này. Trong hội thoại thật, hệ thống sẽ chuyển thông tin cho nhân viên; đây chỉ là mô phỏng nên chưa gửi tin cho Ops.';
        result.handoverSimulated = true;
      }
      return res.json(result);
    });
  } catch (error: any) {
    return res.status(500).json({ error: 'EXPRESS_AGENT_ERROR', message: error?.message || 'Agent failed' });
  }
});

