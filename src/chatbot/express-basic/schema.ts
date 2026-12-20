import { Type } from '../services/gemini-client';
import type { WeightUnit } from '../../modules/forms/express/types';

const weightUnits: WeightUnit[] = ['kg', 'g', 'lạng', 'yến', 'tạ', 'tấn'];
const nullableString = { type: Type.STRING, nullable: true };
const nullableNumber = { type: Type.NUMBER, nullable: true };
const dimensionsSchema = { type: Type.OBJECT, nullable: true, required: ['length', 'width', 'height'], properties: { length: nullableNumber, width: nullableNumber, height: nullableNumber } };
const spamAssessment = { type: Type.OBJECT, required: ['isSpam', 'reason'], properties: { isSpam: { type: Type.BOOLEAN }, reason: { type: Type.STRING } } };

export const EXPRESS_BASIC_GEMINI_1_SCHEMA = {
  type: Type.OBJECT,
  required: ['fields', 'unresolvedFields', 'requestQuote', 'stopRequested', 'spamAssessment', 'replyAction', 'reply'],
  properties: {
    fields: { type: Type.OBJECT, required: ['pickup', 'destination', 'items', 'deliveryTime', 'notes'], properties: {
      pickup: nullableString, destination: nullableString,
      items: { type: Type.ARRAY, nullable: true, items: { type: Type.OBJECT, required: ['operationId', 'operation', 'id', 'name', 'quantity', 'weight', 'weightUnit', 'dimensions'], properties: {
        operationId: { type: Type.STRING }, operation: { type: Type.STRING, enum: ['ADD', 'UPDATE', 'REMOVE'] }, id: nullableString, name: nullableString, quantity: { type: Type.INTEGER, nullable: true }, weight: nullableNumber, weightUnit: { type: Type.STRING, enum: weightUnits, nullable: true }, dimensions: dimensionsSchema,
      } } },
      deliveryTime: nullableString, notes: nullableString,
    } },
    unresolvedFields: { type: Type.ARRAY, items: { type: Type.STRING } }, requestQuote: { type: Type.BOOLEAN }, stopRequested: { type: Type.BOOLEAN }, spamAssessment,
    replyAction: { type: Type.STRING, enum: ['CONTINUE', 'SILENT', 'ACKNOWLEDGE'] }, reply: nullableString,
  },
} satisfies Record<string, unknown>;

export const EXPRESS_BASIC_GEMINI_3_SCHEMA = {
  type: Type.OBJECT,
  required: ['fields', 'priceAcceptance', 'shippingUpdateRequested', 'requestQuote', 'stopRequested', 'spamAssessment'],
  properties: {
    fields: { type: Type.OBJECT, required: ['senderName', 'senderPhone', 'receiverName', 'receiverPhone'], properties: {
      senderName: nullableString, senderPhone: nullableString, receiverName: nullableString, receiverPhone: nullableString,
    } },
    priceAcceptance: { type: Type.STRING, enum: ['ACCEPTED', 'REJECTED', 'NONE'] },
    shippingUpdateRequested: { type: Type.BOOLEAN }, requestQuote: { type: Type.BOOLEAN }, stopRequested: { type: Type.BOOLEAN }, spamAssessment,
  },
} satisfies Record<string, unknown>;

export const EXPRESS_BASIC_GEMINI_2_5_SCHEMA = {
  type: Type.OBJECT, required: ['decision'], properties: { decision: { type: Type.STRING, enum: ['CONFIRMED', 'EDIT_REQUESTED', 'UNCLEAR'] } },
} satisfies Record<string, unknown>;

export const EXPRESS_BASIC_GEMINI_2_SCHEMA = { type: Type.OBJECT, required: ['reply'], properties: { reply: { type: Type.STRING } } } satisfies Record<string, unknown>;
export type ExpressBasicCollectionAddressField = 'pickup' | 'destination';

export function createExpressBasicGemini2CollectionSchema(requestedFields: readonly ExpressBasicCollectionAddressField[]) {
  const properties = Object.fromEntries(requestedFields.map((field) => [field, { type: Type.BOOLEAN }]));
  return {
    type: Type.OBJECT, required: ['reply', 'addressValidation'], properties: {
      reply: { type: Type.STRING },
      addressValidation: { type: Type.OBJECT, required: [...requestedFields], properties },
    },
  } satisfies Record<string, unknown>;
}

export const EXPRESS_BASIC_GEMINI_2_COLLECTION_SCHEMA = createExpressBasicGemini2CollectionSchema(['pickup', 'destination']);
export const EXPRESS_BASIC_GEMINI_4_SCHEMA = EXPRESS_BASIC_GEMINI_2_SCHEMA;

// Compatibility exports for callers/tests that still import the former names.
export const EXPRESS_BASIC_SCHEMA = EXPRESS_BASIC_GEMINI_1_SCHEMA;
export const EXPRESS_BASIC_FINAL_SCHEMA = EXPRESS_BASIC_GEMINI_2_SCHEMA;
