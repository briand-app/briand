import {AssistantProtocol,type JsonData} from '@briand/shared/protocol';
import {browserData} from './enbox-client';
import type {Conversation,Message} from './api';
export interface ConversationDraftIds {conversation:string;userMessage:string;assistantMessage:string}
interface Receipt {fingerprint:string;recordId?:string}
const queues=new Map<string,Promise<unknown>>();
const validId=(value:string)=>/^[A-Za-z0-9_-]{16,128}$/.test(value);
async function fingerprint(data:JsonData){
 const{createdAt:_created,updatedAt:_updated,...semantic}=data;
 // Confirmation and derived observations can change between delivery attempts;
 // they do not turn the same selected file into a different send intent.
 if(Array.isArray(semantic.attachments))semantic.attachments=semantic.attachments.map(item=>{
  if(!item||typeof item!=='object'||Array.isArray(item))return item;
  const{pendingSync:_pending,analysis:_analysis,...reference}=item as Record<string,unknown>;return reference;
 });
 const digest=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(JSON.stringify(semantic)));
 return [...new Uint8Array(digest)].map(byte=>byte.toString(16).padStart(2,'0')).join('');
}
async function locked<T>(key:string,work:()=>Promise<T>):Promise<T>{
 if(typeof navigator!=='undefined'&&navigator.locks)return navigator.locks.request(key,work);
 const task=(queues.get(key)??Promise.resolve()).catch(()=>{}).then(work);queues.set(key,task);try{return await task;}finally{if(queues.get(key)===task)queues.delete(key);}
}
/** The logical draft ID is stable across retries. Intent is recorded before
 * native creation, so an interrupted response recovers the existing local row
 * instead of adding a second encrypted payload for the same logical message. */
export async function persistConversationRecordOnce<T extends Conversation|Message>(type:'conversation'|'message',owner:string,logicalId:string,data:JsonData,signal?:AbortSignal):Promise<T>{
 if(!validId(logicalId))throw new Error('This draft needs a stable message identifier.');
 return locked(`enbox-conversation-record:${owner}:${type}:${logicalId}`,async()=>{
  signal?.throwIfAborted();const api=await browserData.localAccess(owner);const value={...data,logicalId};const hash=await fingerprint(value);const key=`conversation-record:${type}:${logicalId}`;
  const previous=await browserData.readLocalState<Receipt>(owner,key);await browserData.localAccess(owner);signal?.throwIfAborted();
  if(previous&&previous.fingerprint!==hash)throw new Error('This saved draft differs from the current message. Start a new draft before sending it.');
  const typed=api.using(AssistantProtocol);let existing=previous?.recordId?await typed.records.read(type,previous.recordId):undefined;
  if(previous&&!existing){
   let page=await typed.records.query(type,{pagination:{limit:100}});let pages=0;
   while(page){if(++pages>1000)throw new Error('Draft recovery could not finish. The saved records were retained.');
    for(const candidate of page.records){const body=await candidate.value();await browserData.localAccess(owner);signal?.throwIfAborted();if(body.logicalId===logicalId){if(existing&&existing.id!==candidate.id)throw new Error('This draft has conflicting saved records. They were retained for recovery.');existing=candidate;}}
    const next=await page.next();if(!next)break;page=next;
   }
   if(!existing&&previous.recordId){await browserData.access(owner);existing=await typed.records.read(type,{from:owner,filter:{recordId:previous.recordId}});if(!existing)throw new Error('The saved draft is unavailable. Reload before retrying it.');}
  }
  await browserData.localAccess(owner);signal?.throwIfAborted();
  if(existing){const body=await existing.value();if(body.logicalId!==logicalId||type==='message'&&(body.conversationId!==data.conversationId||body.role!==data.role))throw new Error('The saved draft does not belong to this conversation.');await browserData.writeLocalState(owner,key,{fingerprint:hash,recordId:existing.id});return{...body,id:existing.id} as T;}
  await browserData.writeLocalState(owner,key,{fingerprint:hash});await browserData.localAccess(owner);signal?.throwIfAborted();
  const record=await browserData.createDurable<T>(type,value,owner);
  // Finish the receipt after a committed local write, even when Stop arrived
  // during native creation. A subsequent retry can reuse the same record ID.
  await browserData.writeLocalState(owner,key,{fingerprint:hash,recordId:record.id});await browserData.localAccess(owner);signal?.throwIfAborted();return record;
 });
}
