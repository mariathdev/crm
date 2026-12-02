import assert from 'node:assert/strict';
import test from 'node:test';
import { openCrm } from '../../src/crm.js';
import { createAnalytics } from '../../src/analytics.js';
const inEvent=(address,id,at,channelId='primary')=>({channel:'whatsapp',address:address+'@s.whatsapp.net',channelId,account:channelId,externalId:id,body:'Olá',createdAt:at});
const time=(at,user='alice',kind='human',channelId='primary')=>({createdAt:at,userId:kind==='human'?user:undefined,userName:user==='alice'?'Alice':'Bruno',senderKind:kind,channelId});
test('mede somente respostas humanas por turno e respeita calendário local e amostras',()=>{
 const crm=openCrm(':memory:',{externalAutomations:true});
 try{
  const lead=crm.receive(inEvent('5511000000001','one','2026-11-12T01:00:00Z'));
  crm.handoff(lead.id,true,time('2026-11-12T01:05:00Z'));
  crm.recordOutbound(lead.id,'ai','IA',false,null,'primary',time('2026-11-12T01:01:00Z','robot','ai'));
  crm.recordOutbound(lead.id,'reply','Humano',false,null,'primary',time('2026-11-12T01:10:00Z'));
  crm.receive(inEvent('5511000000001','two','2026-11-12T01:20:00Z'));
  crm.receive(inEvent('5511000000001','three','2026-11-12T01:21:00Z'));
  crm.recordOutbound(lead.id,'reply-2','Humano',false,null,'primary',time('2026-11-12T01:22:00Z'));
  crm.handoff(lead.id,false,time('2026-11-12T01:30:00Z'));
  const next=crm.receive(inEvent('5511000000002','four','2026-11-12T05:00:00Z','support'));
  crm.recordOutbound(next.id,'reply-3','Humano',false,null,'support',time('2026-11-12T05:05:00Z','bruno','human','support'));
  const analytics=createAnalytics({crm,now:()=>Date.parse('2026-11-13T12:00:00Z'),team:()=>[{id:'alice',name:'Alice'},{id:'bruno',name:'Bruno'}]});
  const before=analytics.dashboard({from:'2026-11-11',to:'2026-11-11'});
  assert.equal(before.summary.leadsReceived,1);assert.equal(before.summary.firstResponseSeconds,600);assert.equal(before.summary.averageResponseSeconds,360);assert.equal(before.summary.responseSamples,2);assert.equal(before.summary.humanMessages,2);assert.equal(before.summary.handleSeconds,1500);assert.equal(before.attendants[0].name,'Alice');assert.equal(before.attendants[0].samples,2);
  const after=analytics.dashboard({from:'2026-11-12',to:'2026-11-12'});assert.equal(after.summary.leadsReceived,1);assert.equal(after.summary.averageResponseSeconds,300);assert.equal(after.attendants[0].name,'Bruno');
  const filtered=analytics.dashboard({from:'2026-11-11',to:'2026-11-12',channelId:'support'});assert.equal(filtered.summary.totalLeads,1);assert.equal(filtered.summary.responseSamples,1);
 }finally{crm.close();}
});
test('funil distingue avanço, aberto e perda observada; ganhos são creditados ao ator',()=>{
 const crm=openCrm(':memory:',{externalAutomations:true});
 try{
  const one=crm.receive(inEvent('5511000000011','one','2026-11-12T10:00:00Z'));
  const two=crm.receive(inEvent('5511000000012','two','2026-11-12T10:01:00Z'));
  const pending=crm.receive(inEvent('5511000000013','three','2026-11-12T10:02:00Z'));
  crm.assignLead(one.id,{id:'alice',name:'Alice'},time('2026-11-12T10:03:00Z'));
  crm.move(one.id,'qualificacao',time('2026-11-12T10:04:00Z'));
  crm.move(one.id,'ganho',time('2026-11-12T10:05:00Z'));
  crm.move(two.id,'qualificacao',time('2026-11-12T10:06:00Z'));
  crm.setOutcome(two.id,{outcome:'lost',lostReason:'Sem orçamento'},time('2026-11-12T10:07:00Z','bruno'));
  const data=createAnalytics({crm}).dashboard({from:'2026-11-12',to:'2026-11-12'});
  const entry=data.funnel.find(row=>row.id==='novo'),qualified=data.funnel.find(row=>row.id==='qualificacao');
  assert.equal(entry.entered,3);assert.equal(entry.progressed,2);assert.equal(entry.pending,1);assert.equal(entry.lost,0);assert.equal(qualified.entered,2);assert.equal(qualified.progressed,1);assert.equal(qualified.lost,1);assert.equal(qualified.dropoffRate,50);assert.equal(data.summary.won,1);assert.equal(data.summary.lost,1);assert.equal(data.summary.conversionRate,33.33);assert.equal(data.attendants.find(row=>row.id==='alice').won,1);assert.equal(crm.get(pending.id).outcome,'open');
 }finally{crm.close();}
});
test('origem mantém escopo primeiro/último toque e mídia paga não vira investimento fictício',()=>{
 const crm=openCrm(':memory:',{externalAutomations:true});
 try{
  const lead=crm.captureLead({channel:'whatsapp',address:'5511000000021@s.whatsapp.net',name:'=fórmula',createdAt:'2026-11-12T10:00:00Z',traffic:{utm_source:'google',utm_medium:'cpc',utm_campaign:'Marca',occurredAt:'2026-11-12T10:00:00Z'}});
  crm.recordTouch(lead.id,{utm_source:'meta',utm_medium:'paid_social',utm_campaign:'Remarketing',occurredAt:'2026-11-12T12:00:00Z'});
  const analytics=createAnalytics({crm});const first=analytics.dashboard({from:'2026-11-12',to:'2026-11-12'}),last=analytics.dashboard({from:'2026-11-12',to:'2026-11-12',attribution:'last'});
  assert.equal(first.sources[0].source,'google');assert.equal(last.sources[0].source,'meta');assert.equal(first.traffic.adSpend,null);assert.equal(first.traffic.roas,null);assert.equal(first.summary.firstResponseSeconds,null);assert.equal(first.summary.responseSamples,0);assert.ok(analytics.exportCsv({from:'2026-11-12',to:'2026-11-12'}).includes("'=fórmula"));
  assert.throws(()=>analytics.dashboard({from:'2026-11-13',to:'2026-11-12'}),/início/);assert.throws(()=>analytics.dashboard({timezone:'Falso/Nenhum'}),/Fuso/);
 }finally{crm.close();}
});

test('conversão histórica e origem não mudam quando o negócio reabre após o período',()=>{
 const crm=openCrm(':memory:',{externalAutomations:true});
 try{
  const lead=crm.captureLead({channel:'whatsapp',address:'5511000000099@s.whatsapp.net',name:'Histórico',createdAt:'2026-11-01T12:00:00Z',traffic:{utm_source:'google',occurredAt:'2026-11-01T12:00:00Z'}});
  crm.setOutcome(lead.id,{outcome:'won',value:1000},{createdAt:'2026-11-01T14:00:00Z',userId:'alice',userName:'Alice'});
  crm.setOutcome(lead.id,{outcome:'open'},{createdAt:'2026-11-05T14:00:00Z',userId:'alice',userName:'Alice'});
  const data=createAnalytics({crm}).dashboard({from:'2026-11-01',to:'2026-11-02'});
  assert.equal(crm.get(lead.id).outcome,'open');assert.equal(data.summary.conversionRate,100);assert.equal(data.summary.cohortWon,1);assert.equal(data.sources[0].won,1);assert.equal(data.sources[0].value,1000);assert.equal(data.summary.open,0);
 }finally{crm.close();}
});
