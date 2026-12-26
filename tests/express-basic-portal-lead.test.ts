import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createEmptyDraft } from '../src/chatbot/express-basic/draft';
import type { ExpressBasicSession } from '../src/chatbot/express-basic/types';
import { createMemoryZaloLeadLedger, createZaloLeadFileLedger } from '../src/chatbot/express-basic/portal-lead/ledger';
import {
  PortalLeadRejectedError,
  PortalLeadUncertainError,
  extractPhoneSuffix9,
  formatVietnamIso,
  getDedupLookbackHours,
  isUntouchedLeadBotRawLead,
  normalizeVnPhone,
  syncExpressBasicPortalLead,
} from '../src/chatbot/express-basic/portal-lead/service';
import {
  DEFAULT_HOTLINE_NOTE,
  HOTLINE_LEAD_SOURCE,
  LEAD_BOT_USER_ID,
  LEAD_BOT_USERNAME,
  type PortalLeadClientLike,
  type PortalLeadPayload,
  type PortalLeadRecord,
} from '../src/chatbot/express-basic/portal-lead/types';

function makeSession(overrides: Partial<ExpressBasicSession> = {}): ExpressBasicSession {
  const now = Date.parse('2026-12-26T14:00:00+07:00');
  return {
    sessionId: 'sess-1',
    owner: {
      channel: 'ZALO',
      mode: 'NORMAL',
      oaId: 'oa-1',
      customerId: 'cust-1',
      recipientUserId: 'cust-1',
      conversationSessionId: 'conv-1',
    },
    formSent: false,
    formToken: null,
    draftVersion: 3,
    status: 'ACTIVE',
    draft: {
      ...createEmptyDraft(),
      pickup: '293 phố Vọng, Hà Nội',
      destination: 'Vĩnh Bảo, Hải Phòng',
      items: [{ id: 'i1', name: 'hoa quả', quantity: 1, weight: 10, weightUnit: 'kg', dimensions: null }],
      deliveryTime: 'sáng mai',
      senderName: 'Hải',
      senderPhone: '0348006685',
      receiverName: 'Thành',
      receiverPhone: '0328229400',
    },
    history: [],
    quoteHistory: [],
    pendingUpdateIssues: [],
    quoteDelivery: {},
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function makeRawLead(overrides: Partial<PortalLeadRecord> = {}): PortalLeadRecord {
  const base: PortalLeadRecord = {
    _id: 'raw-1',
    code: 'DC182780',
    status: 'lead',
    productType: 'express_lead',
    createdAt: '2026-12-26T04:00:00.000Z',
    __v: 0,
    note: DEFAULT_HOTLINE_NOTE,
    user: { _id: LEAD_BOT_USER_ID, username: LEAD_BOT_USERNAME, email: 'lead_bot@gmail.com' },
    bookingUser: { phone: '+84348006685', fullName: '', extraPhones: [] },
    beneficiary: { phone: '', fullName: '' },
    operatingNotes: [],
    payment: { status: 'draft', method: 'cash', totalCost: 0, receiver: 'company', mode: 'prepaid', payer: { username: 'Người gửi trả' } },
    express: {
      state: 'Mới tiếp nhận',
      transferState: 'Chưa điều',
      source: HOTLINE_LEAD_SOURCE,
      info: '',
      types: [''],
      timeArises: '',
      packages: [],
      providers: [],
      price: 0,
      shipFee: 0,
      serviceFee: 0,
      pricePerKg: 0,
      vatFee: 0,
      salesman: { _id: LEAD_BOT_USER_ID, username: LEAD_BOT_USERNAME },
    },
  };
  return {
    ...base,
    ...overrides,
    user: overrides.user !== undefined ? overrides.user : base.user,
    bookingUser: overrides.bookingUser ? { ...base.bookingUser, ...overrides.bookingUser } : base.bookingUser,
    beneficiary: overrides.beneficiary ? { ...base.beneficiary, ...overrides.beneficiary } : base.beneficiary,
    payment: overrides.payment ? { ...base.payment, ...overrides.payment } : base.payment,
    express: overrides.express ? { ...base.express, ...overrides.express } : base.express,
  };
}

function makeFakeClient(options: {
  created?: { id: string; code: string };
  createError?: Error;
  rows?: PortalLeadRecord[];
} = {}) {
  const createdPayloads: PortalLeadPayload[] = [];
  const searchCalls: Array<{ suffix9: string; createStartTime: string; createEndTime: string }> = [];
  const notes: Array<{ id: string; content: string }> = [];
  const client: PortalLeadClientLike = {
    async create(payload) {
      createdPayloads.push(payload);
      if (options.createError) throw options.createError;
      return options.created ?? { id: 'new-id', code: 'DC182999' };
    },
    async searchRecentByPhone(params) {
      searchCalls.push(params);
      return options.rows ?? [];
    },
    async addOperatingNote(id, content) {
      notes.push({ id, content });
    },
  };
  return { client, createdPayloads, searchCalls, notes };
}

test('normalizeVnPhone and extractPhoneSuffix9 handle +84, 84, 0, spaces', () => {
  assert.equal(normalizeVnPhone('0348006685'), '+84348006685');
  assert.equal(normalizeVnPhone('+84348006685'), '+84348006685');
  assert.equal(normalizeVnPhone('84 348-006.685'), '+84348006685');
  assert.equal(normalizeVnPhone('034800668'), null);
  assert.equal(normalizeVnPhone('not-a-phone'), null);
  assert.equal(extractPhoneSuffix9('0348006685'), '348006685');
  assert.equal(extractPhoneSuffix9('+84328229400'), '328229400');
});

test('getDedupLookbackHours defaults to 72 and honors env override', () => {
  assert.equal(getDedupLookbackHours({}), 72);
  assert.equal(getDedupLookbackHours({ DEDUP_LOOKBACK_HOURS: '48' }), 48);
  assert.equal(getDedupLookbackHours({ DEDUP_LOOKBACK_HOURS: '-5' }), 72);
  assert.equal(formatVietnamIso(Date.parse('2026-12-26T00:00:00.000Z')), '2026-12-26T07:00:00.000+07:00');
});

test('isUntouchedLeadBotRawLead accepts blank raw lead and rejects modified leads', () => {
  assert.equal(isUntouchedLeadBotRawLead(makeRawLead()), true);
  assert.equal(isUntouchedLeadBotRawLead(makeRawLead({ note: '' })), true);

  assert.equal(isUntouchedLeadBotRawLead(makeRawLead({ status: 'new' })), false);
  assert.equal(isUntouchedLeadBotRawLead(makeRawLead({ __v: 1 })), false);
  assert.equal(isUntouchedLeadBotRawLead(makeRawLead({ bookingUser: { phone: '+84348006685', fullName: 'Hải' } })), false);
  assert.equal(isUntouchedLeadBotRawLead(makeRawLead({ beneficiary: { phone: '+84328229400', fullName: '' } })), false);
  assert.equal(isUntouchedLeadBotRawLead(makeRawLead({ startPoint: { address: '293 phố Vọng' } })), false);
  assert.equal(isUntouchedLeadBotRawLead(makeRawLead({ endPoint: { address: 'Vĩnh Bảo' } })), false);
  assert.equal(isUntouchedLeadBotRawLead(makeRawLead({ note: 'Khách đã gọi lại' })), false);
  assert.equal(isUntouchedLeadBotRawLead(makeRawLead({ operatingNotes: [{ content: 'note' }] })), false);
  assert.equal(isUntouchedLeadBotRawLead(makeRawLead({ payment: { totalCost: 250000 } })), false);
  assert.equal(isUntouchedLeadBotRawLead(makeRawLead({ user: { _id: 'other', username: 'staff_a' } })), false);
  assert.equal(isUntouchedLeadBotRawLead(makeRawLead({
    express: { ...makeRawLead().express!, handler: { _id: 'h1', username: 'ops' } },
  })), false);
  assert.equal(isUntouchedLeadBotRawLead(makeRawLead({
    express: { ...makeRawLead().express!, source: 'Zalo OA' },
  })), false);
  assert.equal(isUntouchedLeadBotRawLead(makeRawLead({
    express: { ...makeRawLead().express!, info: 'hoa quả' },
  })), false);
  assert.equal(isUntouchedLeadBotRawLead(makeRawLead({
    express: { ...makeRawLead().express!, types: ['Hàng tươi sống'] },
  })), false);
  assert.equal(isUntouchedLeadBotRawLead(makeRawLead({
    express: { ...makeRawLead().express!, price: 100000 },
  })), false);
  assert.equal(isUntouchedLeadBotRawLead(makeRawLead({
    express: { ...makeRawLead().express!, providers: [{ code: 'P1' }] },
  })), false);
});

test('selects newest untouched raw lead when multiple sender duplicates exist and ignores >72h rows', async () => {
  const nowMs = Date.parse('2026-12-26T14:00:00+07:00');
  const ledger = createMemoryZaloLeadLedger();
  const fake = makeFakeClient({
    rows: [
      makeRawLead({ _id: 'old-73h', code: 'DC182700', createdAt: new Date(nowMs - 73 * 3600_000).toISOString() }),
      makeRawLead({ _id: 'raw-older', code: 'DC182779', createdAt: new Date(nowMs - 4 * 3600_000).toISOString() }),
      makeRawLead({ _id: 'raw-newest', code: 'DC182780', createdAt: new Date(nowMs - 3 * 3600_000).toISOString() }),
      makeRawLead({ _id: 'new-id', code: 'DC182999', createdAt: new Date(nowMs).toISOString() }),
    ],
  });

  const result = await syncExpressBasicPortalLead({
    session: makeSession(),
    acceptedPriceVnd: 350_000,
    nowMs,
    ledger,
    client: fake.client,
    env: {},
  });

  assert.equal(result.outcome, 'CREATED');
  assert.equal(result.matchKind, 'SENDER_RAW');
  assert.deepEqual(result.matchedRawCodes, ['DC182780']);
  assert.deepEqual(result.olderDuplicateCodes, ['DC182779']);
  assert.equal(fake.createdPayloads.length, 1);
  assert.equal(fake.createdPayloads[0].source, 'Zalo OA');
  assert.equal(fake.searchCalls.length, 2);
  assert.deepEqual(fake.searchCalls.map((c) => c.suffix9).sort(), ['328229400', '348006685']);
  assert.equal(fake.notes.length, 2);
  assert.equal(fake.notes[0].id, 'raw-newest');
  assert.match(fake.notes[0].content, /DC182999/);
  assert.match(fake.notes[0].content, /DC182779/);
  assert.equal(fake.notes[1].id, 'new-id');
  assert.match(fake.notes[1].content, /DC182780/);
});

test('receiverPhone-only match warns Ops without treating as confirmed duplicate', async () => {
  const nowMs = Date.parse('2026-12-26T14:00:00+07:00');
  const ledger = createMemoryZaloLeadLedger();
  const fake = makeFakeClient({
    rows: [
      makeRawLead({
        _id: 'recv-raw',
        code: 'DC182810',
        createdAt: new Date(nowMs - 2 * 3600_000).toISOString(),
        bookingUser: { phone: '+84328229400', fullName: '', extraPhones: [] },
      }),
    ],
  });

  const result = await syncExpressBasicPortalLead({
    session: makeSession(),
    nowMs,
    ledger,
    client: fake.client,
    env: {},
  });

  assert.equal(result.outcome, 'CREATED');
  assert.equal(result.matchKind, 'RECEIVER_ONLY');
  assert.deepEqual(result.matchedRawCodes, []);
  assert.deepEqual(result.receiverWarningCodes, ['DC182810']);
  assert.ok(fake.notes.some((n) => n.id === 'new-id' && /người nhận/iu.test(n.content) && n.content.includes('DC182810')));
});

test('#test mode and ZALO TEST owner skip real API calls (dry-run)', async () => {
  const ledger = createMemoryZaloLeadLedger();
  const fake = makeFakeClient();

  const res1 = await syncExpressBasicPortalLead({
    session: makeSession(),
    message: '#test gửi hàng',
    ledger,
    client: fake.client,
  });
  const res2 = await syncExpressBasicPortalLead({
    session: makeSession({
      owner: {
        channel: 'ZALO',
        mode: 'TEST',
        oaId: 'oa-1',
        customerId: 'cust-1',
        recipientUserId: 'cust-1',
        conversationSessionId: 'test-1',
      },
    }),
    ledger,
    client: fake.client,
  });

  assert.equal(res1.outcome, 'DRY_RUN');
  assert.equal(res2.outcome, 'DRY_RUN');
  assert.equal(fake.createdPayloads.length, 0);
});

test('idempotency suppresses duplicates on CREATED, allows new session, and locks UNCERTAIN without retrying', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zalo-lead-ledger-'));
  const file = path.join(dir, 'ledger.json');
  try {
    const ledger = createZaloLeadFileLedger(file);
    const fakeOk = makeFakeClient({ created: { id: 'id-1', code: 'DC183001' } });
    const session1 = makeSession({ sessionId: 's1', draftVersion: 2 });

    const first = await syncExpressBasicPortalLead({ session: session1, quoteCode: 'BG2612-001', ledger, client: fakeOk.client });
    const retry = await syncExpressBasicPortalLead({ session: session1, quoteCode: 'BG2612-001', ledger, client: fakeOk.client });
    const newOrder = await syncExpressBasicPortalLead({
      session: makeSession({ sessionId: 's2', draftVersion: 1 }),
      quoteCode: 'BG2612-002',
      ledger,
      client: fakeOk.client,
    });

    assert.equal(first.outcome, 'CREATED');
    assert.equal(retry.outcome, 'DUPLICATE_ALREADY_CREATED');
    assert.equal(retry.portalLeadCode, 'DC183001');
    assert.equal(newOrder.outcome, 'CREATED');
    assert.equal(fakeOk.createdPayloads.length, 2);

    const fakeUncertain = makeFakeClient({ createError: new PortalLeadUncertainError('timeout') });
    const sessionU = makeSession({ sessionId: 's-uncertain', draftVersion: 1 });
    const u1 = await syncExpressBasicPortalLead({ session: sessionU, ledger, client: fakeUncertain.client });
    const u2 = await syncExpressBasicPortalLead({ session: sessionU, ledger, client: fakeUncertain.client });

    assert.equal(u1.outcome, 'UNCERTAIN');
    assert.equal(u2.outcome, 'UNCERTAIN_LOCKED');
    assert.equal(fakeUncertain.createdPayloads.length, 1);

    const fakeReject = makeFakeClient({ createError: new PortalLeadRejectedError('HTTP 401') });
    const sessionR = makeSession({ sessionId: 's-reject', draftVersion: 1 });
    const r1 = await syncExpressBasicPortalLead({ session: sessionR, ledger, client: fakeReject.client });
    assert.equal(r1.outcome, 'FAILED');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
