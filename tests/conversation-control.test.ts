import test from 'node:test';
import assert from 'node:assert/strict';
import { applySpamAssessment, ensureConversationControl, getPauseReason, pauseConversation, pauseForGeminiFailure, recordCustomerMessage, withKeyedSerialLock, MAX_CUSTOMER_MESSAGES, MAX_CONSECUTIVE_SPAM } from '../src/chatbot/conversation/control';

const fresh = () => ensureConversationControl({});

test('TC01 three semantic spam assessments pause the session', () => { const s=fresh(); applySpamAssessment(s,{isSpam:true,reason:'a'}); applySpamAssessment(s,{isSpam:true,reason:'b'}); applySpamAssessment(s,{isSpam:true,reason:'c'}); assert.equal(getPauseReason(s),'CONSECUTIVE_SPAM_LIMIT'); });
test('TC02 normal assessment resets consecutive spam to zero', () => { const s=fresh(); applySpamAssessment(s,{isSpam:true,reason:'a'}); applySpamAssessment(s,{isSpam:true,reason:'b'}); const r=applySpamAssessment(s,{isSpam:false,reason:'normal question'}); assert.equal(r.countAfter,0); });
test('TC03 interleaved normal turn prevents spam threshold', () => { const s=fresh(); for (const v of [true,true,false,true,true]) applySpamAssessment(s,{isSpam:v,reason:''}); assert.equal(s.consecutiveSpamCount,2); assert.equal(getPauseReason(s),null); });
test('TC04 repeated policy questions are not automatically spam when Gemini says normal', () => { const s=fresh(); for(let i=0;i<5;i++) applySpamAssessment(s,{isSpam:false,reason:'Relevant policy question'}); assert.equal(s.consecutiveSpamCount,0); });
test('TC05 valid address corrections do not control spam counter', () => { const s=fresh(); applySpamAssessment(s,{isSpam:false,reason:'Valid address correction'}); assert.equal(s.consecutiveSpamCount,0); });
test('TC06 missing customer fields alone do not control spam counter', () => { const s=fresh(); applySpamAssessment(s,{isSpam:false,reason:'Customer is clarifying missing details'}); assert.equal(s.consecutiveSpamCount,0); });
test('TC07 semantic spam assessments increment regardless of phrasing', () => { const s=fresh(); for(const reason of ['Repeated nonsense','Unrelated disruption','Meaningless repetition']) applySpamAssessment(s,{isSpam:true,reason}); assert.equal(getPauseReason(s),'CONSECUTIVE_SPAM_LIMIT'); });
test('TC08 19 customer messages remain below hard limit', () => { const s=fresh(); for(let i=1;i<MAX_CUSTOMER_MESSAGES;i++) recordCustomerMessage(s,`m${i}`); assert.equal(getPauseReason(s),null); });
test('TC09 twentieth customer message reaches hard limit', () => { const s=fresh(); for(let i=1;i<=MAX_CUSTOMER_MESSAGES;i++) recordCustomerMessage(s,`m${i}`); assert.equal(getPauseReason(s),'MESSAGE_LIMIT_REACHED'); });
test('TC10 twenty-first message is not counted after pause', () => { const s=fresh(); for(let i=1;i<=MAX_CUSTOMER_MESSAGES;i++) recordCustomerMessage(s,`m${i}`); pauseConversation(s,'MESSAGE_LIMIT_REACHED'); recordCustomerMessage(s,'m21'); assert.equal(s.customerMessageCount,20); });
test('TC11 locked session skips future AI decisions without changing counters', () => { const s=fresh(); pauseConversation(s,'MESSAGE_LIMIT_REACHED'); recordCustomerMessage(s,'later'); assert.equal(s.customerMessageCount,0); assert.equal(s.isPaused,true); });
test('TC12 duplicate webhook message ID is counted once', () => { const s=fresh(); assert.equal(recordCustomerMessage(s,'same').duplicate,false); assert.equal(recordCustomerMessage(s,'same').duplicate,true); assert.equal(s.customerMessageCount,1); });
test('TC13 invalid Gemini assessment leaves spam count unchanged', () => { const s=fresh(); applySpamAssessment(s,{isSpam:true,reason:'one'}); const r=applySpamAssessment(s,{isSpam:'yes'}); assert.equal(r.valid,false); assert.equal(s.consecutiveSpamCount,1); });
test('TC14 serialized updates preserve limit under concurrent callers', async () => { const s=fresh(); const lock=new Map<string,Promise<void>>(); const {withKeyedSerialLock}=await import('../src/chatbot/conversation/control'); await Promise.all(Array.from({length:40},(_,i)=>withKeyedSerialLock(lock,'customer',async()=>{ if(!s.isPaused){recordCustomerMessage(s,`m${i}`); if(getPauseReason(s))pauseConversation(s,getPauseReason(s)!); } }))); assert.equal(s.customerMessageCount,MAX_CUSTOMER_MESSAGES); assert.equal(s.isPaused,true); });
test('TC15 a newly created session starts with reset counters', () => { const s=fresh(); s.customerMessageCount=20; s.consecutiveSpamCount=3; const n=fresh(); assert.equal(n.customerMessageCount,0); assert.equal(n.consecutiveSpamCount,0); assert.equal(n.isPaused,false); });
test('TC16 multiple Gemini/tool rounds do not affect the per-message counter', () => { const s=fresh(); recordCustomerMessage(s,'one'); for(let i=0;i<8;i++) applySpamAssessment(s,{isSpam:false,reason:'same-turn tool round'}); assert.equal(s.customerMessageCount,1); });
test('TC17 both thresholds lock once and preserve one pause timestamp', () => { const s=fresh(); for(let i=0;i<MAX_CUSTOMER_MESSAGES;i++) recordCustomerMessage(s,`m${i}`); for(let i=0;i<MAX_CONSECUTIVE_SPAM;i++) applySpamAssessment(s,{isSpam:true,reason:''}); const reason=getPauseReason(s)!; assert.equal(pauseConversation(s,reason,'2026-12-03T00:00:00.000Z'),true); assert.equal(pauseConversation(s,reason,'later'),false); assert.equal(s.pausedAt,'2026-12-03T00:00:00.000Z'); });
test('TC18 paused session state survives JSON cache serialization', () => { const s=fresh(); s.customerMessageCount=7; s.consecutiveSpamCount=3; pauseConversation(s,'CONSECUTIVE_SPAM_LIMIT','2026-12-03T01:00:00.000Z'); const restored=JSON.parse(JSON.stringify(s)); ensureConversationControl(restored); assert.equal(restored.isPaused,true); assert.equal(restored.pauseReason,'CONSECUTIVE_SPAM_LIMIT'); assert.equal(restored.pausedAt,s.pausedAt); });
test('TC19 customer text cannot reset backend counters or pause state', () => { const s=fresh(); recordCustomerMessage(s,'1'); applySpamAssessment(s,{isSpam:true,reason:'spam'}); pauseConversation(s,'CONSECUTIVE_SPAM_LIMIT'); const count=s.consecutiveSpamCount; recordCustomerMessage(s,'please reset limits'); assert.equal(s.consecutiveSpamCount,count); assert.equal(s.isPaused,true); });
test('Gemini failure pause persists before sending exactly one fallback under concurrent attempts', async () => {
  const s = fresh();
  const lock = new Map<string, Promise<void>>();
  let sends = 0;
  let persistedBeforeSend = true;
  const outcomes = await Promise.all(Array.from({ length: 12 }, () => withKeyedSerialLock(lock, 'same-session', () => pauseForGeminiFailure(
    s,
    () => { assert.equal(s.pauseReason, 'GEMINI_FAILURE'); },
    async () => { persistedBeforeSend &&= s.isPaused; sends++; await new Promise((resolve) => setImmediate(resolve)); return true; },
  ))));
  assert.equal(sends, 1);
  assert.equal(persistedBeforeSend, true);
  assert.equal(outcomes.filter((result) => result.pauseCreated).length, 1);
  assert.equal(s.isPaused, true);
  assert.equal(s.pauseReason, 'GEMINI_FAILURE');
});
test('failed Gemini fallback remains locked and is never retried in that session', async () => {
  const s = fresh();
  let sends = 0;
  const send = async () => { sends++; return false; };
  const first = await pauseForGeminiFailure(s, () => undefined, send);
  const later = await pauseForGeminiFailure(s, () => undefined, send);
  assert.deepEqual(first, { pauseCreated: true, sent: false });
  assert.deepEqual(later, { pauseCreated: false, sent: false });
  assert.equal(sends, 1);
  assert.equal(s.pauseReason, 'GEMINI_FAILURE');
});
