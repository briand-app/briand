import test from 'node:test';
import assert from 'node:assert/strict';
import { browserData } from '@briand/web/enbox-client';
import { persistConversationRecordOnce } from '@briand/web/conversation-records';

test('logical message retry recovers an interrupted native receipt without duplicating its encrypted record',async()=>{
 const originals={localAccess:browserData.localAccess,access:browserData.access,readLocalState:browserData.readLocalState,writeLocalState:browserData.writeLocalState,createDurable:browserData.createDurable};
 const receipts=new Map<string,any>();const records=new Map<string,any>();let created=0,loseReceipt=true,currentOwner='owner-a';
 const wrapper=(id:string)=>records.has(id)?{id,value:async()=>structuredClone(records.get(id))}:undefined;
 const facade={connectedDid:'owner-a',using:()=>({records:{read:async(_type:string,input:any)=>wrapper(typeof input==='string'?input:input.filter.recordId),query:async()=>({records:[...records.keys()].map(id=>wrapper(id)),next:async()=>undefined})}})};
 Object.assign(browserData,{localAccess:async(owner?:string)=>{if(owner&&owner!==currentOwner)throw new Error('Owner changed');return facade;},access:async()=>facade,
  readLocalState:async(_owner:string,key:string)=>receipts.get(key),writeLocalState:async(_owner:string,key:string,value:any)=>{if(value.recordId&&loseReceipt){loseReceipt=false;throw new Error('Receipt reply lost');}receipts.set(key,structuredClone(value));},
  createDurable:async(_type:string,data:any)=>{const id='native-'+(++created);records.set(id,structuredClone(data));return{...data,id};},
 });
 try{
  const logicalId='logical-message-aaaaaaaa';const body={conversationId:'conversation-a',role:'user',content:'A durable draft',createdAt:'2026-11-05T12:00:00Z',attachments:[{recordId:'file-a',filename:'draft.txt',mimeType:'text/plain',size:10,pendingSync:true}]};
  await assert.rejects(persistConversationRecordOnce('message','owner-a',logicalId,body),/Receipt reply lost/);
  const recovered=await persistConversationRecordOnce('message','owner-a',logicalId,{...body,createdAt:'2026-11-05T12:01:00Z'});assert.equal(recovered.id,'native-1');assert.equal(recovered.createdAt,body.createdAt);assert.equal(created,1);
  const repeats=await Promise.all([persistConversationRecordOnce('message','owner-a',logicalId,body),persistConversationRecordOnce('message','owner-a',logicalId,body)]);assert.ok(repeats.every(record=>record.id==='native-1'));assert.equal(created,1);
  const confirmed=await persistConversationRecordOnce('message','owner-a',logicalId,{...body,attachments:[{...body.attachments[0],pendingSync:false,analysis:{status:'ready',text:'Derived excerpt'}}]});assert.equal(confirmed.id,'native-1');assert.equal(created,1);
  await assert.rejects(persistConversationRecordOnce('message','owner-a',logicalId,{...body,content:'A different draft'}),/differs/);assert.equal(created,1);
  currentOwner='owner-b';await assert.rejects(persistConversationRecordOnce('message','owner-a','logical-message-bbbbbbbb',body),/Owner changed/);assert.equal(created,1);
 }finally{Object.assign(browserData,originals);}
});
