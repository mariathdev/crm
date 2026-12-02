import test from 'node:test';
import assert from 'node:assert/strict';
import { getDocument, OPS } from 'pdfjs-dist/legacy/build/pdf.mjs';
import { renderDashboardPdf } from '../../src/dashboard/pdf.js';

async function readPdf(bytes){const task=getDocument({data:new Uint8Array(bytes),useSystemFonts:false,disableFontFace:true}),document=await task.promise;const pages=[];try{for(let index=1;index<=document.numPages;index++){const page=await document.getPage(index),content=await page.getTextContent();pages.push(content.items.map(item=>item.str).join(' '));}return {pages,text:pages.join('\n'),count:document.numPages};}finally{await task.destroy();}}
function snapshot(){return{pipelineId:'default',pipelines:[{id:'default',name:'Funil de negócios'}],range:{from:'2026-11-01',to:'2026-11-17'},summary:{leadsReceived:3,won:2,conversionRate:66.67,firstResponseSeconds:91,firstResponseSamples:3,averageResponseSeconds:43,responseSamples:10,handleSeconds:4200},funnel:[{id:'novo',name:'Novo lead',current:1,entered:3,progressed:2,conversionRate:66.67,dropoffRate:0},{id:'proposta',name:'Proposta',current:1,entered:2,progressed:1,conversionRate:50,dropoffRate:0},{id:'ganho',name:'Ganho',current:1,entered:1,progressed:0,conversionRate:100,dropoffRate:0}],sources:[{source:'Google',medium:'cpc',campaign:'Prospecção B2B',leads:1,won:1,value:1234.56,conversionRate:100},{source:'Meta',medium:'social',campaign:'Campanha Ágil',leads:1,won:0,value:0,conversionRate:0},{source:'Sem atribuição',medium:'',campaign:'',leads:1,won:1,value:50,conversionRate:100}],attendants:[{name:'Flávio Guimarães',conversations:3,humanMessages:10,firstResponseSeconds:91,averageResponseSeconds:43,won:2}],traffic:{attribution:'last'},quality:{notes:['Tempos corridos entre respostas humanas identificadas.','Pendentes não são perdas.']},leads:[{name:'Do not export lead name',email:'private-client@example.test',address:'5511999988888@s.whatsapp.net'}]};}

test('PDF contains authorized aggregates, Portuguese text, filters and percentages without embedding individual lead data',async()=>{
 const bytes=await renderDashboardPdf(snapshot(),{workspaceName:'Operação São Paulo',generatedAt:'2026-11-17T14:00:00Z',filters:{channelName:'Vendas B2B',userName:'Flávio Guimarães'}});
 assert.equal(bytes.subarray(0,5).toString(),'%PDF-');const result=await readPdf(bytes);assert.equal(result.count,2);
 for(const label of ['Operação São Paulo','Funil de negócios','Vendas B2B','Flávio Guimarães','Último toque','01/11/2026 a 17/11/2026','11:00','Distribuição atual por etapa','Origem dos leads recebidos','33,4%','33,3%','R$ 1.234,56','Prospecção B2B','Campanha Ágil','Pendentes não são perdas.'])assert.ok(result.text.includes(label),label);
 for(const privateValue of ['Do not export lead name','private-client@example.test','5511999988888'])assert.equal(result.text.includes(privateValue),false);
 assert.equal(result.pages[0].includes('Distribuição atual por etapa'),true,'the summary page includes its vector charts');assert.equal(result.pages[1].includes('Etapas e movimentos do funil'),true);
 assert.equal(/\/(?:JavaScript|JS|Launch|OpenAction)\b/.test(bytes.toString('latin1')),false);
});

test('empty and unavailable measurements remain explicit in a valid PDF',async()=>{
 const bytes=await renderDashboardPdf({summary:{leadsReceived:0,won:0,conversionRate:null,firstResponseSeconds:null,averageResponseSeconds:NaN,handleSeconds:0},funnel:[],sources:[],attendants:[],accessScope:'personal'},{generatedAt:'2026-11-17T14:00:00Z'}),result=await readPdf(bytes);
 assert.ok(result.text.includes('Sem dados'));assert.ok(result.text.includes('Indicadores pessoais'));assert.ok(result.text.includes('Seu atendimento em números'));assert.equal(/\bNaN\b|\bInfinity\b|undefined/.test(result.text),false);assert.equal(result.count,2);
});

test('long authorized tables paginate with repeated headers and retain their final rows',async()=>{
 const data=snapshot();data.attendants=Array.from({length:115},(_,index)=>({name:'Consultora '+String(index+1).padStart(3,'0')+' · São José dos Campos',conversations:index,humanMessages:index*3,firstResponseSeconds:60+index,averageResponseSeconds:40,won:0}));data.sources=Array.from({length:95},(_,index)=>({source:'Origem '+index,medium:'cpc',campaign:'Campanha '+String(index+1).padStart(3,'0')+' de expansão comercial por região e segmento',leads:1,won:0,value:0,conversionRate:0}));
 const result=await readPdf(await renderDashboardPdf(data,{workspaceName:'Empresa autorizada',generatedAt:'2026-11-17T14:00:00Z'}));
 assert.ok(result.count>=10);assert.ok(result.text.includes('Consultora 115'));assert.ok(result.text.includes('Campanha 095'));assert.equal(result.pages.filter(page=>page.includes('Atendente')&&page.includes('Conversas')&&page.includes('Mensagens')).length>=3,true);assert.ok(result.text.includes(result.count+' / '+result.count));
});


test('the printable signature uses only paths and the official gradient fills', async () => {
 const bytes = await renderDashboardPdf(snapshot());
 const objects = bytes.toString('latin1');
 assert.doesNotMatch(objects, /\/Subtype\s*\/Image\b/);
 assert.ok((objects.match(/\/ShadingType 2\b/g) ?? []).length >= 2);
 const task = getDocument({ data: new Uint8Array(bytes) });
 try {
  const document = await task.promise;
  const first = await document.getPage(1);
  const operators = await first.getOperatorList();
  const transforms = operators.argsArray.filter((args, i) => operators.fnArray[i] === OPS.transform);
  const signature = transforms.find(([a, b, c, d, x, y]) => a === 1 && b === 0 && c === 0 && d === 1 && x === 42 && y === 35);
  const scale = transforms[transforms.indexOf(signature) + 1];
  assert.ok(signature, 'the signature is aligned in the report header');
  assert.ok(Math.abs(1280 * scale[0] - 182) < 0.01 && scale[0] === scale[3], 'the SVG is drawn at a uniform 182 pt width');
 } finally {
  await task.destroy();
 }
});
