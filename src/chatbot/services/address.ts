import { cleanAddressText, reverseGeocodeAddress } from '../extraction/express';
import { provinceOf, norm, addressRefines, resolveAddressForDraft } from '../validation/field-check';
import { DCE_ADDRESS_PROMPT } from './dce-address-prompt';
import { Type,type ModelCall } from './gemini-client';
import type { AITraceStep } from '../../shared/types';
import { ChainError,errorDetail } from '../chains/trace';
import type { GoogleMapsMetadata } from '../../shared/data/vnAdministrative';
export interface AddressNormalizationOptions { forceGemini?: boolean; mapsContext?: GoogleMapsMetadata; }
const ward=(s:string)=>/(?:^|[\s,])(?:phường|xã|thị trấn|p\.|x\.)\s+[\p{L}\d]/iu.test(s);
// The original DCE lookup/prompt is reused. Keep the original input and avoid losing a specific house/gate.
export async function normalizeAddress(raw:string,call:ModelCall,trace:(step:AITraceStep)=>void,side:string,options?:AddressNormalizationOptions){
 const clean=cleanAddressText(raw);const fallback=resolveAddressForDraft(clean);const lookup=reverseGeocodeAddress(clean);
 // Legacy lookup data still needs to preserve the customer's place and province.
 const usableLookup=(v:string)=>{const city=provinceOf(clean),next=provinceOf(v);return !!v&&ward(v)&&(!city||city===next)&&addressRefines(clean,v);};
 // Gemini may expand a short address with administrative levels that were not
 // present in the customer's wording. Its structured result is trusted by design.
 const usableGemini=(v:string)=>!!v&&v.length<=400&&ward(v);
 const finish=(v:string,source:'explicit'|'legacy_lookup'|'gemini_inferred')=>({...fallback,address:v,rawAddress:clean,resolvedAddress:v,hasWardCommune:true,addressReady:true,city:provinceOf(v)||fallback.city,addressResolution:source});
 if(!options?.forceGemini&&ward(clean)){trace({node:'address_enrichment',status:'ok',reason:'DCE_EXPLICIT',detail:{input:clean,output:clean,side}});return finish(clean,'explicit');}
 if(!options?.forceGemini&&lookup.hasWardCommune&&usableLookup(lookup.address)&&!/^khu vực/i.test(lookup.address)){trace({node:'address_enrichment',status:'ok',reason:'DCE_LOOKUP',detail:{input:clean,output:lookup.address,side}});return finish(lookup.address,'legacy_lookup');}
 const start=Date.now();
 try{
  const mapsInstructions=options?.mapsContext?`\nNgữ cảnh Google Maps đã được phân tích cục bộ (không phải API xác minh):\n- placeName là tên địa điểm lấy từ URL.\n- areaHint là tham khảo từ dữ liệu địa phương, chưa được API bản đồ xác minh.\n- Tọa độ không tự cung cấp số nhà, tên đường hoặc phường/xã.\n- Giữ nguyên tên địa điểm gốc và không đổi sang địa danh khác. Chỉ bổ sung hành chính khi đủ căn cứ; không tạo số nhà hoặc tên đường.\n- Nếu thiếu căn cứ, trả lại tên địa điểm/thông tin đã biết để backend yêu cầu khách làm rõ. Không tuyên bố đã xác minh bằng Google Maps API.`:'';
  const lookupHint=options?.forceGemini?(options.mapsContext?.areaHint||''):lookup.address;
  const r=await call(DCE_ADDRESS_PROMPT+mapsInstructions+'\nChỉ chuẩn hóa địa chỉ đầu vào. Trả JSON {address}. Giữ số nhà, tên đường, tên cổng/thôn và tỉnh thành. Không đổi địa giới đã được khách ghi rõ. Nếu không biết, trả nguyên văn. Không có dữ liệu bản đồ thực tế, đây chỉ là suy luận để khách xác nhận.',{address:clean,lookupHint,role:side,...(options?.mapsContext?{mapsContext:options.mapsContext}:{})},{type:Type.OBJECT,required:['address'],properties:{address:{type:Type.STRING}}});
  const candidate=typeof r.value?.address==='string'?r.value.address.trim():'';
  const ok=usableGemini(candidate);
  trace({node:'address_enrichment',status:ok?'ok':'skip',reason:ok?(options?.forceGemini?'DCE_GEMINI_FORCED_MAPS_ENRICHMENT':'DCE_GEMINI_INFERRED'):'DCE_KEEP_RAW',elapsedMs:Date.now()-start,detail:{...r.detail,side,forceGemini:Boolean(options?.forceGemini),mapsContext:options?.mapsContext||null,accepted:ok?candidate:clean}});
  if(ok)return finish(candidate,'gemini_inferred');
 }catch(e){
  // A Human Pause generation guard is cancellation, not an address/model
  // failure. Propagate it so the caller can discard this in-flight result.
  if(e instanceof Error&&e.message==='EXPRESS_BASIC_SUPERSEDED')throw e;
  trace({node:'address_enrichment',status:'error',reason:e instanceof ChainError?e.code:'ADDRESS_ERROR',elapsedMs:Date.now()-start,detail:e instanceof ChainError?e.detail:errorDetail(e)});
 }
 return {...fallback,address:clean,rawAddress:clean,hasWardCommune:false,resolvedAddress:undefined,addressResolution:fallback.addressReady?'specific':'incomplete'};
}
