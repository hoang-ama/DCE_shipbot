import type { ShippingInfo } from '../../../shared/types';
import { normalizeFormWeight, validDimensions, validQuantity } from '../../../modules/forms/express/validator';
import type { ExpressFormInput } from '../../../modules/forms/express/types';
import { resolveProvinceFromAddress } from '../../../shared/data/vnAdministrative';

export type PricingAdapterResult =
  | { ok: true; shippingInfo: ShippingInfo }
  | { ok: false; reason: string };

const toKg = (weight: number | null, unit: string): number | null =>
  weight === null ? null : normalizeFormWeight(weight, unit);

/** Convert accepted Express Basic cargo groups into the shared pricing input. */
export function adaptExpressDraftToPricing(draft: ExpressFormInput): PricingAdapterResult {
  const items = draft.items;
  if (!items.length) return { ok: false, reason: 'NO_CARGO_ITEMS' };
  const addressCity = (field: 'pickup' | 'destination', raw: string) => {
    const resolution = draft.addressResolution?.[field];
    return resolution?.rawAddress.trim() === raw.trim() && resolution.status === 'RESOLVED'
      ? resolution.city || resolveProvinceFromAddress(raw).city
      : resolveProvinceFromAddress(raw).city;
  };
  const senderCity = addressCity('pickup', draft.pickup);
  const receiverCity = addressCity('destination', draft.destination);
  if (!senderCity || !receiverCity) return { ok: false, reason: 'PROVINCE_REQUIRED' };
  if (items.some((item) => !validQuantity(item.quantity))) return { ok: false, reason: 'INVALID_ITEM_QUANTITY' };
  const weighted = items.map((item) => {
    const unitWeight = toKg(item.weight, item.weightUnit);
    return unitWeight === null ? null : unitWeight * item.quantity!;
  });
  if (weighted.some((weight) => weight !== null && (!Number.isFinite(weight) || weight <= 0))) {
    return { ok: false, reason: 'INVALID_NORMALIZED_WEIGHT' };
  }
  const dimensionGroups = items.map((item) => validDimensions(item.dimensions) ? item.dimensions : null);
  const hasWeight = weighted.map((weight) => weight !== null);
  const hasDimensions = dimensionGroups.map((dimensions) => dimensions !== null);
  if (items.some((_item, index) => !hasWeight[index] && !hasDimensions[index])) {
    return { ok: false, reason: 'NO_PRICEABLE_WEIGHT_OR_DIMENSIONS' };
  }
  const allWeightsKnown = hasWeight.every(Boolean);
  const noWeightsKnown = hasWeight.every((value) => !value);
  const allDimensionsKnown = hasDimensions.every(Boolean);
  // Weight-only groups mixed with dimensions-only groups cannot provide both
  // aggregate measurements required for the engine's existing max formula.
  if (!allWeightsKnown && !(noWeightsKnown && allDimensionsKnown)) {
    return { ok: false, reason: 'MIXED_CARGO_WEIGHT_DIMENSIONS_UNSUPPORTED' };
  }

  const normalizedItems = items.map((item, index) => ({
    name: item.name,
    weight: weighted[index] === null ? '' : `${weighted[index]} kg`,
    weightKg: weighted[index] ?? 0,
  }));
  const onlyDimensions = items.length === 1 ? dimensionGroups[0] : null;
  const dimensions = onlyDimensions
    ? {
      length: onlyDimensions.length,
      width: onlyDimensions.width,
      height: onlyDimensions.height,
      raw: `${onlyDimensions.length} x ${onlyDimensions.width} x ${onlyDimensions.height} cm`,
    }
    : { length: null, width: null, height: null, raw: '' };
  const totalWeight = allWeightsKnown
    ? Math.round(weighted.reduce<number>((sum, weight) => sum + (weight ?? 0), 0) * 1_000_000) / 1_000_000
    : null;
  const totalVolumeCm3 = dimensionGroups.reduce((sum, dimensions, index) => dimensions
    ? sum + (dimensions as { length: number; width: number; height: number }).length
      * (dimensions as { length: number; width: number; height: number }).width
      * (dimensions as { length: number; width: number; height: number }).height
      * items[index].quantity!
    : sum, 0);
  if (!Number.isFinite(totalVolumeCm3)) return { ok: false, reason: 'INVALID_NORMALIZED_VOLUME' };

  const shippingInfo: ShippingInfo = {
    sender: { address: draft.pickup.trim(), city: senderCity },
    receiver: { address: draft.destination.trim(), city: receiverCity },
    cargo: {
      items: totalWeight !== null ? normalizedItems : [],
      name: items.map((item) => item.name).join(', '),
      weight: totalWeight === null ? '' : `${totalWeight} kg`,
      weightKg: totalWeight,
      ...(totalVolumeCm3 > 0 ? { totalVolumeCm3 } : {}),
      dimensions,
      category: '',
      specialNotes: draft.notes.trim(),
    },
    deliveryTime: draft.deliveryTime.trim(),
    missingFields: [],
    missingKeys: [],
    completionRate: 100,
    isComplete: true,
  };

  return { ok: true, shippingInfo };
}
