import { resolve } from 'node:path';
import type { Page } from '@playwright/test';

const sharedModuleUrl = (file: string) =>
  `/@fs${resolve(import.meta.dirname, '../packages/shared/src', file).replace(/\\/g, '/')}`;

/** Browser-UI fixture only: replace the SDK adapter module with a controlled
 * DWN transport. Production has no injection hook or alternate data endpoint. */
export async function mockBrowserData(
  page: Page,
  options: { connected?: boolean; did?: string; grant?: string; bitemporal?: boolean; profile?: boolean } = {},
) {
  if (options.profile) {
    await page.route('**/src/profile-service.ts*', route =>
      route.fulfill({
        contentType: 'application/javascript',
        body: `
import {browserData} from '/src/enbox-client.ts';
export const PROFILE_PROTOCOL_URI='https://identity.foundation/modules/profile';
export const ALLOWED_PROFILE_IMAGE_TYPES=['image/png','image/jpeg','image/gif','image/webp'];
export const MAX_AVATAR_BYTES=12*1024*1024;
export const MAX_HERO_BYTES=24*1024*1024;
export const REAL_NAME_SLOT_KEY='profile:real_name';
const PLACEHOLDER_RE=/^(Keen Lynx|Mystic Ember|Curious Panda|Default|Anonymous|)$/i;
export const isPlaceholderDisplayName=n=>PLACEHOLDER_RE.test((n||'').trim());
export const isNewlyCreatedProfile=p=>!p.exists||(!p.data?.tagline&&!p.data?.bio&&!p.data?.location&&!p.data?.website&&!p.data?.pronouns&&!p.linkCount&&!p.realName&&isPlaceholderDisplayName(p.data?.displayName));
const normUrl=(raw,label)=>{const t=(raw||'').trim();if(!t)return'';const c=/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(t)?t:'https://'+t;const u=new URL(c);if(u.protocol!=='http:'&&u.protocol!=='https:')throw new Error(label+' must start with https:// or http://.');if(!u.hostname)throw new Error(label+' must include a valid host.');return c;};
export const validateProfileInput=input=>{try{const displayName=(input.displayName||'').trim();if(!displayName)return{valid:false,error:'Enter a display name.'};const realName=(input.realName||'').trim();const website=input.website?normUrl(input.website,'Website'):'';const profileData={displayName,...(input.bio?.trim()?{bio:input.bio.trim()}:{}),...(input.tagline?.trim()?{tagline:input.tagline.trim()}:{}),...(input.location?.trim()?{location:input.location.trim()}:{}),...(website?{website}:{}),...(input.pronouns?.trim()?{pronouns:input.pronouns.trim()}:{})};const links=[];for(let i=0;i<(input.links||[]).length;i++){const row=input.links[i],title=(row.title||'').trim(),urlRaw=(row.url||'').trim();if(!title&&!urlRaw)continue;if(!title)return{valid:false,error:'Link #'+(i+1)+' needs a title.'};if(!urlRaw)return{valid:false,error:'Link "'+title+'" needs a URL.'};links.push({...(row.recordId?{recordId:row.recordId}:{}),title,url:normUrl(urlRaw,'Link "'+title+'"'),sortOrder:links.length});}return{valid:true,profileData,links,realName};}catch(e){return{valid:false,error:e instanceof Error?e.message:'Check your profile details.'};}};
const seenKey=did=>'briand:profile-onboarding:'+did;
export const hasSeenProfileOnboarding=async did=>!did?true:localStorage.getItem(seenKey(did))==='1';
export const markProfileOnboardingSeen=async did=>{if(did)localStorage.setItem(seenKey(did),'1');};
const b64ToBlob=(b64,mime)=>{if(!b64)return undefined;const bin=atob(b64);const bytes=new Uint8Array(bin.length);for(let i=0;i<bin.length;i++)bytes[i]=bin.charCodeAt(i);return new Blob([bytes],{type:mime||'image/png'});};
const blobToB64=async blob=>{const buf=new Uint8Array(await blob.arrayBuffer());let s='';for(let i=0;i<buf.length;i++)s+=String.fromCharCode(buf[i]);return btoa(s);};
async function q(path,body){const res=await fetch('/__dwn-test'+path,{method:body===undefined?'GET':'POST',headers:{'content-type':'application/json'},...(body===undefined?{}:{body:JSON.stringify(body)})});const data=await res.json();if(!res.ok)throw new Error(data.error||'Profile request failed.');return data;}
const profileObservers=new Set();
window.__emitProfileSync=(opts={})=>{for(const fn of profileObservers)fn(opts);};
export const browserProfile={
 observe:(owner,onState)=>{
  let cancelled=false;
  const emit=async(opts={})=>{
   const res=await q('/profile').catch(()=>null);
   if(cancelled)return;
   const profile=await browserProfile.load(owner,res);
   if(cancelled)return;
   const current=opts.current!==undefined?opts.current:(res?.current!==undefined?res.current:profile!==null);
   onState({profile,current});
  };
  profileObservers.add(emit);
  void emit();
  return()=>{cancelled=true;profileObservers.delete(emit);};
 },
 load:async(owner,preloaded)=>{
  const [res,mems]=await Promise.all([preloaded!==undefined?Promise.resolve(preloaded):q('/profile'),browserData.memories(owner).catch(()=>[])]);
  if(!res||res.profile===null)return null;
  const p=res.profile;
  const rnMem=mems.find(m=>m.slotKey===REAL_NAME_SLOT_KEY);
  const realName=rnMem?.content?.replace(/^Real name:\\s*/i,'')||'';
  if(!p.exists)return{exists:false,data:{displayName:''},links:[],realName,isNewlyCreated:true,isPlaceholderDisplayName:true};
  const avatarBlob=b64ToBlob(p.avatarB64,p.avatarFormat);
  const heroBlob=b64ToBlob(p.heroB64,p.heroFormat);
  const links=p.links||[];
  const data=p.data||{displayName:''};
  return{exists:true,recordId:p.recordId||'profile-1',contextId:p.contextId||'profile-1',data,avatarBlob,heroBlob,links,realName,
   isPlaceholderDisplayName:isPlaceholderDisplayName(data.displayName),
   isNewlyCreated:isNewlyCreatedProfile({exists:true,data,hasAvatar:!!avatarBlob,hasHero:!!heroBlob,linkCount:links.length,realName})};
 },
 save:async(owner,input,current)=>{
  const displayName=(input.displayName||'').trim();if(!displayName)throw new Error('Enter a display name.');
  const realName=(input.realName||'').trim();
  const profileData={displayName,...(input.bio?.trim()?{bio:input.bio.trim()}:{}),...(input.tagline?.trim()?{tagline:input.tagline.trim()}:{}),...(input.location?.trim()?{location:input.location.trim()}:{}),...(input.website?.trim()?{website:/^https?:\\/\\//i.test(input.website.trim())?input.website.trim():'https://'+input.website.trim()}:{}),...(input.pronouns?.trim()?{pronouns:input.pronouns.trim()}:{})};
  const links=(input.links||[]).filter(l=>l.title?.trim()||l.url?.trim()).map((l,i)=>({recordId:l.recordId||'link-'+(i+1),title:l.title.trim(),url:/^https?:\\/\\//i.test(l.url.trim())?l.url.trim():'https://'+l.url.trim(),sortOrder:i}));
  const avatarB64=input.avatarFile?await blobToB64(input.avatarFile):undefined;
  const heroB64=input.heroFile?await blobToB64(input.heroFile):undefined;
  await q('/profile',{data:profileData,links,...(avatarB64?{avatarB64,avatarFormat:input.avatarFile.type}:{}),...(heroB64?{heroB64,heroFormat:input.heroFile.type}:{})});
  if(input.realName!==undefined){
   const mems=await browserData.memories(owner).catch(()=>[]);
   const prev=mems.find(m=>m.slotKey===REAL_NAME_SLOT_KEY);
   if(realName){
    const content='Real name: '+realName;
    if(prev)await browserData.supersedeMemory(prev.id,{content,category:'profile',kind:'fact',slotKey:REAL_NAME_SLOT_KEY,status:'confirmed'},owner);
    else await browserData.createDurable('memory',{content,category:'profile',kind:'fact',slotKey:REAL_NAME_SLOT_KEY,status:'confirmed',originClass:'user',createdAt:new Date().toISOString(),updatedAt:new Date().toISOString()},owner);
   }else if(prev){await browserData.hideMemory(prev.id,owner);}
  }
  await markProfileOnboardingSeen(owner);
  const avatarBlob=input.avatarFile||current?.avatarBlob;
  const heroBlob=input.heroFile||current?.heroBlob;
  return{exists:true,recordId:'profile-1',contextId:'profile-1',data:profileData,avatarBlob,heroBlob,links,realName,isNewlyCreated:false,isPlaceholderDisplayName:isPlaceholderDisplayName(displayName)};
 }
};
    `,
      }),
    );
  }
  await page.route('**/src/conversation-crdt.ts*', route =>
    route.fulfill({
      contentType: 'application/javascript',
      body: `
import {browserData} from '/src/enbox-client.ts';
const calls=window.__enboxCrdtCalls??=[];
export const browserConversationCrdt={authorized:async()=>true,ensureAccess:async owner=>{await browserData.localAccess(owner);},adopt:async(owner,conversation,messages)=>{await browserData.localAccess(owner);calls.push({type:'adopt',conversationId:conversation.id,count:messages.length});},addMessage:async(owner,conversation,message,options={})=>{await browserData.localAccess(owner);calls.push({type:'append',conversationId:conversation.id,recordId:message.id,logicalId:options.logicalId,role:message.role,afterId:options.afterId,replyTo:options.replyTo});if(message.role==='user'&&window.__enboxCrdtAppendFailures>0){window.__enboxCrdtAppendFailures--;throw new Error('Conversation update was interrupted. Retry the same draft.');}},project:async(owner,conversation,messages)=>{await browserData.localAccess(owner);const view=window.__enboxCrdtViews?.[conversation.id]||{};return{conversation:{...conversation,...(view.title?{title:view.title}:{})},messages:view.deleted?[]:[...new Map(messages.filter(message=>message.conversationId===conversation.id).map(message=>[message.logicalId||message.id,message])).values()],crdtEnabled:true,deleted:view.deleted===true,deletedMessageIds:[]};},drainOwner:async()=>{},closeOwner:async()=>{}};
`,
    }),
  );
  const config = {
    connected: options.connected ?? true,
    did: options.did || 'did:jwk:user',
    grant: options.grant || 'active',
    bitemporal: options.bitemporal === true,
  };
  await page.route('**/src/inference-auth.ts*', route =>
    route.fulfill({
      contentType: 'application/javascript',
      body: `
export const ensureGatewaySession=async enbox=>({authenticated:true,principal:enbox.delegateDid,ownerDid:enbox.connectedDid,canManageWorkspace:true,expiresAt:'2099-01-01T00:00:00Z'});
export const ensureInferenceSession=ensureGatewaySession;
export const retrySignInNow=()=>{};
`,
    }),
  );
  await page.route('**/src/enbox-client.ts*', route =>
    route.fulfill({
      contentType: 'application/javascript',
      body: `
import {resolveMemorySet,confirmMemoryStatus,normalizeMemoryRecord,computeMemoryRevisionFingerprint} from ${JSON.stringify(sharedModuleUrl('memory.ts'))};
import {buildCoordinatorSpiffeId,ownerDidHash} from ${JSON.stringify(sharedModuleUrl('capability-contract.ts'))};
import {purgeTargetDigest} from ${JSON.stringify(sharedModuleUrl('purge-plan.ts'))};
const config=${JSON.stringify(config)};
let snapshot={phase:config.connected?'connected':'disconnected',did:config.connected?config.did:undefined,delegateDid:'did:jwk:browser-delegate',connection:config.grant};
const listeners=new Set();
const recordListeners=new Set();
const localState=new Map();
const publish=(next)=>{snapshot=next;for(const fn of listeners)fn();return next;};
export class BrowserDataError extends Error {constructor(message,status=500,issues=[]){super(message);this.status=status;this.issues=issues;}}
async function q(path,body,method){const response=await fetch('/__dwn-test'+path,{method:method||(body===undefined?'GET':'POST'),headers:{'content-type':'application/json'},...(body===undefined?{}:{body:JSON.stringify(body)})});const result=await response.json();if(!response.ok)throw new BrowserDataError(result.error,response.status,result.issues||[]);return result;}
async function localAccess(owner){if(snapshot.phase!=='connected'||!snapshot.did||owner&&owner!==snapshot.did)throw new BrowserDataError('The connected wallet changed.',409);const wrap=record=>record?{id:record.id,value:async()=>{const{id,...value}=record;return value;}}:undefined;return{connectedDid:snapshot.did,delegateDid:snapshot.delegateDid,using:()=>({records:{create:async(type,input)=>q('/records/'+type,{data:input.data}),read:async(type,input)=>{const id=typeof input==='string'?input:input.filter.recordId;return wrap((await q('/records/'+type)).records.find(record=>record.id===id));},query:async type=>({records:(await q('/records/'+type)).records.map(wrap),next:async()=>undefined})}})};}
function changed(type,record,deleted=false){for(const fn of recordListeners)fn({owner:snapshot.did,type,id:record.id,...(deleted?{deleted:true}:{record})});return record;}
// Vite can address this test module by a cache-busted URL as well as by path.
export const browserData=window.__briandWalletFixture??={
 getSnapshot:()=>snapshot,subscribe:fn=>{listeners.add(fn);return()=>listeners.delete(fn);},initialize:async()=>snapshot,
 subscribeGrants:()=>()=>{},syncRemoteGrants:async()=>({addedModules:[]}),
 connect:async(bundles=[],_force=false,access='write')=>{const previous=snapshot;publish({...previous,phase:'connecting'});try{await q('/wallet/connect',{modules:bundles.map(bundle=>bundle.definition.module),access});}catch(error){publish(previous);throw error;}return publish({...snapshot,phase:'connected',did:config.did,delegateDid:'did:jwk:browser-delegate',connection:'active'});},renew:async()=>{await q('/wallet/renew',{});return publish({...snapshot,phase:'connected',did:config.did,connection:'active'});},
 sealWorkspaceSession:async(machineId,_key,grantGeneration)=>({grantGeneration,allowedProtocols:['https://briand.app/modules/briand/v1'],envelope:{machineId,ownerDid:snapshot.did,grantGeneration,testCiphertext:'synthetic-only'}}),
 disconnect:async()=>{if(snapshot.did)sessionStorage.removeItem('enbox:mock-workflow:'+snapshot.did+':pending-record-workflow');return publish({phase:'disconnected'});},
 localAccess,access:localAccess,readLocalState:async(owner,key)=>{await localAccess(owner);return localState.get(owner+':'+key);},writeLocalState:async(owner,key,value)=>{await localAccess(owner);localState.set(owner+':'+key,structuredClone(value));},
 readWorkflowState:async(expectedOwner,key='pending-record-workflow')=>{const did=snapshot.did;if(!did||(expectedOwner&&did!==expectedOwner))return undefined;const storageKey='enbox:mock-workflow:'+did+':'+key;const raw=sessionStorage.getItem(storageKey);if(!raw)return undefined;try{const parsed=JSON.parse(raw);if((parsed.ownerDid&&parsed.ownerDid!==did)||(parsed.expiresAt&&Date.parse(parsed.expiresAt)<=Date.now())){sessionStorage.removeItem(storageKey);return undefined;}return parsed;}catch{sessionStorage.removeItem(storageKey);return undefined;}},
 writeWorkflowState:async(owner,value,key='pending-record-workflow')=>{const did=snapshot.did;if(!did||did!==owner)throw new BrowserDataError('The connected wallet changed.',409);const expiresAt=value.expiresAt||new Date(Date.now()+30*60000).toISOString();sessionStorage.setItem('enbox:mock-workflow:'+did+':'+key,JSON.stringify({...value,ownerDid:did,expiresAt}));},
 deleteWorkflowState:async(owner,key='pending-record-workflow')=>{const did=owner||snapshot.did;if(did)sessionStorage.removeItem('enbox:mock-workflow:'+did+':'+key);},
 attachmentsAuthorized:async()=>false,fleetAuthorized:async()=>true,approvedBundles:async()=>[],isAuthorized:async()=>true,readCompleteness:()=>true,
 subscribeRecords:fn=>{recordListeners.add(fn);return()=>recordListeners.delete(fn);},
 list:async(type,owner)=>{await localAccess(owner);return(await q('/records/'+type)).records;},
 createDurable:async(type,data,owner)=>{await localAccess(owner);return changed(type,(await q('/records/'+type,{data})).record);},
 updateDurable:async(type,id,changes,owner)=>{await localAccess(owner);return changed(type,(await q('/records/'+type+'/'+id,{changes},'PATCH')).record);},
 flushPending:async(owner)=>{if(owner)await localAccess(owner);const result=await q('/sync',{});publish({...snapshot,pendingSync:result.remaining});return result;},
 conversations:async()=>(await q('/conversations')).conversations,
 renameConversation:async(id,title)=>(await q('/conversations/'+id,{title},'PATCH')).conversation,deleteConversation:async id=>q('/conversations/'+id,undefined,'DELETE'),
 messages:async id=>(await q('/conversations/'+id+'/messages')).messages,
 deleteMessages:async(conversationId,items,owner)=>{await localAccess(owner);for(const item of items){await q('/records/message/'+item.id,undefined,'DELETE').catch(()=>{});changed('message',{id:item.id},true);}},
 runs:async id=>(await q('/conversations/'+id+'/runs')).runs,
 allTraces:async owner=>{await localAccess(owner);try{return(await q('/records/trace')).records;}catch{return[];}},
 feedbacks:async(id,owner)=>{await localAccess(owner);try{return((await q('/records/feedback')).records||[]).filter(item=>item.conversationId===id);}catch{return[];}},
 saveFeedback:async(data,owner)=>{await localAccess(owner);return changed('feedback',(await q('/records/feedback',{data})).record);},
 listBriandPath:async(path,owner)=>{await localAccess(owner);try{return((await q('/records/'+path)).records||[]).map(item=>({id:item.id,contextId:item.contextId,createdAt:item.createdAt||'',updatedAt:item.updatedAt||'',data:item}));}catch{return[];}},
 buildBrowserProvenance:async(owner,originClass='user',coordinatorId='browser-workspace')=>({spiffeId:buildCoordinatorSpiffeId(await ownerDidHash(owner),coordinatorId),workloadKind:'coordinator',originClass,recordedAt:new Date().toISOString()}),
 purgedTargetDigests:async(owner)=>{const did=owner||snapshot.did;const set=new Set(localState.get(did+':purge-tombstones')||[]);try{const remote=await q('/records/purge');for(const rec of remote.records||[]){if(rec.targetDigest)set.add(rec.targetDigest);for(const d of rec.cascadedDigests||[])set.add(d);}}catch{}return set;},
 recordPurgeTombstone:async(input)=>{const did=input.expectedOwner||snapshot.did;await localAccess(did);const targetDigest=await purgeTargetDigest(input.targetType,input.targetId);const cascadedDigests=[];for(const m of input.cascadedMemoryIds||[])if(m!==input.targetId)cascadedDigests.push(await purgeTargetDigest('memory',m));for(const msg of input.cascadedMessageIds||[])cascadedDigests.push(await purgeTargetDigest('message',msg));const tombstone={schemaVersion:1,purgeId:crypto.randomUUID(),targetType:input.targetType,targetDigest,cascadedDigests:[...new Set(cascadedDigests)],createdAt:new Date().toISOString()};const prev=localState.get(did+':purge-tombstones')||[];localState.set(did+':purge-tombstones',[...new Set([...prev,targetDigest,...tombstone.cascadedDigests])]);try{await q('/records/purge',{data:tombstone});}catch{}return tombstone;},
 memories:async()=>{const raw=(await q('/memories')).memories;const suppressed=await browserData.purgedTargetDigests();const filtered=[];for(const item of raw){if(suppressed.has(await purgeTargetDigest('memory',item.id)))continue;if(item.sourceConversationId&&suppressed.has(await purgeTargetDigest('conversation',item.sourceConversationId)))continue;filtered.push(item);}return resolveMemorySet(filtered);},
 supersedeMemory:async(predecessorId,nextData,owner)=>{await localAccess(owner);if(!config.bitemporal){const patched=changed('memory',(await q('/memories/'+predecessorId,{content:nextData.content},'PATCH')).memory);return{created:normalizeMemoryRecord(patched)};}const all=resolveMemorySet((await q('/memories')).memories);const pred=all.find(item=>item.id===predecessorId);const ts=new Date().toISOString();const prov=nextData.provenance||{spiffeId:buildCoordinatorSpiffeId(await ownerDidHash(snapshot.did),'browser-workspace'),workloadKind:'coordinator',originClass:nextData.originClass||'user',recordedAt:ts};const created=changed('memory',(await q('/records/memory',{data:{...(pred?{category:pred.category,kind:pred.kind,slotKey:pred.slotKey,sourceConversationId:pred.sourceConversationId,sourceMessageId:pred.sourceMessageId,evidence:pred.evidence}:{}),...nextData,status:nextData.status||'confirmed',originClass:nextData.originClass||'user',supersedesId:predecessorId,validFrom:nextData.validFrom||ts,provenance:prov,createdAt:nextData.createdAt||ts,updatedAt:ts}})).record);let superseded;if(pred){superseded=changed('memory',(await q('/records/memory/'+predecessorId,{changes:{status:'superseded',supersededById:created.id,effectiveUntil:ts,updatedAt:ts}},'PATCH')).record);}return{created:normalizeMemoryRecord(created),superseded:superseded?normalizeMemoryRecord(superseded):undefined};},
 confirmMemory:async(id,owner)=>{await localAccess(owner);const all=resolveMemorySet((await q('/memories')).memories);const existing=all.find(item=>item.id===id);if(!existing)throw new BrowserDataError('Memory not found.',404);const predId=typeof existing.supersedesId==='string'&&existing.supersedesId!==id?existing.supersedesId:undefined;const pred=predId?all.find(item=>item.id===predId):undefined;if(predId){if(!pred||pred.status!=='confirmed'){throw new BrowserDataError('The memory this correction updates has changed, been superseded, or is no longer active. Review the current memory before confirming.',409);}if(existing.reviewedPredecessorVersion){const computed=await computeMemoryRevisionFingerprint(pred.id,all);if(!computed||!computed.bounded||computed.fingerprint!==existing.reviewedPredecessorVersion){throw new BrowserDataError('The memory this correction updates changed since it was proposed (for example after a merge, edit, or restore). Review the current memory before confirming.',409);}}}const ts=new Date().toISOString();const confirmed=confirmMemoryStatus(existing,ts);const updated=normalizeMemoryRecord(changed('memory',(await q('/records/memory/'+id,{changes:{status:'confirmed',originClass:confirmed.originClass,updatedAt:confirmed.updatedAt}},'PATCH')).record));if(pred&&pred.status!=='hidden'){changed('memory',(await q('/records/memory/'+pred.id,{changes:{status:'superseded',supersededById:id,effectiveUntil:ts,updatedAt:ts}},'PATCH')).record);}return updated;},
 hideMemory:async(id,owner)=>{await localAccess(owner);const all=resolveMemorySet((await q('/memories')).memories);const existing=all.find(item=>item.id===id);if(!existing)throw new BrowserDataError('Memory not found.',404);const norm=normalizeMemoryRecord(existing);return normalizeMemoryRecord(changed('memory',(await q('/records/memory/'+id,{changes:{status:'hidden',originClass:norm.originClass,updatedAt:new Date().toISOString()}},'PATCH')).record));},
 forgetMemory:async id=>{await q('/memories/'+id,undefined,'DELETE');changed('memory',{id},true);}
};
export const browserProtocols={
 appModules:async()=>(await q('/protocols')).protocols.map(({protocol,label,description,parentOptions,authorized})=>({protocol,label,...(description?{description}:{}),...(parentOptions?{parentOptions}:{}),...(authorized!==undefined?{authorized}:{})})),
 list:async()=>(await q('/protocols')).protocols,describe:async id=>(await q('/protocols/'+id)).protocol,bundle:async id=>(await q('/protocols/'+id)).protocol,
 import:async input=>(await q('/protocols/import',input)).protocol,authorize:async id=>q('/protocols/'+id+'/authorize',{}),
 records:async(id,query)=>q('/protocols/'+id+'/records?'+new URLSearchParams(query)),prepare:async(id,input)=>({valid:true,issues:[],protocolId:id,path:input.path,data:input.data,metadata:{},immutable:false,encrypted:true}),save:async(id,input)=>q('/protocols/'+id+'/records',input)
};
`,
    }),
  );
}
