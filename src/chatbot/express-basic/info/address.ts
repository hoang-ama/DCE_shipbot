import { createHash } from 'node:crypto';
import { ChainError, safeDetail } from '../../chains/trace';
import type { AITraceStep } from '../../../shared/types';
import { expandMapsUrl, isAllowedGoogleMapsUrl } from '../../../shared/data/googleMapsLinks';
import { removeVietnameseDiacritics, VN_PROVINCES } from '../../../shared/data/vnAdministrative';
import {
  extractGoogleMapsMetadata,
  parseGoogleMapsLocation,
  resolveProvinceFromAddress,
} from '../../../shared/data/vnAdministrative';
import type { ModelCall } from '../../services/gemini-client';
import { extractProvinceWithGemini, verifyProvinceName, type ProvinceConversationMessage } from './province-extractor';
import { prepareAddressValidationHistory, validateAddressCombined, validateAddressDetail } from './address-validator';
import { reverseGeocodeWithVietmap, type VietmapResult } from './vietmap';
import { extractGoogleMapsUrl, formatGoogleMapsDisplayAddress } from './address-display';
import type {
  ExpressAddressResolutionState,
  ExpressFormInput,
  FormValidationIssue,
} from '../../../modules/forms/express/types';

export type ExpressAddressField = 'pickup' | 'destination';
export type ExpressAddressSource = 'CHAT' | 'FORM';

export interface ExpressAddressResolution {
  field: ExpressAddressField;
  state: ExpressAddressResolutionState;
  /** Address text to persist, preserving an original Maps link when present. */
  valueToSave: string | null;
  traceSteps: AITraceStep[];
  geminiCalls: number;
  tokenUsage: Record<string, unknown> | null;
}
const isCoordinate = (value: string) => /^(?:loc:)?\s*-?\d{1,2}\.\d{3,8}\s*,\s*-?\d{1,3}\.\d{3,8}\s*$/iu.test(value);
const provinceFromMapText = (text: string): string | null => resolveProvinceFromAddress(text).city;

function issueFor(field: ExpressAddressField, code: string): FormValidationIssue {
  const label = field === 'pickup' ? 'điểm lấy hàng' : 'điểm giao hàng';
  return {
    field,
    code,
    message: code === 'ADDRESS_URL_NOT_ALLOWED'
      ? 'Vui lòng gửi link Google Maps hợp lệ hoặc nhập địa chỉ bằng chữ.'
      : code === 'MAPS_PROVINCE_CONFLICT'
        ? `Thông tin Google Maps và địa chỉ tra cứu chưa thống nhất. Anh/chị vui lòng xác nhận tỉnh/thành phố của ${label} giúp em ạ.`
      : code === 'ADDRESS_DETAIL_REQUIRED'
        ? 'Anh/chị vui lòng bổ sung phường/xã hoặc địa danh cụ thể hơn để xác định địa chỉ ạ.'
      : code === 'ADDRESS_VALIDATION_ERROR'
        ? 'Địa chỉ đang được kiểm tra lại; anh/chị vui lòng thử gửi lại sau ạ.'
      : `Em đã ghi nhận địa chỉ. Anh/chị vui lòng bổ sung tỉnh/thành phố của ${label} để em tính giá ạ.`,
  };
}

function isPlaceCoordinateSource(source: string | null): source is 'PLACE' | 'QUERY' {
  return source === 'PLACE' || source === 'QUERY';
}

function isProvinceOnlyAddress(address: string, city: string | null): boolean {
  if (!city) return false;
  const normalize = (value: string) => removeVietnameseDiacritics(value)
    .replace(/\b(?:viet nam|vietnam|vn)\b/gu, ' ')
    .replace(/\b(?:tinh|thanh pho|tp|city)\b/gu, ' ')
    .replace(/[^a-z0-9]+/gu, ' ')
    .trim()
    .replace(/\s+/gu, ' ');
  const province = VN_PROVINCES.find((item) => normalize(item.standardName) === normalize(city));
  return [city, ...(province?.aliases || [])].some((name) => normalize(address) === normalize(name));
}

function validationContextKey(validator: 'DETAIL' | 'CITY+DETAIL', address: string, history: ProvinceConversationMessage[]): string {
  const relevantHistory = prepareAddressValidationHistory(history).filter(({ content }) => {
    const normalized = removeVietnameseDiacritics(content);
    return Boolean(resolveProvinceFromAddress(content).city)
      || /\b(?:dia chi|diem lay|diem giao|lay hang|giao hang|phuong|xa|thon|ngo|ngach|duong|toa nha|so nha|google maps|maps|chuyen den|doi dia chi)\b/u.test(normalized);
  });
  return createHash('sha256')
    .update(JSON.stringify({ validator, address, history: relevantHistory }))
    .digest('hex');
}

function mapAddressState(
  valueToSave: string,
  originalUrl: string,
  placeName: string | null,
  vietmapAddress: string | null,
  city: string | null,
  source: string,
  reason: string,
  issue?: FormValidationIssue,
  apiVerified = false,
): ExpressAddressResolutionState {
  return {
    rawAddress: valueToSave,
    normalizedAddress: valueToSave,
    city,
    status: city ? 'RESOLVED' : 'UNRESOLVED',
    source,
    reason,
    googleMapsUrl: originalUrl,
    placeName,
    vietmapAddress,
    apiVerified,
    ...(issue ? { issue } : {}),
  };
}

/**
 * Resolve province for Maps and text addresses. The active collection may defer
 * text detail validation to GE2; Maps keeps its existing Vietmap resolution path.
 */
export async function resolveExpressBasicAddress(
  currentDraft: ExpressFormInput,
  field: ExpressAddressField,
  rawAddress: string,
  source: ExpressAddressSource,
  modelCall?: ModelCall,
  shouldContinue?: () => Promise<boolean> | boolean,
  history: ProvinceConversationMessage[] = [],
  options: { deferTextDetailValidation?: boolean } = {},
): Promise<ExpressAddressResolution> {
  const started = Date.now();
  const value = rawAddress.trim();
  let addressToStore = value;
  const originalMapUrl = extractGoogleMapsUrl(value);
  const inputType = originalMapUrl ? 'GOOGLE_MAPS_URL' : isCoordinate(value) ? 'COORDINATES' : 'TEXT';
  const traceSteps: AITraceStep[] = [{
    node: 'address_resolution_start', status: 'info', reason: 'ADDRESS_COLLECTED',
    detail: safeDetail({ source, field, inputType, rawAddress: value }),
  }];

  let city: string | null = null;
  let resolutionSource = 'CUSTOMER_TEXT';
  let issueCode: string | null = null;
  let mapsTrace: Record<string, unknown> | null = null;
  let geminiCalls = 0;
  let tokenUsage: Record<string, unknown> | null = null;
  let state: ExpressAddressResolutionState | null = null;
  let detailValidation: ExpressAddressResolutionState['detailValidation'];

  if (!value) {
    issueCode = 'REQUIRED';
  } else if (value.length > 2_000) {
    issueCode = 'VALUE_TOO_LONG';
  } else if (originalMapUrl) {
    const previousResolution = currentDraft.addressResolution?.[field];
    const sameResolvedMap = previousResolution?.status === 'RESOLVED'
      && previousResolution.googleMapsUrl === originalMapUrl
      && currentDraft[field].trim() === previousResolution.rawAddress.trim();

    if (sameResolvedMap) {
      addressToStore = currentDraft[field].trim();
      city = previousResolution.city || null;
      resolutionSource = previousResolution.source || 'PREVIOUSLY_RESOLVED';
      state = {
        ...structuredClone(previousResolution),
        rawAddress: addressToStore,
        normalizedAddress: previousResolution.normalizedAddress || addressToStore,
      };
      traceSteps.push({
        node: 'google_maps_cache', status: 'skip', reason: 'MAPS_ADDRESS_ALREADY_RESOLVED',
        detail: safeDetail({ field, googleMapsUrl: originalMapUrl, city, apiVerified: previousResolution.apiVerified === true }),
      });
    } else if (!isAllowedGoogleMapsUrl(originalMapUrl)) {
      issueCode = 'ADDRESS_URL_NOT_ALLOWED';
      resolutionSource = 'UNRESOLVED';
      addressToStore = value;
    } else {
      resolutionSource = 'GOOGLE_MAPS_UNRESOLVED';
      let placeName: string | null = null;
      let vietmapAddress: string | null = null;
      let apiVerified = false;
      let vietmapReason: string | null = null;
      let coordinateSource: string | null = null;
      let latitude: number | null = null;
      let longitude: number | null = null;
      let fallbackText: string | null = null;
      let provinceConflict = false;

      try {
        const expanded = await expandMapsUrl(originalMapUrl);
        const finalUrl = expanded?.url.href || originalMapUrl;
        const metadata = extractGoogleMapsMetadata(finalUrl);
        const parsed = parseGoogleMapsLocation(finalUrl);
        placeName = metadata.placeName?.trim() || null;
        coordinateSource = metadata.coordinateSource;
        latitude = metadata.latitude;
        longitude = metadata.longitude;
        // The local parser can provide textual place data when coordinates are
        // absent. Never treat its coarse coordinate-area hint as a place name.
        fallbackText = placeName || (!isPlaceCoordinateSource(coordinateSource) && coordinateSource !== 'VIEWPORT'
          ? parsed?.address?.trim() || null
          : null);
        mapsTrace = {
          finalUrl,
          followedUrls: expanded?.followed || [originalMapUrl],
          parserMatched: Boolean(parsed || placeName),
          parsedPlace: placeName || fallbackText,
          metadata,
        };

        if (isPlaceCoordinateSource(coordinateSource) && latitude !== null && longitude !== null) {
          const vietmapStarted = Date.now();
          const vietmap: VietmapResult = await reverseGeocodeWithVietmap(latitude, longitude);
          const stillCurrent = !shouldContinue || await shouldContinue();
          vietmapReason = stillCurrent ? (vietmap.ok ? null : vietmap.reason) : 'AUTOMATION_PAUSED_ADDRESS_REVIEW';
          if (stillCurrent && vietmap.ok) {
            city = vietmap.city;
            vietmapAddress = vietmap.address;
            apiVerified = true;
            resolutionSource = 'VIETMAP_REVERSE_GEOCODING';
          } else {
            vietmapAddress = vietmap.ok ? vietmap.address : vietmap.address || null;
            resolutionSource = stillCurrent ? 'VIETMAP_UNRESOLVED' : 'AUTOMATION_PAUSED';
          }
          traceSteps.push({
            node: 'vietmap_reverse_geocoding',
            status: apiVerified ? 'ok' : 'info',
            reason: vietmapReason || 'VIETMAP_ADDRESS_RESOLVED',
            elapsedMs: Date.now() - vietmapStarted,
            detail: safeDetail({ field, latitude, longitude, coordinateSource, city, apiVerified, geminiCalls: 0 }),
          });
        } else if (coordinateSource === 'VIEWPORT') {
          vietmapReason = 'MAPS_VIEWPORT_COORDINATES_IGNORED';
        }
      } catch {
        // URL expansion and metadata parsing are best-effort. Keep the original
        // link and use only textual Maps metadata for the existing fallback.
        resolutionSource = 'GOOGLE_MAPS_UNRESOLVED';
      }

      // A clear province explicitly present in the Maps place text can flag a
      // conflict with Vietmap. Do not choose either province or try another
      // model when the two location sources disagree.
      const mapsProvince = fallbackText ? provinceFromMapText(fallbackText) : null;
      if (apiVerified && city && mapsProvince && mapsProvince !== city) {
        provinceConflict = true;
        city = null;
        issueCode = 'MAPS_PROVINCE_CONFLICT';
        resolutionSource = 'MAPS_VIETMAP_CONFLICT';
      }

      if (!city && !provinceConflict && resolutionSource !== 'AUTOMATION_PAUSED') {
        const textCandidate = fallbackText || '';
        if (textCandidate) {
          const direct = provinceFromMapText(textCandidate);
          city = direct;
          resolutionSource = city ? (apiVerified ? 'VIETMAP_REVERSE_GEOCODING' : 'GOOGLE_MAPS_RULE_BASE') : 'GOOGLE_MAPS_UNRESOLVED';
          if (!city && modelCall) {
            geminiCalls = 1;
            const extracted = await extractProvinceWithGemini({ address: textCandidate, history }, modelCall);
            tokenUsage = extracted.tokenUsage;
            const extractedCity = extracted.output?.city ?? null;
            city = verifyProvinceName(extractedCity);
            resolutionSource = city ? 'GEMINI_PROVINCE' : 'GOOGLE_MAPS_UNRESOLVED';
            traceSteps.push({
              node: 'province_extraction',
              status: city ? 'ok' : 'info',
              reason: extracted.errorCode
                ? 'PROVINCE_EXTRACTION_FAILED'
                : city ? 'PROVINCE_EXTRACTED_AND_VERIFIED' : 'PROVINCE_NOT_VERIFIED',
              elapsedMs: extracted.elapsedMs,
              detail: safeDetail({
                field, address: textCandidate, extractedCity, verifiedCity: city,
                status: extracted.errorCode ? 'ERROR' : city ? 'RESOLVED' : 'UNRESOLVED',
                errorCode: extracted.errorCode, rawOutput: extracted.rawOutput,
                requestInput: { address: textCandidate, history: history.slice(-7) }, tokenUsage,
              }),
            });
          }
        }
      }

      if (shouldContinue && !await shouldContinue()) {
        city = null;
        apiVerified = false;
        resolutionSource = 'AUTOMATION_PAUSED';
        issueCode = 'AUTOMATION_PAUSED_ADDRESS_REVIEW';
      } else if (!city && !provinceConflict) {
        issueCode = 'PROVINCE_REQUIRED';
      }

      // Include administrative Vietmap detail only when the reverse-geocoded
      // result was verified and did not conflict with an explicit Maps city.
      // Failed/incomplete lookups retain the existing Maps-text fallback.
      const trustedVietmapAddress = apiVerified && issueCode !== 'MAPS_PROVINCE_CONFLICT'
        ? vietmapAddress
        : null;
      addressToStore = formatGoogleMapsDisplayAddress(originalMapUrl, placeName, trustedVietmapAddress);
      const issue = issueCode ? issueFor(field, issueCode) : undefined;
      state = mapAddressState(
        addressToStore,
        originalMapUrl,
        placeName,
        vietmapAddress,
        city,
        resolutionSource,
        city ? 'PROVINCE_READY' : issueCode || vietmapReason || 'PROVINCE_REQUIRED',
        issue,
        apiVerified,
      );
      traceSteps.push({
        node: 'google_maps_parsing', status: city ? 'ok' : 'info',
        reason: city ? 'PROVINCE_RESOLVED_FROM_VIETMAP_OR_MAP_TEXT' : vietmapReason || 'MAPS_DATA_DOES_NOT_IDENTIFY_PROVINCE',
        detail: safeDetail({ source, field, rawAddress: value, storedAddress: addressToStore, maps: mapsTrace, city, apiVerified, fallbackText }),
      });
    }
  } else {
    const previousResolution = currentDraft.addressResolution?.[field];
    const direct = resolveProvinceFromAddress(value);
    city = direct.city;
    resolutionSource = direct.source;
    if (!city && isCoordinate(value)) {
      const metadata = extractGoogleMapsMetadata(value);
      if (metadata.coordinateSource === 'QUERY') city = provinceFromMapText(metadata.areaHint || '');
      if (city) resolutionSource = 'GOOGLE_MAPS_LOCAL_DATA';
    }

    if (inputType === 'TEXT' && options.deferTextDetailValidation) {
      const unchangedValidAddress = currentDraft[field].trim() === value
        && previousResolution?.rawAddress.trim() === value
        && previousResolution.detailValidation?.status === 'VALID'
        && previousResolution.detailValidation.address === value;
      if (unchangedValidAddress && previousResolution) {
        city = previousResolution.city || city;
        detailValidation = structuredClone(previousResolution.detailValidation);
        resolutionSource = previousResolution.source || resolutionSource;
      } else if (!city && modelCall) {
        geminiCalls = 1;
        const extracted = await extractProvinceWithGemini({ address: value, history }, modelCall);
        tokenUsage = extracted.tokenUsage;
        const extractedCity = extracted.output?.city ?? null;
        city = verifyProvinceName(extractedCity);
        resolutionSource = city ? 'GEMINI_PROVINCE' : 'UNRESOLVED';
        traceSteps.push({
          node: 'province_extraction', status: city ? 'ok' : 'info',
          reason: extracted.errorCode ? 'PROVINCE_EXTRACTION_FAILED' : city ? 'PROVINCE_EXTRACTED_AND_VERIFIED' : 'PROVINCE_NOT_VERIFIED',
          elapsedMs: extracted.elapsedMs,
          detail: safeDetail({ field, address: value, extractedCity, verifiedCity: city, errorCode: extracted.errorCode, rawOutput: extracted.rawOutput, tokenUsage }),
        });
      }
    } else if (inputType === 'TEXT') {
      const existingAddress = currentDraft[field].trim();
      const addsKnownCity = Boolean(city && existingAddress && value.replace(/\s+/gu, ' ').trim().toLocaleLowerCase('vi-VN') === city.replace(/\s+/gu, ' ').trim().toLocaleLowerCase('vi-VN') && !resolveProvinceFromAddress(existingAddress).city);
      const addressForDetail = addsKnownCity ? `${existingAddress}, ${city}` : value;
      const validator = city ? 'DETAIL' : 'CITY+DETAIL';
      const contextKey = validationContextKey(validator, addressForDetail, history);
      const unchangedValidatedText = currentDraft[field].trim() === value
        && previousResolution?.detailValidation?.address === value
        && previousResolution.detailValidation.status !== 'ERROR'
        && previousResolution.detailValidation.contextKey === contextKey;
      if (unchangedValidatedText && previousResolution) {
        city = previousResolution.city || null;
        detailValidation = structuredClone(previousResolution.detailValidation);
        resolutionSource = previousResolution.source || 'PREVIOUSLY_VALIDATED';
      } else {
        geminiCalls = modelCall ? 1 : 0;
        if (!modelCall) {
          detailValidation = { status: 'ERROR', requirement: '', address: value, contextKey };
        } else {
          try {
            if (city) {
              const checked = await validateAddressDetail(addressForDetail, modelCall, history);
              tokenUsage = checked.tokenUsage;
              const cityOnly = isProvinceOnlyAddress(addressForDetail, city);
              const detailSufficient = checked.detailSufficient && !cityOnly;
              detailValidation = {
                status: detailSufficient ? 'VALID' : 'NEEDS_CLARIFICATION',
                requirement: cityOnly ? 'Bổ sung phường/xã hoặc địa danh cụ thể hơn.' : checked.detailRequirement,
                address: addsKnownCity ? existingAddress : value,
                contextKey,
              };
            } else {
              const checked = await validateAddressCombined(value, modelCall, history);
              tokenUsage = checked.tokenUsage;
              city = checked.city;
              const cityOnly = isProvinceOnlyAddress(value, city);
              const detailSufficient = checked.detailSufficient && !cityOnly;
              detailValidation = {
                status: detailSufficient ? 'VALID' : 'NEEDS_CLARIFICATION',
                requirement: cityOnly ? 'Bổ sung phường/xã hoặc địa danh cụ thể hơn.' : checked.detailRequirement,
                address: value,
                contextKey,
              };
              resolutionSource = city ? 'GEMINI_COMBINED_VALIDATOR' : 'UNRESOLVED';
            }
          } catch (error) {
            if (error instanceof Error && error.message === 'EXPRESS_BASIC_SUPERSEDED') throw error;
            detailValidation = { status: 'ERROR', requirement: '', address: value, contextKey };
          }
        }
      }
      traceSteps.push({ node: 'address_gemini_validation', status: detailValidation?.status === 'ERROR' ? 'error' : 'ok', reason: detailValidation?.status === 'ERROR' ? 'ADDRESS_VALIDATION_TECHNICAL_ERROR' : 'ADDRESS_VALIDATION_COMPLETED', detail: safeDetail({ field, validator, city, detailSufficient: detailValidation?.status === 'VALID', tokenUsage }) });
    }
    if (detailValidation?.status === 'ERROR') issueCode = 'ADDRESS_VALIDATION_ERROR';
    else if (!city) issueCode = 'PROVINCE_REQUIRED';
    else if (detailValidation?.status === 'NEEDS_CLARIFICATION') issueCode = 'ADDRESS_DETAIL_REQUIRED';
  }

  // A city-only clarification augments an existing Maps/text address instead
  // of replacing the address or discarding the original Maps metadata.
  if (city && !originalMapUrl && !isCoordinate(value)) {
    const normalizedValue = value.replace(/\s+/gu, ' ').trim().toLocaleLowerCase('vi-VN');
    const normalizedCity = city.replace(/\s+/gu, ' ').trim().toLocaleLowerCase('vi-VN');
    const previousAddress = currentDraft[field].trim();
    const previousResolution = currentDraft.addressResolution?.[field];
    const previousCity = resolveProvinceFromAddress(previousAddress).city;
    if (previousAddress && normalizedValue === normalizedCity && (!previousCity || previousCity === city)) {
      addressToStore = previousAddress;
      resolutionSource = 'CUSTOMER_PROVIDED_CITY_FOR_EXISTING_ADDRESS';
      if (previousResolution?.googleMapsUrl) {
        state = {
          ...structuredClone(previousResolution),
          rawAddress: previousAddress,
          normalizedAddress: previousResolution.normalizedAddress || previousAddress,
          city,
          status: 'RESOLVED',
          source: resolutionSource,
          reason: 'PROVINCE_READY',
          apiVerified: previousResolution.apiVerified === true,
        };
      }
    }
  }

  const issue = issueCode && issueCode !== 'REQUIRED' && issueCode !== 'VALUE_TOO_LONG'
    ? issueCode === 'PROVINCE_REQUIRED' && detailValidation?.status === 'NEEDS_CLARIFICATION'
      ? { field, code: issueCode, message: `Vui lòng bổ sung tỉnh/thành phố; đồng thời ${detailValidation.requirement}` }
      : issueFor(field, issueCode)
    : issueCode
      ? { field, code: issueCode, message: issueCode === 'VALUE_TOO_LONG' ? 'Địa chỉ không được dài quá 2.000 ký tự.' : `Vui lòng nhập ${field === 'pickup' ? 'địa chỉ lấy hàng' : 'địa chỉ giao hàng'}.` }
      : undefined;
  state ||= {
    rawAddress: addressToStore,
    normalizedAddress: addressToStore || null,
    city,
    status: city ? 'RESOLVED' : 'UNRESOLVED',
    source: resolutionSource,
    reason: city ? 'PROVINCE_READY' : issueCode || 'PROVINCE_REQUIRED',
    ...(issue ? { issue } : {}),
    ...(detailValidation ? { detailValidation } : {}),
  };
  if (state.rawAddress !== addressToStore) state.rawAddress = addressToStore;
  if (!state.normalizedAddress) state.normalizedAddress = addressToStore || null;
  if (issue && !state.issue) state.issue = issue;

  if ((inputType === 'GOOGLE_MAPS_URL' || inputType === 'COORDINATES') && !originalMapUrl) {
    traceSteps.push({
      node: 'google_maps_parsing', status: city ? 'ok' : 'info',
      reason: city ? 'PROVINCE_RESOLVED_FROM_MAPS_DATA' : 'MAPS_DATA_DOES_NOT_IDENTIFY_PROVINCE',
      detail: safeDetail({ source, field, rawAddress: value, maps: mapsTrace, city, apiVerified: false }),
    });
  }
  const addressValid = Boolean(city) && (inputType !== 'TEXT' || detailValidation?.status === 'VALID');
  traceSteps.push({
    node: 'address_validation', status: addressValid ? 'ok' : 'info',
    reason: addressValid ? 'ADDRESS_VALIDATION_COMPLETE' : issueCode || 'PROVINCE_REQUIRED',
    detail: safeDetail({ source, field, addressCollected: Boolean(addressToStore), rawAddress: value, storedAddress: addressToStore, city, detailValidation: detailValidation?.status || null, accepted: addressValid, issue: issue || null }),
  });
  traceSteps.push({
    node: 'address_resolution_result', status: city ? 'ok' : 'info',
    reason: city ? 'PROVINCE_READY' : 'ADDRESS_COLLECTED_PROVINCE_REQUIRED',
    elapsedMs: Date.now() - started,
    detail: safeDetail({ source, field, inputType, rawAddress: value, storedAddress: addressToStore, city, status: state.status, geminiCalls, tokenUsage }),
  });

  return {
    field,
    state,
    valueToSave: value && value.length <= 2_000 ? addressToStore : null,
    traceSteps,
    geminiCalls,
    tokenUsage,
  };
}
