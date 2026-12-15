import { extractGoogleMapsMetadata, parseGoogleMapsLocation } from '../../shared/data/vnAdministrative';
import { expandMapsUrl } from '../../shared/data/googleMapsLinks';
import { cleanAddressText } from '../extraction/express';
import { addressRefines, norm, provinceOf, resolveAddressForDraft } from '../validation/field-check';
import { normalizeAddress } from './address';
import { callGemini } from './gemini-client';
import type { AITraceStep } from '../../shared/types';

export type AgentAddressSide = 'pickup' | 'destination';
export type AgentAddressResolution = {
  status: 'RESOLVED' | 'PARTIAL' | 'INVALID' | 'ERROR';
  side: AgentAddressSide;
  rawAddress: string;
  address: string;
  candidate?: string;
  source: 'dce_maps_parser' | 'dce_lookup' | 'customer_explicit' | 'legacy_lookup' | 'gemini_inferred' | 'unresolved';
  confidence: number;
  apiVerified: boolean;
  provider?: string;
  hasWardCommune: boolean;
  addressReady: boolean;
  reason: string;
  city?: string;
  mapsResolution?: Record<string, unknown>;
  enrichmentTrace?: AITraceStep[];
};

const wardPattern = /(?:^|[\s,])(?:phường|xã|thị trấn|p\.|x\.)\s+[\p{L}\d]/iu;
const safeAddressInput = (raw: string) => cleanAddressText(raw).replace(/^\s*(?:địa chỉ|điểm lấy|điểm giao|pickup|destination)\s*[:：-]\s*/iu, '').trim();

/** Resolve an address selected by the Gemini tool. Do not require its normalized value to occur verbatim in customer text. */
export async function resolveAgentAddress(rawInput: string, side: AgentAddressSide): Promise<AgentAddressResolution> {
  const rawAddress = safeAddressInput(String(rawInput || '').slice(0, 1200));
  const base = (values: Partial<AgentAddressResolution>): AgentAddressResolution => ({ status: 'PARTIAL', side, rawAddress, address: rawAddress, source: 'unresolved', confidence: 0, apiVerified: false, hasWardCommune: false, addressReady: false, reason: 'ADDRESS_NOT_RESOLVED', ...values, city: values.city || provinceOf(String(values.address || values.candidate || rawAddress)) || undefined });
  if (!rawAddress || !['pickup', 'destination'].includes(side)) return base({ status: 'INVALID', reason: 'INVALID_INPUT' });

  const isUrl = /https?:\/\//iu.test(rawAddress);
  const maps = isUrl ? await expandMapsUrl(rawAddress) : null;
  if (isUrl && !maps) return base({ status: 'INVALID', reason: 'MAPS_URL_NOT_ALLOWLISTED' });
  const mapsMetadata = maps ? extractGoogleMapsMetadata(maps.url.href) : undefined;
  const mapsResolution = maps ? {
    lookup: 'DCE local Maps parser and address data',
    followedUrls: maps.followed,
    finalUrl: maps.url.href,
    parserMatched: Boolean(parseGoogleMapsLocation(maps.url.href) || mapsMetadata?.placeName),
    ...(mapsMetadata ? { metadata: mapsMetadata } : {}),
  } : undefined;
  const mapsInput = maps?.url.href || rawAddress;
  const parsed = parseGoogleMapsLocation(mapsInput);
  if (parsed?.address) {
    const generic = /^(?:khu vực|trung tâm)\b/iu.test(parsed.address);
    const ready = parsed.hasWardCommune && !generic;
    return base({ status: 'RESOLVED', address: parsed.address || rawAddress, candidate: parsed.address, source: 'dce_maps_parser', confidence: ready ? .84 : .58, apiVerified: false, provider: 'DCE local map data', hasWardCommune: parsed.hasWardCommune && !generic, addressReady: true, reason: ready ? 'DCE_MAPS_LOCATION_MATCH' : 'GEMINI_ADDRESS_ACCEPTED', mapsResolution });
  }

  const clean = cleanAddressText(rawAddress);
  if (wardPattern.test(clean)) return base({ status: 'RESOLVED', address: clean, source: 'gemini_inferred', confidence: .92, apiVerified: false, hasWardCommune: true, addressReady: true, reason: 'GEMINI_ADDRESS_ACCEPTED', mapsResolution });
  const local = resolveAddressForDraft(clean);
  const localCandidate = String(local.resolvedAddress || local.address || '').trim();
  if (local.addressReady && local.hasWardCommune && localCandidate && !/^(?:khu vực|trung tâm)\b/iu.test(localCandidate)) return base({ status: 'RESOLVED', address: localCandidate, candidate: localCandidate, source: 'dce_lookup', confidence: .8, apiVerified: false, provider: 'DCE local map data', hasWardCommune: true, addressReady: true, reason: 'DCE_LOCAL_LOOKUP_MATCH', mapsResolution });

  // Reuse the legacy enrichment path: DCE local reverse lookup first, then a
  // constrained Gemini address normalization when local data has no ward.
  // This is inference, not a Google Maps/Geocoding API verification.
  if (!isUrl) {
    const enrichmentTrace: AITraceStep[] = [];
    const enriched = await normalizeAddress(clean, callGemini, (step) => enrichmentTrace.push(step), side);
    if (enriched.addressReady && enriched.hasWardCommune && enriched.resolvedAddress) {
      const inferred = enriched.addressResolution === 'gemini_inferred';
      return base({
        status: 'RESOLVED',
        address: enriched.resolvedAddress,
        candidate: enriched.resolvedAddress,
        source: inferred ? 'gemini_inferred' : enriched.addressResolution === 'legacy_lookup' ? 'legacy_lookup' : 'customer_explicit',
        confidence: inferred ? .7 : .8,
        apiVerified: false,
        provider: inferred ? 'Gemini inference + DCE local checks' : 'DCE local address data',
        hasWardCommune: true,
        addressReady: true,
        reason: inferred ? 'GEMINI_ADDRESS_INFERRED' : 'DCE_ADDRESS_ENRICHED',
        mapsResolution,
        enrichmentTrace,
      });
    }
    if (enrichmentTrace.length) {
      const acceptedAddress = enriched.resolvedAddress || (localCandidate && addressRefines(rawAddress, localCandidate) ? localCandidate : clean);
      return base({
        status: 'RESOLVED', address: acceptedAddress,
        candidate: localCandidate && localCandidate !== acceptedAddress ? localCandidate : undefined,
        source: 'gemini_inferred', confidence: .65, apiVerified: false,
        provider: 'Gemini output (not Google Maps verified)',
        hasWardCommune: wardPattern.test(acceptedAddress) || Boolean(local.hasWardCommune),
        addressReady: true, reason: 'GEMINI_ADDRESS_ACCEPTED',
        mapsResolution,
        enrichmentTrace,
      });
    }
  }
  // Gemini selected this value as the address for the requested side. Preserve it even
  // when the local reference data cannot enrich it; pricing/operations can still use it.
  const acceptedAddress = localCandidate && addressRefines(rawAddress, localCandidate) ? localCandidate : clean;
  return base({ status: 'RESOLVED', address: acceptedAddress, candidate: localCandidate && localCandidate !== acceptedAddress ? localCandidate : undefined, source: 'gemini_inferred', confidence: .65, apiVerified: false, provider: 'Gemini output (not Google Maps verified)', hasWardCommune: wardPattern.test(acceptedAddress) || Boolean(local.hasWardCommune), addressReady: true, reason: 'GEMINI_ADDRESS_ACCEPTED', mapsResolution });
}

export const normalizeAddressSide = (side: AgentAddressSide) => side === 'pickup' ? 'sender' : 'receiver';
export const addressIsSameAsOtherSide = (address: string, other: string) => Boolean(norm(address) && norm(address) === norm(other));
export const addressMatchesSavedValue = (saved: string, candidate: string) => addressIsSameAsOtherSide(saved, candidate) || addressRefines(saved, candidate);
