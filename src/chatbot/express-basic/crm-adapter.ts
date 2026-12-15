import type { ExpressBasicDraft } from './types';
import type { ExpressFormInput } from '../../modules/forms/express/types';

/** Read-only compatibility projection for CRM screens still using ShippingInfo. */
export function expressDraftToCrmInfo(draft: ExpressFormInput & Partial<Pick<ExpressBasicDraft, 'senderName' | 'senderPhone' | 'receiverName' | 'receiverPhone'>>): Record<string, unknown> {
  return {
    mainVertical: 'chuyen_hang',
    subVertical: 'express',
    expressBasic: true,
    // Express Basic does not create legacy confirmed orders from CRM snapshots.
    isComplete: false,
    sender: { address: draft.pickup || '', name: draft.senderName || '', phone: draft.senderPhone || '' },
    receiver: { address: draft.destination || '', name: draft.receiverName || '', phone: draft.receiverPhone || '' },
    cargo: {
      name: draft.items.map((item) => item.name).filter(Boolean).join(', '),
      items: draft.items.map((item) => ({ name: item.name, quantity: item.quantity === undefined ? 1 : item.quantity, weight: item.weight, weightUnit: item.weightUnit, dimensions: item.dimensions })),
      specialNotes: draft.notes || '',
    },
    deliveryTime: draft.deliveryTime || '',
  };
}
