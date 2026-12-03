import { GROUP_MENU,GROUP_LABELS,SUBS,SERVICE_LABELS,subMenu,type MainVertical,type SubVertical } from '../../shared/service-menu';
import { SUPPORT_MESSAGE } from '../../shared/support-message';
import { baseInfo } from '../validation/field-check';
import { callGemini,Type,type ModelCall } from './gemini-client';
import { expressStep } from './express';
import { rideSetup,rideStep } from './ride';import { rentSetup,rentStep } from './rent';import { truckSetup,truckStep } from './truck';import { tourSetup,tourStep } from './tour';
import { safeDetail, errorDetail } from '../chains/trace';
import type { AITrace,AITraceStep,AITraceSource } from '../../shared/types';
import { evaluateCompleteness } from '../extraction/express';
import { chatbotAI } from '../../config/chatbot-ai';
import { callPassengerQwen, parsePassengerQwenJson } from '../../../chatbot/passenger-transport/qwen-client';
import { supplierState } from '../../modules/supplier/state';
const groups=Object.keys(GROUP_LABELS) as MainVertical[];
const setups={ride:rideSetup,rent:rentSetup,truck:truckSetup,tour:tourSetup};
const fold=(s:string)=>s.toLocaleLowerCase('vi').normalize('NFD').replace(/[\u0300-\u036f]/gu,'').replace(/đ/gu,'d').replace(/[.!?,;:]+/gu,' ').replace(/\s+/gu,' ').trim();
const norm=(s:string)=>fold(s);
const chooseGroup=(m:string):MainVertical|undefined=>{const t=norm(m);if(/^(?:1|chuyen nguoi|cho nguoi|dat xe|thue xe|di xe)$/u.test(t)||/\b(?:chuyen nguoi|cho nguoi|dat xe theo chuyen|thue xe theo lich trinh)\b/u.test(t))return 'chuyen_nguoi';if(/^(?:2|chuyen hang|gui hang|van chuyen hang|cho hang)$/u.test(t)||/\b(?:chuyen hang|gui hang|van chuyen hang|cho hang)\b/u.test(t))return 'chuyen_hang';if(/^(?:3|du lich|tour|khach san)$/u.test(t)||/\b(?:du lich|tour|khach san)\b/u.test(t))return 'du_lich';return undefined;};
const chooseSub=(m:string,g:MainVertical):SubVertical|undefined=>{const t=norm(m);const n=Number(t);if(Number.isInteger(n)&&n>=1&&n<=SUBS[g].length)return SUBS[g][n-1];if(g==='chuyen_nguoi'){if(/\b(?:ride|dat xe theo chuyen|xe theo chuyen|theo chuyen|mot chuyen|1 chuyen)\b/u.test(t))return 'ride';if(/\b(?:rental|thue xe|thue theo lich trinh|lich trinh|thue xe theo ngay)\b/u.test(t))return 'rent';}if(g==='chuyen_hang'){if(/\b(?:express|chuyen phat nhanh|gui hang nhanh|giao hang nhanh)\b/u.test(t))return 'express';if(/\b(?:truck|thue xe tai|xe tai|chuyen do|chuyen nha)\b/u.test(t))return 'truck';}if(g==='du_lich'&&/\b(?:tour|khach san|dat tour|dat khach san)\b/u.test(t))return 'tour';};
async function classifySelectionWithQwen(message:string,group?:MainVertical,history:any[]=[],timeoutMs=60_000):Promise<{group?:MainVertical;service?:SubVertical;model?:string;elapsedMs?:number}> {
 const system='Phân loại một câu trả lời cho menu dịch vụ Đi Chung. Nếu đang hỏi nhóm: mainVertical là chuyen_nguoi, chuyen_hang, du_lich. Nếu đã có nhóm, chỉ chọn subVertical thuộc nhóm: chuyen_nguoi => ride/rent; chuyen_hang => express/truck; du_lich => tour. Nếu câu không chọn rõ, trả unknown. Chỉ trả JSON {"mainVertical":"...","subVertical":"..."}; không trả lời người dùng.';
 const result=await callPassengerQwen(system,{message,selectedGroup:group||'unknown',recentHistory:history.slice(-2).map(x=>({role:x.role||x.sender,content:x.content||x.text||''}))},100,timeoutMs);
 const value=parsePassengerQwenJson(result.text);
 const validGroups:MainVertical[]=['chuyen_nguoi','chuyen_hang','du_lich'];
 const validServices:SubVertical[]=['ride','rent','express','truck','tour'];
 const foundGroup=validGroups.includes(value?.mainVertical)?value.mainVertical as MainVertical:undefined;
 const foundService=validServices.includes(value?.subVertical)?value.subVertical as SubVertical:undefined;
 if(group&&foundService&&!SUBS[group].includes(foundService))return {};
 return {group:group||foundGroup,service:foundService,model:result.model,elapsedMs:result.elapsedMs};
}
async function classifySelectionWithGemini(message:string,group:MainVertical|undefined,history:any[],call:ModelCall){
 const schema={type:Type.OBJECT,required:['mainVertical','subVertical'],properties:{mainVertical:{type:Type.STRING,enum:['chuyen_nguoi','chuyen_hang','du_lich','unknown']},subVertical:{type:Type.STRING,enum:['ride','rent','express','truck','tour','unknown']}}};
 const system='Phân loại lựa chọn dịch vụ của khách. Nhóm hợp lệ: chuyen_nguoi, chuyen_hang, du_lich. Dịch vụ con: chuyen_nguoi gồm ride/rent; chuyen_hang gồm express/truck; du_lich gồm tour. Nếu đang có nhóm đã chọn thì chỉ phân loại dịch vụ con trong nhóm đó. Nếu khách chỉ chào hỏi, hỏi thông tin, hoặc không chọn rõ thì trả unknown. Không tự chọn thay khách. Chỉ trả JSON.';
 const result=await call(system,{latestMessage:message,selectedGroup:group||'unknown',recentHistory:history.slice(-4).map(x=>({role:x.role||x.sender,content:x.content||x.text||''}))},schema);
 const main=result.value?.mainVertical,sub=result.value?.subVertical;
 const foundGroup:MainVertical|undefined=groups.includes(main)?main:undefined;
 const foundService:SubVertical|undefined=['ride','rent','express','truck','tour'].includes(sub)?sub:undefined;
 if(group&&foundService&&!SUBS[group].includes(foundService))return {detail:result.detail};
 return {group:group||foundGroup,service:foundService,detail:result.detail};
}
const initialQuestion:Record<SubVertical,string>={ride:'Anh/chị muốn đón xe ở đâu ạ?',rent:'Anh/chị muốn đón xe tại đâu ạ?',express:'Anh/chị cho em xin địa chỉ hoặc điểm lấy hàng cụ thể nhé.',truck:'Anh/chị muốn lấy hàng tại địa chỉ nào ạ?',tour:'Anh/chị đang quan tâm tour hoặc khách sạn ở đâu ạ?'};
const legacyShipment=(i:any)=>Boolean(i.sender?.address||i.receiver?.address||i.cargo?.name||i.deliveryTime||i.isConfirmed||i.trackingCode);
type RouteOptions={debug?:boolean;call?:ModelCall;channel?:'web'|'zalo';qwenDeadlineAt?:number;consecutiveSpamCount?:number};
const vietnameseWords=new Set('anh chi em toi minh ban muon gui hang lay giao don dia chi diem o dau nao gi giay ho so thu phuong quan duong tinh thanh pho hn hcm ha noi ngay mai hom nay luc bao nhieu so dien thoai xin cho giup voi duoc khong ko co la cua tu den tai ve nhe nha da'.split(' '));
const needsZaloLanguageNormalization=(message:string,history:any[])=>{
 const input=/\p{L}/u.test(message)?message:[...history].reverse().find((item:any)=>['user','customer'].includes(String(item?.role||item?.sender||'').toLowerCase())&&/\p{L}/u.test(String(item?.content||item?.text||'')))?.content||message;
 const clean=String(input).toLocaleLowerCase('vi').normalize('NFD').replace(/[\u0300-\u036f]/gu,'').replace(/đ/gu,'d');
 const tokens=clean.match(/[\p{L}]+/gu)||[];
 if(!tokens.length)return false;
 const vietnameseScore=tokens.filter((token)=>vietnameseWords.has(token)).length;
 const hasDistinctVietnameseLetters=/[ăâđêôơưĂÂĐÊÔƠƯ]/u.test(String(input));
 const hasVietnameseToneMarks=/[áàảãạắằẳẵặấầẩẫậéèẻẽẹếềểễệíìỉĩịóòỏõọốồổỗộớờởỡợúùủũụứừửữựýỳỷỹỵÁÀẢÃẠẮẰẲẴẶẤẦẨẪẬÉÈẺẼẸẾỀỂỄỆÍÌỈĨỊÓÒỎÕỌỐỒỔỖỘỚỜỞỠỢÚÙỦŨỤỨỪỬỮỰÝỲỶỸỴ]/u.test(String(input));
 const isVietnamese=hasDistinctVietnameseLetters||vietnameseScore>=2;
 return !isVietnamese||!hasVietnameseToneMarks;
};
const zaloLocaleSchema={type:Type.OBJECT,required:['reply','fields'],properties:{reply:{type:Type.STRING},fields:{type:Type.OBJECT,properties:{pickup:{type:Type.STRING},destination:{type:Type.STRING},cargoName:{type:Type.STRING},cargoItemNames:{type:Type.ARRAY,items:{type:Type.STRING}},deliveryTime:{type:Type.STRING},notes:{type:Type.STRING}}}}};
async function normalizeZaloExpressLanguage(message:string,history:any[],result:any,call:ModelCall){
 const reply=String(result?.reply||'');
 if(!reply.trim()||result?.suppressed||!needsZaloLanguageNormalization(message,history))return result;
 const info=result.shippingInfo||{};const cargo=info.cargo||{};const items=Array.isArray(cargo.items)?cargo.items:[];
 const started=Date.now();
 try{
  const localized=await call(`Bạn là lớp bản địa hóa cuối cho hội thoại Zalo. Xác định ngôn ngữ khách từ tin nhắn mới nhất; nếu tin mới chỉ có số/emoji thì dùng tin khách gần nhất có chữ. Viết reply bằng đúng ngôn ngữ đó; nếu là tiếng Việt không dấu, khôi phục dấu tiếng Việt tự nhiên. Không thêm thông tin, lời hứa, chính sách, câu hỏi hoặc dữ kiện mới. Giữ nguyên chính xác số điện thoại, số tiền, số đo, ngày giờ, mã đơn, URL và nội dung link.\n\nChuẩn hóa các trường đã có sang tiếng Việt: dịch mô tả hàng hóa, ghi chú và thời gian sang tiếng Việt; khôi phục dấu tiếng Việt không dấu khi rõ nghĩa. Giữ nguyên tên người, tên riêng và địa chỉ/địa danh chính thức; chỉ thêm dấu cho địa danh Việt Nam khi chắc chắn, tuyệt đối không dịch hoặc tự sửa địa chỉ nước ngoài. Không tạo giá trị cho trường đang trống.\n\nChỉ trả JSON theo schema.`,{
   latestCustomerMessage:message,
   recentCustomerMessages:history.filter((item:any)=>['user','customer'].includes(String(item?.role||item?.sender||'').toLowerCase())).slice(-4).map((item:any)=>String(item?.content||item?.text||'')),
   reply,
   fields:{pickup:String(info.sender?.address||''),destination:String(info.receiver?.address||''),cargoName:String(cargo.name||''),cargoItemNames:items.map((item:any)=>String(item?.name||'')),deliveryTime:String(info.deliveryTime||''),notes:String(cargo.specialNotes||'')},
  },zaloLocaleSchema);
  const text=typeof localized.value?.reply==='string'?localized.value.reply.trim():'';
  if(!text)throw new Error('ZALO_LANGUAGE_REPLY_EMPTY');
  const f=localized.value?.fields||{};const nextInfo={...info};
  const nonempty=(value:unknown)=>typeof value==='string'&&value.trim().length>0;
  const nextCargo={...cargo};
  if(nonempty(f.cargoName)&&cargo.name)nextCargo.name=f.cargoName.trim();
  if(nonempty(f.notes)&&cargo.specialNotes)nextCargo.specialNotes=f.notes.trim();
  if(Array.isArray(f.cargoItemNames)&&f.cargoItemNames.length===items.length){nextCargo.items=items.map((item:any,index:number)=>({...item,name:nonempty(f.cargoItemNames[index])?f.cargoItemNames[index].trim():item.name}));if(!nonempty(f.cargoName)&&cargo.name)nextCargo.name=nextCargo.items.map((item:any)=>item.name).join(' và ');}
  if(cargo.name||items.length||cargo.specialNotes)nextInfo.cargo=nextCargo;
  if(nonempty(f.deliveryTime)&&info.deliveryTime)nextInfo.deliveryTime=f.deliveryTime.trim();
  if(nonempty(f.pickup)&&info.sender?.address)nextInfo.sender={...info.sender,address:f.pickup.trim()};
  if(nonempty(f.destination)&&info.receiver?.address)nextInfo.receiver={...info.receiver,address:f.destination.trim()};
  nextInfo.nextQuestion=text;
  const aiTrace=result.aiTrace||{};const traceSteps=Array.isArray(aiTrace.steps)?aiTrace.steps:[];
  traceSteps.push({node:'zalo_language_normalization',status:'ok',reason:'REPLY_MATCHED_CUSTOMER_LANGUAGE_FIELDS_NORMALIZED_VI',elapsedMs:Date.now()-started,detail:{model:localized.detail?.model,languageChosenBy:'latest_customer_message'}});
  const finalStep=[...traceSteps].reverse().find((step:any)=>step.node==='final');
  if(finalStep?.detail){finalStep.detail={...finalStep.detail,reply:text,shippingInfo:nextInfo};}
  return {...result,reply:text,shippingInfo:nextInfo,aiTrace:{...aiTrace,source:'gemini',elapsedMs:(Number(aiTrace.elapsedMs)||0)+Date.now()-started,steps:traceSteps}};
 }catch(error){
  const aiTrace=result.aiTrace||{};const traceSteps=Array.isArray(aiTrace.steps)?aiTrace.steps:[];
  traceSteps.push({node:'zalo_language_normalization',status:'error',reason:'LANGUAGE_NORMALIZATION_FAILED',elapsedMs:Date.now()-started,detail:errorDetail(error)});
  return {...result,aiTrace:{...aiTrace,elapsedMs:(Number(aiTrace.elapsedMs)||0)+Date.now()-started,steps:traceSteps}};
 }
}
async function routeConversationCore(message:string,history:any[]=[],current:any={},options:RouteOptions={}): Promise<any> {
 const start=Date.now(),steps:AITraceStep[]=[];const call=options.call||callGemini;history=Array.isArray(history)?history:[];let resetIndex=-1;for(let i=history.length-1;i>=0;i--){const h=history[i];if(h&&(h.role||h.sender)==='user'&&/^(?:đổi dịch vụ|chọn lại dịch vụ|menu|tạo đơn mới|đơn mới|reset)$/iu.test(String(h.content||h.text||'').trim())){resetIndex=i;break;}}if(resetIndex>=0)history=history.slice(resetIndex+1);current=baseInfo(current);message=String(message||'').trim();
 // Trace payloads are sanitized before they can be returned or persisted. Keep them
 // available in production too, so the CRM AI trace has the same diagnostics as local.
 const trace=(s:AITraceStep)=>steps.push({...s,detail:s.detail?safeDetail(s.detail):undefined});
 function done(reply:string,shippingInfo:any,quickReplies:string[]=[],source:AITraceSource='rule',reason='SERVICE_ROUTER'){
  // The model used for extraction is not necessarily the author of the customer-facing reply.
  // Prefer the explicit output node so Qwen extraction does not mislabel a rule-generated question.
  const answerSource: AITraceSource = steps.some((step) => step.node === 'rule_reply') ? 'rule' : source;
  trace({node:'final',status:'ok',reason:'FINAL_RESPONSE',detail:{reply,shippingInfo}});const aiTrace:AITrace={source:answerSource,reason,elapsedMs:Date.now()-start,steps};if(chatbotAI.logRoutes)console.info(`[AI ROUTE] service=${shippingInfo.subVertical||'selection'} source=${answerSource} reason=${reason} elapsed_ms=${aiTrace.elapsedMs}`);return {reply,shippingInfo,quickReplies,aiTrace};}
 const cleanMenu=(g?:MainVertical)=>({...baseInfo({}),mainVertical:g,subVertical:undefined,completionRate:0,isComplete:false,isConfirmed:false,missingFields:[],missingKeys:[],nextAction:g?'SELECT_SERVICE':'SELECT_GROUP',nextQuestion:g?subMenu(g):GROUP_MENU});
 const supportMenu=()=>({...cleanMenu(),needsStaff:true,nextAction:'NEEDS_STAFF'});
 const selectMenu=(g?:MainVertical)=>done(g?subMenu(g):GROUP_MENU,cleanMenu(g),[]);
 const isResetCommand=/^(?:đổi dịch vụ|chọn lại dịch vụ|menu|tạo đơn mới|đơn mới|reset)$/iu.test(message);
 const isMenuGreeting=/^(?:chao(?: ban| em| anh| chi)?|xin chao|hi|hello|alo)$/u.test(norm(message));
 const zaloExpressOnly=options.channel==='zalo';
 if(isResetCommand&&!zaloExpressOnly){
   return selectMenu();
 }
 let group=groups.includes(current.mainVertical)?current.mainVertical as MainVertical:undefined;
 let service=group&&SUBS[group].includes(current.subVertical)?current.subVertical as SubVertical:undefined;
 if(zaloExpressOnly){
  // Live Zalo is intentionally Express-only; never reinterpret another service draft as a shipment.
  const isExistingExpress=service==='express'||(!group&&!service&&legacyShipment(current));
  if(isResetCommand||!isExistingExpress){
   current={...baseInfo({}),mainVertical:'chuyen_hang',subVertical:'express'};
   group='chuyen_hang';service='express';
   Object.assign(current,evaluateCompleteness(current,true),{mainVertical:'chuyen_hang',subVertical:'express',nextQuestion:initialQuestion.express});
   if(isResetCommand||isMenuGreeting){
    const reply='Dạ, em hỗ trợ chuyển phát nhanh ạ. Anh/chị cho em xin địa chỉ hoặc điểm lấy hàng cụ thể nhé.';
    trace({node:'service_router',status:'ok',reason:isResetCommand?'ZALO_EXPRESS_RESET':'ZALO_EXPRESS_DEFAULT',detail:{group,service}});
    return done(reply,{...current,nextQuestion:reply},[],'rule',isResetCommand?'ZALO_EXPRESS_RESET':'ZALO_EXPRESS_DEFAULT');
   }
  }else{
   group='chuyen_hang';service='express';
   current={...current,mainVertical:group,subVertical:service};
  }
 }
 const isExplicitMenuChoice=Boolean(chooseGroup(message)||groups.some((candidate)=>chooseSub(message,candidate)));
 const hasPreviousBotReply=history.some((item)=>['model','assistant','bot'].includes(item?.role||item?.sender));
 // Resume a legacy Express draft only when the conversation already contains a bot turn.
 // A greeting, a menu answer, or a saved legacy payload by itself must not select Express.
 if(!group&&!service&&legacyShipment(current)&&hasPreviousBotReply&&!isMenuGreeting&&!isExplicitMenuChoice){group='chuyen_hang';service='express';}
 if(!service&&!zaloExpressOnly){
  let selectedGroup: MainVertical | undefined = group ? undefined : chooseGroup(message);
  let selectedSub=group?chooseSub(message,group):undefined;
  let source:AITraceSource='rule';
  if ((!group && !selectedGroup) || (group && !selectedSub)) {
    if (message.trim().length >= 4 && !isMenuGreeting) {
      try {
        const classified=await classifySelectionWithQwen(message,group,history,Math.max(1,Math.min(chatbotAI.qwen.timeoutMs,(options.qwenDeadlineAt||Date.now()+chatbotAI.qwen.timeoutMs)-Date.now())));
        if(!group&&classified.group)selectedGroup=classified.group;
        if(group&&classified.service)selectedSub=classified.service;
        else if(!group&&classified.service){selectedSub=classified.service;selectedGroup=classified.group||(['ride','rent'].includes(classified.service)?'chuyen_nguoi':['express','truck'].includes(classified.service)?'chuyen_hang':'du_lich');}
        if(selectedGroup||selectedSub){source='qwen';trace({node:'service_router_qwen',status:'ok',reason:'QWEN_MENU_CLASSIFIED',elapsedMs:classified.elapsedMs,detail:{input:message,selectedGroup,selectedSub,model:classified.model}});}
        else {
          trace({node:'service_router_qwen',status:'skip',reason:'NO_MENU_CHOICE',detail:{input:message}});
          const geminiStarted=Date.now();
          try{
            const fallback=await classifySelectionWithGemini(message,group,history,call);
            if(!group&&fallback.group)selectedGroup=fallback.group;
            if(group&&fallback.service)selectedSub=fallback.service;
            if(!group&&fallback.service){selectedSub=fallback.service;selectedGroup=fallback.group||(['ride','rent'].includes(fallback.service)?'chuyen_nguoi':['express','truck'].includes(fallback.service)?'chuyen_hang':'du_lich');}
            trace({node:'service_router_gemini',status:'ok',reason:selectedGroup||selectedSub?'GEMINI_MENU_CLASSIFIED':'NO_MENU_CHOICE',elapsedMs:Date.now()-geminiStarted,detail:{input:message,selectedGroup,selectedSub,...fallback.detail}});
            if(selectedGroup||selectedSub)source='gemini';
          }catch(error){trace({node:'service_router_gemini',status:'error',reason:'GEMINI_MENU_CLASSIFICATION_FAILED',detail:errorDetail(error)});return done(SUPPORT_MESSAGE,supportMenu(),[],'rule_fallback','AI_FALLBACK_FAILED');}
        }
      } catch(error) {
        trace({node:'service_router_qwen',status:'error',reason:'QWEN_MENU_CLASSIFICATION_FAILED',detail:errorDetail(error)});
        const geminiStarted=Date.now();
        try{
          const fallback=await classifySelectionWithGemini(message,group,history,call);
          if(!group&&fallback.group)selectedGroup=fallback.group;
          if(group&&fallback.service)selectedSub=fallback.service;
          if(!group&&fallback.service){selectedSub=fallback.service;selectedGroup=fallback.group||(['ride','rent'].includes(fallback.service)?'chuyen_nguoi':['express','truck'].includes(fallback.service)?'chuyen_hang':'du_lich');}
          trace({node:'service_router_gemini',status:'ok',reason:selectedGroup||selectedSub?'GEMINI_MENU_CLASSIFIED':'NO_MENU_CHOICE',elapsedMs:Date.now()-geminiStarted,detail:{input:message,selectedGroup,selectedSub,...fallback.detail}});
          if(selectedGroup||selectedSub)source='gemini';
        }catch(geminiError){trace({node:'service_router_gemini',status:'error',reason:'GEMINI_MENU_CLASSIFICATION_FAILED',detail:errorDetail(geminiError)});return done(SUPPORT_MESSAGE,supportMenu(),[],'rule_fallback','AI_FALLBACK_FAILED');}
      }
    }
  }
  if(!group&&!selectedGroup){trace({node:'service_router',status:'ok',reason:'SELECT_GROUP',detail:{selectedGroup}});return done(GROUP_MENU,cleanMenu(),[],source,'SELECT_GROUP');}
  if(!group&&selectedGroup&&!selectedSub){trace({node:'service_router',status:'ok',reason:'GROUP_SELECTED',detail:{selectedGroup}});return done(subMenu(selectedGroup),cleanMenu(selectedGroup),[],source,'GROUP_SELECTED');}
  if(group&&!selectedSub)return selectMenu(group);
  if(!group&&selectedGroup)group=selectedGroup;
  service=selectedSub as SubVertical;const info={...baseInfo({}),mainVertical:group,subVertical:service,completionRate:0,isComplete:false,isConfirmed:false,missingFields:[],missingKeys:[],nextAction:'ASK_FIELD',nextQuestion:initialQuestion[service]};
  if(service==='express')Object.assign(info,evaluateCompleteness(info,true),{nextQuestion:initialQuestion[service]});
  else {const required=setups[service].fields.filter(f=>!f.optional&&!f.afterQuote);Object.assign(info,{serviceDraft:{fields:{},ready:false,missing:required.map(f=>f.label)},missingFields:required.map(f=>f.label),missingKeys:required.map(f=>f.key),nextMissingKey:({ride:'pickupAddress',rent:'pickupAddress',truck:'pickupAddress',tour:'destination'} as Record<string,string>)[service]||required[0]?.key});}
  trace({node:'service_router',status:'ok',reason:'SERVICE_SELECTED',detail:{group,service}});return done(`Dạ, anh/chị đã chọn ${SERVICE_LABELS[service]}. ${initialQuestion[service]}`,info,[],source,'SERVICE_SELECTED');
 }
 current={...current,mainVertical:group,subVertical:service};trace({node:'service_router',status:'ok',reason:'ACTIVE_SERVICE',detail:{group,service}});
 if(current.serviceDraft?.confirmationStatus==='quote_pending'&&current.serviceDraft?.quoteStatus!=='quoted'){
  trace({node:'quote_pending_guard',status:'ok',reason:'NO_QUOTE_API_AUTO_REPLY_SUPPRESSED'});
  const paused=done('',current,[],'rule','QUOTE_PENDING_MANUAL');
  return {...paused,suppressed:true};
 }
 if(current.serviceDraft?.confirmationStatus==='customer_confirmed'){
  trace({node:'customer_confirmed_guard',status:'ok',reason:'MANUAL_FOLLOWUP_AFTER_CUSTOMER_CONFIRMATION'});
  const paused=done('',current,[],'rule','CUSTOMER_CONFIRMED_MANUAL');
  return {...paused,suppressed:true};
 }
 let result:any;
 const qwenTimeoutMs=Math.max(1,Math.min(chatbotAI.qwen.timeoutMs,(options.qwenDeadlineAt||Date.now()+chatbotAI.qwen.timeoutMs)-Date.now()));
 if(service==='express')result=await expressStep(message,history,current,call,trace,qwenTimeoutMs,!zaloExpressOnly,options.consecutiveSpamCount||0);
 else if(service==='ride')result=await rideStep(message,history,current,call,trace,qwenTimeoutMs);
 else if(service==='rent')result=await rentStep(message,history,current,call,trace,qwenTimeoutMs);
 else if(service==='truck')result=await truckStep(message,history,current,call,trace,qwenTimeoutMs);
 else result=await tourStep(message,history,current,call,trace,qwenTimeoutMs);
 const source=steps.some(t=>t.node==='address_enrichment'&&t.reason==='DCE_GEMINI_INFERRED')?'gemini':result.source;
 let reply=String(result.reply||'');
 // Keep unsupported Express replies actionable in both the real Zalo route and
 // the web simulators, even when the response came from a generic/model fallback.
 const opsPhone=supplierState.dceOpsPhone||'0934691766';
 const isExpressSupportFallback=service==='express'&&/(?:chưa thể cập nhật chính xác|chưa thể hỗ trợ chính xác|liên hệ (?:nhân viên|bộ phận) hỗ trợ|vui lòng liên hệ nhân viên hỗ trợ)/iu.test(reply);
 if(isExpressSupportFallback&&!reply.includes(opsPhone)){
  if(/nhân viên hỗ trợ Đi Chung/iu.test(reply))reply=reply.replace(/nhân viên hỗ trợ Đi Chung/iu,`nhân viên hỗ trợ Đi Chung qua số ${opsPhone}`);
  else reply=`${reply.trim()} Anh/chị có thể gọi nhân viên hỗ trợ Đi Chung qua số ${opsPhone} ạ.`;
 }
 const response=done(reply,{...result.shippingInfo,mainVertical:group,subVertical:service},result.quickReplies,source,'SERVICE_RESPONSE');
 return {...response,...(result.handoverToOps?{handoverToOps:true}:{}),...(result.suppressed?{suppressed:true}:{}),...(result.spamDetection?{spamDetection:result.spamDetection}:{}),...(result.pauseChat?{pauseChat:true}:{})};
}
export async function routeConversation(message:string,history:any[]=[],current:any={},options:RouteOptions={}):Promise<any>{
 const call=options.call||callGemini;
 const result=await routeConversationCore(message,history,current,options);
 if(options.channel==='zalo'&&(result?.shippingInfo?.subVertical==='express'||result?.shippingInfo?.mainVertical==='chuyen_hang'))return normalizeZaloExpressLanguage(message,history,result,call);
 return result;
}
