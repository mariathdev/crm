import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync,rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openCrm } from '../../src/crm.js';

const contact=(address,channelId,body='Olá',externalId='same')=>({channel:'whatsapp',address,name:'Contato',channelId,account:channelId+'@s.whatsapp.net',body,externalId});
test('unifica telefone entre números, mas conserva LIDs e mensagens independentes por número',()=>{
 const crm=openCrm(':memory:',{externalAutomations:true});
 try{
  const first=crm.receive(contact('5511999999999@s.whatsapp.net','primary'));
  const second=crm.receive(contact('5511999999999@s.whatsapp.net','sales'));
  assert.equal(first.id,second.id);assert.equal(crm.messages(first.id).length,2);
  assert.deepEqual(crm.getLeadChannels(first.id).map(channel=>channel.channelId).sort(),['primary','sales']);
  const lidA=crm.receive(contact('123@lid','primary','Pessoa A','lid-a'));
  const lidB=crm.receive(contact('123@lid','sales','Pessoa B','lid-b'));
  assert.notEqual(lidA.id,lidB.id);
  crm.receive({...contact('123@lid','sales','Identificado','lid-pn'),alternate:'5511888888888@s.whatsapp.net'});
  assert.equal(crm.getLeadAddress(lidB.id,'sales'),'5511888888888@s.whatsapp.net');
  assert.equal(crm.getLeadAddress(lidA.id,'sales'),null);
  assert.equal(crm.get(lidA.id).address,'123@lid');
 }finally{crm.close();}
});
test('eco WhatsApp não remove autoria humana e confirmação humana enriquece eco anterior',()=>{
 const crm=openCrm(':memory:',{externalAutomations:true});
 try{
  const lead=crm.receive(contact('5511999999998@s.whatsapp.net','primary'));
  crm.receive({...contact(lead.address,'primary','Eco anterior','sent-a'),direction:'out',senderKind:'external'});
  crm.recordOutbound(lead.id,'sent-a','Resposta',false,null,'primary@s.whatsapp.net',{channelId:'primary',userId:'alice',userName:'Alice',senderKind:'human'});
  let sent=crm.messages(lead.id).find(message=>message.raw_external_id==='sent-a');assert.equal(sent.sender_kind,'human');assert.equal(sent.sender_user_id,'alice');
  crm.receive({...contact(lead.address,'primary','Eco posterior','sent-a'),direction:'out',senderKind:'external'});
  sent=crm.messages(lead.id).find(message=>message.raw_external_id==='sent-a');assert.equal(sent.sender_kind,'human');assert.equal(sent.sender_user_name,'Alice');assert.equal(crm.messages(lead.id).length,2);
 }finally{crm.close();}
});
test('captura estruturada preserva primeiro/último toque sem inventar mensagem ou evento de resposta',async()=>{
 const events=[];const crm=openCrm(':memory:',{externalAutomations:true,onInbound:event=>events.push(event)});
 try{
  const lead=crm.captureLead({channel:'whatsapp',address:'5511777777777@s.whatsapp.net',name:'Ana',email:'ana@example.com',createdAt:'2026-11-10T10:00:00Z',traffic:{landing_url:'https://example.com/?utm_source=google&utm_medium=cpc&utm_campaign=primeira',eventId:'form-1',occurredAt:'2026-11-10T10:00:00Z'}});
  crm.recordTouch(lead.id,{utm_source:'facebook',utm_campaign:'segunda',eventId:'form-2',occurredAt:'2026-11-11T10:00:00Z'});
  crm.recordTouch(lead.id,{utm_source:'facebook',utm_campaign:'segunda',eventId:'form-2',occurredAt:'2026-11-11T10:00:00Z'});
  await new Promise(resolve=>queueMicrotask(resolve));
  const current=crm.get(lead.id);assert.equal(current.created_source,'capture');assert.equal(current.email,'ana@example.com');assert.equal(current.attribution.firstTouch.utm_source,'google');assert.equal(current.attribution.lastTouch.utm_source,'facebook');assert.equal(current.attribution.touches.length,2);assert.deepEqual(crm.messages(lead.id),[]);assert.deepEqual(events,[]);
  assert.throws(()=>crm.recordTouch(lead.id,{landing_url:'javascript:alert(1)'}),/HTTP/);
 }finally{crm.close();}
});
test('migração conserva IDs, relacionamentos e datas antigas sem fabricar transições ou atendentes',()=>{
 const folder=mkdtempSync(join(tmpdir(),'crm-metrics-old-')),file=join(folder,'crm.sqlite');let crm=openCrm(file);
 try{
  const lead=crm.receive({...contact('5511666666666@s.whatsapp.net','primary'),live:false,createdAt:'2026-01-01T12:00:00Z'});crm.label(lead.id,'add','Cliente');crm.close();
  // Emulate an old record whose only available date was imported history.
  const db=new DatabaseSync(file);db.prepare("UPDATE leads SET created_at=NULL,created_source='legacy_estimate' WHERE id=?").run(lead.id);db.close();
  crm=openCrm(file);assert.equal(crm.get(lead.id).id,lead.id);assert.equal(crm.get(lead.id).created_at,'2026-01-01T12:00:00Z');assert.equal(crm.get(lead.id).created_source,'legacy_estimate');assert.deepEqual(crm.get(lead.id).labels,['Cliente']);assert.equal(crm.analyticsSnapshot().events.filter(event=>event.type==='stage').length,0);assert.equal(crm.messages(lead.id)[0].sender_user_id,null);
 }finally{crm.close();rmSync(folder,{recursive:true,force:true});}
});
test('abre esquema1.0 real com UNIQUE legado, preserva chaves estrangeiras e estado ganho',()=>{
 const folder=mkdtempSync(join(tmpdir(),'crm-real-legacy-')),file=join(folder,'crm.sqlite');
 const db=new DatabaseSync(file);
 db.exec(`PRAGMA foreign_keys=ON;
 CREATE TABLE leads(id INTEGER PRIMARY KEY,channel TEXT NOT NULL,address TEXT NOT NULL,name TEXT NOT NULL,stage TEXT NOT NULL DEFAULT 'novo',handoff INTEGER NOT NULL DEFAULT 0,draft TEXT,UNIQUE(channel,address));
 CREATE TABLE messages(id INTEGER PRIMARY KEY,lead_id INTEGER NOT NULL REFERENCES leads(id),external_id TEXT NOT NULL,direction TEXT NOT NULL,body TEXT NOT NULL,created_at TEXT NOT NULL,UNIQUE(lead_id,direction,external_id));
 CREATE TABLE lead_labels(lead_id INTEGER NOT NULL REFERENCES leads(id) ON DELETE CASCADE,label_key TEXT NOT NULL,label TEXT NOT NULL,PRIMARY KEY(lead_id,label_key));
 INSERT INTO leads VALUES(42,'whatsapp','5511555555555@s.whatsapp.net','Legado','ganho',0,NULL);
 INSERT INTO messages VALUES(71,42,'old','in','Histórico','2026-01-01T10:00:00.000Z');
 INSERT INTO lead_labels VALUES(42,'vip','VIP');`);db.close();
 const crm=openCrm(file);
 try{
  assert.equal(crm.get(42).outcome,'won');assert.equal(crm.get(42).created_source,'legacy_estimate');assert.equal(crm.messages(42)[0].id,71);assert.deepEqual(crm.get(42).labels,['VIP']);assert.equal(crm.analyticsSnapshot().events.length,0);
  const primary=crm.receive(contact('777@lid','primary','A','a')),other=crm.receive(contact('777@lid','other','B','b'));assert.notEqual(primary.id,other.id);
  const verify=new DatabaseSync(file);assert.deepEqual(verify.prepare('PRAGMA foreign_key_check').all(),[]);verify.close();
 }finally{crm.close();rmSync(folder,{recursive:true,force:true});}
});
