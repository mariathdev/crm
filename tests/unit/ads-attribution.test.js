import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync,rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openCrm } from '../../src/crm.js';
import { normalizeLeadTraffic } from '../../src/leads/tools.js';

const fresh=t=>{const crm=openCrm(':memory:',{externalAutomations:true});t.after(()=>crm.close());return crm;};
const capture=(crm,address,traffic={})=>crm.captureLead({channel:'email',address,traffic});

test('canonical traffic survives a second normalization at the character limit', () => {
  const nearLimit = 'a'.repeat(499) + ' b';
  const url = 'https://origem.example.test/?' + new URLSearchParams({ utm_content:nearLimit });
  const traffic = { utm_source:nearLimit, utm_term:'a'.repeat(499)+'😀', landing_url:url };
  const normalized = normalizeLeadTraffic(traffic, { canonical:true });
  assert.equal(normalized.utm_source, 'a'.repeat(499));
  assert.equal(normalized.utm_content, normalized.utm_source);
  assert.equal(normalized.utm_term.length, 500);
  assert.ok(normalized.utm_term.isWellFormed());
  assert.deepEqual(normalizeLeadTraffic(normalized, { canonical:true }), normalized);
  assert.equal(normalizeLeadTraffic(traffic).utm_source, 'a'.repeat(499) + ' ');
});

test('an existing attribution table migrates without changing touch IDs, campaign data or contacts',t=>{
 const folder=mkdtempSync(join(tmpdir(),'crm-ads-attribution-')),file=join(folder,'inbox.sqlite');t.after(()=>rmSync(folder,{recursive:true,force:true}));
 const old=new DatabaseSync(file);
 old.exec(`CREATE TABLE leads(id INTEGER PRIMARY KEY,channel TEXT NOT NULL,address TEXT NOT NULL,name TEXT NOT NULL,stage TEXT NOT NULL DEFAULT 'novo',handoff INTEGER NOT NULL DEFAULT 0,draft TEXT,UNIQUE(channel,address));
 CREATE TABLE messages(id INTEGER PRIMARY KEY,lead_id INTEGER NOT NULL REFERENCES leads(id),external_id TEXT NOT NULL,direction TEXT NOT NULL,body TEXT NOT NULL,created_at TEXT NOT NULL,UNIQUE(lead_id,direction,external_id));
 CREATE TABLE pipeline_stages(id TEXT PRIMARY KEY,name TEXT NOT NULL,position INTEGER NOT NULL);
 CREATE TABLE lead_touches(id INTEGER PRIMARY KEY,lead_id INTEGER NOT NULL REFERENCES leads(id) ON DELETE CASCADE,utm_source TEXT,utm_medium TEXT,utm_campaign TEXT,utm_content TEXT,utm_term TEXT,gclid TEXT,fbclid TEXT,referrer TEXT,landing_url TEXT,channel_id TEXT,event_id TEXT,occurred_at TEXT NOT NULL,UNIQUE(lead_id,event_id));
 INSERT INTO leads VALUES(42,'email','old@example.test','Contato anterior','novo',0,NULL);
 INSERT INTO lead_touches(id,lead_id,utm_source,gclid,event_id,occurred_at) VALUES(77,42,'google','legacy-click','old-touch','2026-11-01T12:00:00.000Z');`);old.close();
 let crm=openCrm(file);assert.equal(crm.get(42).attribution.firstTouch.id,77);assert.equal(crm.get(42).attribution.firstTouch.gclid,'legacy-click');assert.equal(crm.get(42).attribution.firstTouch.gbraid,null);
 crm.recordTouch(42,{gbraid:'new-ios-click',fbc:'fb.1.1793534400000.valid-click',fbp:'fb.1.1793534400000.browser',eventId:'new-touch',occurredAt:'2026-11-02T12:00:00.000Z'});crm.close();
 crm=openCrm(file);assert.equal(crm.get(42).attribution.firstTouch.id,77);assert.equal(crm.get(42).attribution.lastTouch.gbraid,'new-ios-click');assert.equal(crm.get(42).attribution.lastTouch.fbp,'fb.1.1793534400000.browser');assert.equal(crm.get(42).attribution.touches.length,2);crm.close();
 const verify=new DatabaseSync(file);assert.deepEqual(verify.prepare('PRAGMA foreign_key_check').all(),[]);verify.close();
});

test('capture preserves exact advertising identifiers from the landing URL and deduplicates the interaction',t=>{
 const crm=fresh(t),landing='https://example.test/?utm_source=google&utm_id=campaign-42&gclid=google-click&gbraid=ios-app-click&wbraid=ios-web-click&fbclid=meta-click&fbc=fb.1.1793534400000.meta-click&fbp=fb.1.1793534400000.browser';
 const lead=capture(crm,'capture@example.test',{landing_url:landing,gbraid:'explicit-click',eventId:'captured',occurredAt:'2026-11-01T12:00:00Z'});
 assert.equal(lead.attribution.firstTouch.landing_url,landing);assert.equal(lead.attribution.firstTouch.gbraid,'explicit-click');assert.equal(lead.attribution.firstTouch.wbraid,'ios-web-click');assert.equal(lead.attribution.firstTouch.fbc,'fb.1.1793534400000.meta-click');assert.equal(lead.attribution.firstTouch.fbp,'fb.1.1793534400000.browser');assert.equal(lead.attribution.firstTouch.utm_id,'campaign-42');
 crm.recordTouch(lead.id,{landing_url:landing,eventId:'captured',occurredAt:'2026-11-01T12:00:00Z'});assert.equal(crm.get(lead.id).attribution.touches.length,1);
 crm.recordTouch(lead.id,{fbclid:'second-meta-click',eventId:'second',occurredAt:'2026-11-02T12:00:00Z'});
 const attributed=crm.get(lead.id).attribution;assert.equal(attributed.firstTouch.gbraid,'explicit-click');assert.equal(attributed.lastTouch.fbclid,'second-meta-click');assert.equal(attributed.lastTouch.fbc,null);assert.equal(attributed.lastTouch.fbp,null);
});

test('advertising identifiers enforce text fields and bounded values without partly registering invalid leads',t=>{
 const crm=fresh(t);
 for(const field of ['gclid','gbraid','wbraid','fbclid','fbc','fbp'])assert.throws(()=>capture(crm,'bad@example.test',{[field]:{invalid:true}}),{status:400});
 assert.equal(crm.leads().length,0);
 const lead=capture(crm,'valid@example.test',{gbraid:'  retained-value  ',wbraid:'x'.repeat(700)});assert.equal(lead.attribution.firstTouch.gbraid,'retained-value');assert.equal(lead.attribution.firstTouch.wbraid.length,500);
 assert.throws(()=>crm.recordTouch(lead.id,{landing_url:'https://name:password@example.test/?fbc=secret'}),{status:400});assert.equal(crm.get(lead.id).attribution.touches.length,1);
});

test('identity reconciliation preserves advertising identifiers from both WhatsApp aliases',t=>{
 const crm=fresh(t),phone='5511999999911@s.whatsapp.net',alternate='119999999@lid';
 const first=crm.captureLead({channel:'whatsapp',address:phone,traffic:{gclid:'phone-click',eventId:'phone-touch',occurredAt:'2026-11-01T12:00:00Z'}});
 const second=crm.captureLead({channel:'whatsapp',address:alternate,traffic:{gbraid:'alias-app',wbraid:'alias-web',fbc:'fb.1.1793534400000.alias',fbp:'fb.1.1793534400000.browser',eventId:'alias-touch',occurredAt:'2026-11-02T12:00:00Z'}});
 assert.notEqual(first.id,second.id);
 crm.receive({channel:'whatsapp',address:phone,alternate,body:'Contato reconciliado',externalId:'reconcile'});
 const resolved=crm.get(first.id);assert.equal(crm.leads().length,1);assert.equal(resolved.attribution.firstTouch.gclid,'phone-click');assert.equal(resolved.attribution.lastTouch.gbraid,'alias-app');assert.equal(resolved.attribution.lastTouch.wbraid,'alias-web');assert.equal(resolved.attribution.lastTouch.fbc,'fb.1.1793534400000.alias');assert.equal(resolved.attribution.lastTouch.fbp,'fb.1.1793534400000.browser');
});

test('pipeline source rules can match the captured advertising identifiers, including URL previews',t=>{
 const crm=fresh(t),business=crm.createPipeline({name:'B2B'});
 crm.saveRoutingRules([{name:'Google iOS',pipelineId:business.id,conditions:[{field:'gbraid',operator:'exists'}]}]);
 assert.equal(crm.previewRouting({traffic:{landing_url:'https://example.test/?gbraid=ios-click'}}).pipelineId,business.id);
 assert.equal(capture(crm,'route@example.test',{landing_url:'https://example.test/?gbraid=ios-click'}).pipeline_id,business.id);
 crm.saveRoutingRules([{name:'Meta',pipelineId:business.id,conditions:[{field:'fbc',operator:'starts_with',value:'fb.1.'}]}]);
 assert.equal(crm.previewRouting({fbc:'fb.1.1793534400000.click'}).pipelineId,business.id);
});

test('conversion cursors retain real win transitions and pipeline history while skipping other events',t=>{
 const crm=fresh(t),lead=capture(crm,'deal@example.test'),business=crm.createPipeline({name:'B2B'});
 const baseline=crm.latestLeadEventId();assert.ok(baseline>0);assert.deepEqual(crm.conversionEventsAfter(baseline),[]);
 crm.setOutcome(lead.id,{outcome:'won',value:100},{createdAt:'2026-11-02T12:00:00Z'});crm.setOutcome(lead.id,{outcome:'won',value:100});
 crm.setOutcome(lead.id,{outcome:'open'});crm.move(lead.id,'ganho',{createdAt:'2026-11-03T12:00:00Z'});
 crm.moveLeadPipeline(lead.id,business.id,business.stages.at(-1)[0],{createdAt:'2026-11-04T12:00:00Z'});
 const first=crm.conversionEventsAfter(baseline,{limit:2});assert.equal(first.length,2);assert.ok(first[0].id<first[1].id);assert.ok(first.every(event=>event.type==='outcome'&&event.outcome==='won'&&event.pipeline_id==='default'));assert.equal(JSON.parse(first[0].details).value,100);assert.equal(first[0].created_at,'2026-11-02T12:00:00.000Z');
 const remaining=crm.conversionEventsAfter(first.at(-1).id,{limit:2});assert.equal(remaining.length,1);assert.equal(remaining[0].pipeline_id,business.id);assert.equal(remaining[0].lead_id,lead.id);assert.equal(crm.latestLeadEventId(),remaining[0].id);
 assert.deepEqual(crm.conversionEventsAfter(crm.latestLeadEventId()),[]);capture(crm,'new@example.test');assert.ok(crm.latestLeadEventId()>remaining[0].id);assert.deepEqual(crm.conversionEventsAfter(remaining[0].id),[]);
 for(const [cursor,options]of [[-1,{}],[1.5,{}],[0,{limit:0}],[0,{limit:1001}]])assert.throws(()=>crm.conversionEventsAfter(cursor,options),{status:400});
});
