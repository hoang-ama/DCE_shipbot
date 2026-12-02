import { parseGoogleMapsLocation } from '../../shared/data/vnAdministrative';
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

const allowedMapHost = (host: string) => ['maps.app.goo.gl', 'goo.gl', 'maps.google.com', 'www.google.com', 'www.google.com.vn', 'maps.google.com.vn', 'google.com', 'google.com.vn'].includes(host);
const wardPattern = /(?:^|[\s,])(?:phường|xã|thị trấn|p\.|x\.)\s+[\p{L}\d]/iu;
const safeAddressInput = (raw: string) => cleanAddressText(raw).replace(/^\s*(?:địa chỉ|điểm lấy|điểm giao|pickup|destination)\s*[:：-]\s*/iu, '').trim();

async function expandMapsUrl(raw: string): Promise<{ url: URL; followed: string[] } | null> {
  const match = raw.match(/https:\/\/[^\s<>()[\]]+/iu);
  if (!match) return null;
  let url: URL;
  try { url = new URL(match[0].replace(/[),.!?]+$/u, '')); } catch { return null; }
  if (url.protocol !== 'https:' || url.username || url.password || url.port || !allowedMapHost(url.hostname) || !(/maps/i.test(url.pathname) || url.hostname.startsWith('maps.'))) return null;
  const followed = [url.href];
  if (parseGoogleMapsLocation(url.href)) return { url, followed };
  if (!['maps.app.goo.gl', 'goo.gl'].includes(url.hostname)) return { url, followed };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 2500);
  try {
    for (let i = 0; i < 3; i++) {
      let response = await fetch(url.href, { method: 'HEAD', redirect: 'manual', signal: controller.signal });
      // Some Google short-link hosts do not implement HEAD; retry with a tiny GET.
      if (!response.headers.get('location') && [405, 501].includes(response.status)) {
        response = await fetch(url.href, { method: 'GET', headers: { range: 'bytes=0-0' }, redirect: 'manual', signal: controller.signal });
      }
      const location = response.headers.get('location');
      try { await response.body?.cancel(); } catch { /* no response body is needed */ }
      if (!location) break;
      const next = new URL(location, url);
      if (next.protocol !== 'https:' || next.username || next.password || next.port || !allowedMapHost(next.hostname)) break;
      url = next;
      followed.push(url.href);
      if (parseGoogleMapsLocation(url.href)) break;
    }
  } catch { /* use the final URL seen so far, or ask the customer to clarify */ }
  finally { clearTimeout(timer); }
  return { url, followed };
}

/** Resolve an address selected by the Gemini tool. Do not require its normalized value to occur verbatim in customer text. */
export async function resolveAgentAddress(rawInput: string, side: AgentAddressSide): Promise<AgentAddressResolution> {
  const rawAddress = safeAddressInput(String(rawInput || '').slice(0, 1200));
  const base = (values: Partial<AgentAddressResolution>): AgentAddressResolution => ({ status: 'PARTIAL', side, rawAddress, address: rawAddress, source: 'unresolved', confidence: 0, apiVerified: false, hasWardCommune: false, addressReady: false, reason: 'ADDRESS_NOT_RESOLVED', ...values, city: values.city || provinceOf(String(values.address || values.candidate || rawAddress)) || undefined });
  if (!rawAddress || !['pickup', 'destination'].includes(side)) return base({ status: 'INVALID', reason: 'INVALID_INPUT' });

  const isUrl = /https?:\/\//iu.test(rawAddress);
  const maps = isUrl ? await expandMapsUrl(rawAddress) : null;
  if (isUrl && !maps) return base({ status: 'INVALID', reason: 'MAPS_URL_NOT_ALLOWLISTED' });
  const mapsResolution = maps ? { lookup: 'DCE local Maps parser and address data', followedUrls: maps.followed, finalUrl: maps.url.href, parserMatched: Boolean(parseGoogleMapsLocation(maps.url.href)) } : undefined;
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
