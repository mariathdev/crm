import PDFDocument from 'pdfkit';
import svgToPdf from '@pdfmake/svg-to-pdfkit';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { stageDistribution,sourceDistribution } from '../../web/dashboard-distributions.js';

const assets=name=>fileURLToPath(new URL('../../web/brand/'+name,import.meta.url));
const reportLogo = readFileSync(assets('crm-logo.svg'), 'utf8');
const reportLogoWidth = 182;
const reportLogoViewBox = { width: 1280, height: 290 };
const colors={navy:'#0C1738',primary:'#2463F4',sky:'#A6D8FF',pale:'#D7E9FF',ink:'#263D60',muted:'#596B85',line:'#DCE5F2',surface:'#F5F8FE',green:'#21856B'};
const integer=new Intl.NumberFormat('pt-BR'),decimal=new Intl.NumberFormat('pt-BR',{maximumFractionDigits:1}),currency=new Intl.NumberFormat('pt-BR',{style:'currency',currency:'BRL'});
const maxRows=500;
const text=(value,max=180)=>String(value??'').replace(/[\x00-\x1f\x7f]/g,' ').replace(/\s+/g,' ').trim().slice(0,max);
const finite=value=>typeof value==='number'&&Number.isFinite(value);
const count=value=>finite(value)?integer.format(value):'Sem dados';
const percent=value=>finite(value)?decimal.format(value)+'%':'Sem dados';
const amount=value=>finite(value)?currency.format(value):'Sem dados';
function duration(value){if(!finite(value))return'Sem dados';if(value<60)return Math.round(value)+' s';if(value<3600)return decimal.format(value/60)+' min';if(value<86400)return decimal.format(value/3600)+' h';return decimal.format(value/86400)+' dias';}
function date(value,includeTime=false){const parsed=new Date(/^\d{4}-\d{2}-\d{2}$/.test(String(value))?value+'T12:00:00Z':value);return Number.isNaN(parsed.valueOf())?'Não informado':parsed.toLocaleString('pt-BR',{timeZone:'America/Sao_Paulo',day:'2-digit',month:'2-digit',year:'numeric',...(includeTime&&{hour:'2-digit',minute:'2-digit'})});}
function list(value){return Array.isArray(value)?value:[];}

/** Render only the already-authorized analytics snapshot; never queries leads or external services. */
export function renderDashboardPdf(snapshot={},options={}){
 return new Promise((resolve,reject)=>{
  const doc=new PDFDocument({size:'A4',margins:{top:42,left:42,right:42,bottom:58},bufferPages:true,compress:true,info:{Title:'Dashboard comercial · Follow Leadz CRM',Author:'Follow Leadz CRM',Subject:'Indicadores comerciais no escopo autorizado',Creator:'Follow Leadz CRM',CreationDate:new Date(options.generatedAt||Date.now())}});
  const chunks=[];doc.on('data',chunk=>chunks.push(chunk));doc.once('error',reject);doc.once('end',()=>resolve(Buffer.concat(chunks)));
  try{
   doc.registerFont('Noto',assets('noto-sans-regular.ttf'));doc.registerFont('NotoBold',assets('noto-sans-bold.ttf'));
   const width=doc.page.width-84,bottom=()=>doc.page.height-68;
   const font=(size=9,bold=false,color=colors.ink)=>doc.font(bold?'NotoBold':'Noto').fontSize(size).fillColor(color);
   let y=42;
   function page(){doc.addPage();font(9,true,colors.navy).text('Follow Leadz CRM  /  Dashboard comercial',42,35,{width});doc.moveTo(42,55).lineTo(42+width,55).strokeColor(colors.line).lineWidth(.6).stroke();y=72;}
   function ensure(height){if(y+height>bottom())page();}
   function paragraph(value,{size=9,bold=false,color=colors.muted,gap=7,width:lineWidth=width,x=42}={}){const safe=text(value,1800);font(size,bold,color);const height=doc.heightOfString(safe,{width:lineWidth,lineGap:2});ensure(height+gap);font(size,bold,color).text(safe,x,y,{width:lineWidth,lineGap:2});y+=height+gap;return height;}
   function section(title,subtitle,{table=true}={}){ensure(table?135:65);paragraph(title,{size:16,bold:true,color:colors.navy,gap:5});if(subtitle)paragraph(subtitle,{size:8.5,gap:14});}
   function table(headers,rows,widths){
    const headerHeight=28;
    function head(){ensure(headerHeight+20);doc.roundedRect(42,y,width,headerHeight,4).fill(colors.surface);let x=42;headers.forEach((label,i)=>{font(7.5,true,colors.muted).text(label,x+7,y+7,{width:widths[i]-14,height:18});x+=widths[i];});y+=headerHeight;}
    head();
    if(!rows.length){paragraph('Sem dados para este recorte.',{size:9,gap:17});return;}
    for(const raw of rows.slice(0,maxRows)){
     const row=raw.map(value=>text(value,240));let rowHeight=30;
     row.forEach((value,i)=>{font(8);rowHeight=Math.max(rowHeight,Math.min(54,doc.heightOfString(value,{width:widths[i]-14,lineGap:2})+14));});
     if(y+rowHeight>bottom()){page();head();}
     let x=42;row.forEach((value,i)=>{font(8,i===0,colors.ink).text(value,x+7,y+7,{width:widths[i]-14,height:rowHeight-12,lineGap:2,ellipsis:true});x+=widths[i];});
     y+=rowHeight;doc.moveTo(42,y).lineTo(42+width,y).lineWidth(.4).strokeColor(colors.line).stroke();
    }
    if(rows.length>maxRows)paragraph('Tabela limitada a '+integer.format(maxRows)+' de '+integer.format(rows.length)+' linhas. Use a exportação CSV para os registros detalhados.',{size:8,gap:12});
    y+=14;
   }
   function donut(distribution,x,top,boxWidth,title,subtitle){
    font(11,true,colors.navy).text(title,x,top,{width:boxWidth});font(7.5,false,colors.muted).text(subtitle,x,top+22,{width:boxWidth,height:33});
    const cx=x+boxWidth/2,cy=top+126,r=58,inner=40;
    if(!distribution.total){doc.circle(cx,cy,r).fill(colors.line);doc.circle(cx,cy,inner).fill('#FFFFFF');font(9,true,colors.muted).text('Sem dados',cx-r,cy-6,{width:r*2,align:'center'});return;}
    let angle=-Math.PI/2;
    for(const item of distribution.items){const end=angle+(item.value/distribution.total)*Math.PI*2,steps=Math.max(2,Math.ceil((end-angle)*30));doc.moveTo(cx,cy).lineTo(cx+Math.cos(angle)*r,cy+Math.sin(angle)*r);for(let i=1;i<=steps;i++){const at=angle+(end-angle)*i/steps;doc.lineTo(cx+Math.cos(at)*r,cy+Math.sin(at)*r);}doc.closePath().fill(item.color);angle=end;}
    doc.circle(cx,cy,inner).fill('#FFFFFF');font(20,true,colors.navy).text(integer.format(distribution.total),cx-r,cy-15,{width:r*2,align:'center'});font(7,false,colors.muted).text('leads',cx-r,cy+13,{width:r*2,align:'center'});
    let ly=top+197;for(const item of distribution.items){doc.roundedRect(x,ly+2,7,7,1).fill(item.color);font(7.7,false,colors.ink).text(text(item.label,70),x+13,ly,{width:boxWidth-73,height:14,ellipsis:true});font(7.7,true,colors.navy).text(decimal.format(item.percentage)+'%',x+boxWidth-55,ly,{width:55,align:'right'});ly+=18;}
   }

   doc.save().translate(42, 35).scale(reportLogoWidth / reportLogoViewBox.width);
   svgToPdf(doc, reportLogo, 0, 0, { ...reportLogoViewBox, assumePt: true });
   doc.restore();
   font(8,true,colors.primary).text('RELATÓRIO COMERCIAL',42+width-170,43,{width:170,align:'right'});font(7.5,false,colors.muted).text('Gerado em '+date(options.generatedAt||Date.now(),true)+' · Brasília',42+width-210,58,{width:210,align:'right'});
   y=100;paragraph('Uma visão clara do seu crescimento.',{size:23,bold:true,color:colors.navy,gap:8});paragraph(options.workspaceName||'Conta de trabalho',{size:10,bold:true,color:colors.muted,gap:15});
   const filters=options.filters||{},range=snapshot.range||{},pipeline=list(snapshot.pipelines).find(item=>item.id===snapshot.pipelineId);
   const details=[['Período',date(range.from||filters.from)+' a '+date(range.to||filters.to)],['Funil',pipeline?.name||filters.pipelineName||(snapshot.pipelineId==='all'?'Todos os funis':snapshot.pipelineId||filters.pipelineId||'Funil comercial')],['WhatsApp',filters.channelName||filters.channelId||'Todos os números'],['Atendente',filters.userName||filters.userId||'Todos os atendentes liberados'],['Atribuição',((snapshot.traffic?.attribution||filters.attribution)==='last'?'Último':'Primeiro')+' toque'],['Acesso',snapshot.accessScope==='personal'?'Indicadores pessoais':'Dados liberados ao usuário que exportou']];
   const filterTop=y,filterHeight=74;doc.roundedRect(42,filterTop,width,filterHeight,7).fill(colors.surface);details.forEach(([name,value],index)=>{const col=index%2,row=Math.floor(index/2),x=53+col*width/2,yy=filterTop+10+row*20;font(7.3,true,colors.muted).text(name.toUpperCase(),x,yy,{width:66});font(8,false,colors.ink).text(text(value,110),x+68,yy-1,{width:width/2-90,height:16,ellipsis:true});});y+=filterHeight+20;
   const summary=snapshot.summary||{},kpis=[['Leads recebidos',count(summary.leadsReceived),'Novos contatos no período'],['Ganhos registrados',count(summary.won),'Eventos de ganho no período'],['Conversão da entrada',percent(summary.conversionRate),'Ganhos entre os novos leads'],['Primeira resposta',duration(summary.firstResponseSeconds),count(summary.firstResponseSamples)+' amostras humanas'],['Resposta humana',duration(summary.averageResponseSeconds),count(summary.responseSamples)+' respostas observadas'],['Tempo em atendimento',duration(summary.handleSeconds),Number.isInteger(summary.handlingSamples)?count(summary.handlingSamples)+' sessões registradas':'Inclui pausas registradas']];
   const gap=10,kpiWidth=(width-gap*2)/3,kpiHeight=78,kpiTop=y;kpis.forEach(([label,value,note],index)=>{const x=42+(index%3)*(kpiWidth+gap),yy=kpiTop+Math.floor(index/3)*(kpiHeight+gap);doc.roundedRect(x,yy,kpiWidth,kpiHeight,6).lineWidth(.5).strokeColor(colors.line).stroke();font(8,false,colors.muted).text(label,x+11,yy+10,{width:kpiWidth-22});font(value.length>13?14:20,true,colors.navy).text(value,x+11,yy+27,{width:kpiWidth-22});font(6.8,false,colors.muted).text(note,x+11,yy+58,{width:kpiWidth-22,height:15});});y+=kpiHeight*2+gap+24;
   ensure(310);const chartsTop=y;donut(stageDistribution(snapshot),42,chartsTop,(width-24)/2,'Distribuição atual por etapa','Base: estoque atual do funil; pode incluir leads de antes do período.');donut(sourceDistribution(snapshot),42+(width+24)/2,chartsTop,(width-24)/2,'Origem dos leads recebidos','Base: novos leads no período, pelo modelo de atribuição selecionado.');y+=310;

   page();section('Etapas e movimentos do funil','Estoque atual, entradas e resultados observados são medidas distintas. Pendente não significa perdido.');
   table(['Etapa','Estoque atual','Entraram','Avançaram','Avanço','Perda'],list(snapshot.funnel).map(row=>[row.name||row.id,count(row.current),count(row.entered),count(row.progressed),percent(row.conversionRate),percent(row.dropoffRate)]),[169,65,64,68,72,73]);
   section(snapshot.accessScope==='personal'?'Seu atendimento em números':'Desempenho dos atendentes','Somente atividade humana identificada e liberada ao seu acesso. Tempos corridos podem incluir pausas.');
   table(['Atendente','Conversas','Mensagens','1ª resposta','Resposta média','Ganhos'],list(snapshot.attendants).map(row=>[row.name||'Sem identificação',count(row.conversations),count(row.humanMessages),duration(row.firstResponseSeconds),duration(row.averageResponseSeconds),count(row.won)]),[155,62,70,76,85,63]);
   section('Origem, campanha e resultado','Atribuição da coorte de leads recebidos no período. Valores comerciais não representam gastos ou ROAS da mídia.');
   table(['Origem / mídia','Campanha','Leads','Ganhos','Conversão','Valor ganho'],list(snapshot.sources).map(row=>[[row.source||'Sem atribuição',row.medium].filter(Boolean).join(' / '),row.campaign||'Sem campanha',count(row.leads),count(row.won),percent(row.conversionRate),amount(row.value)]),[126,137,48,48,68,84]);
   section('Como interpretar este relatório','As mesmas definições e permissões do dashboard se aplicam à exportação.',{table:false});
   const notes=[...new Set(list(snapshot.quality?.notes).filter(value=>typeof value==='string'))];
   if(range.timezone&&range.timezone!=='America/Sao_Paulo')notes.unshift('Fuso usado no período dos indicadores: '+text(range.timezone,80)+'. A hora de geração do relatório é apresentada em Brasília.');
   if(snapshot.quality?.legacyEstimated)notes.unshift(integer.format(snapshot.quality.legacyEstimated)+' leads têm data reconstruída a partir do histórico disponível.');
   if(!notes.length)notes.push('Métricas dependem do histórico registrado. Ausência de amostra é apresentada como “Sem dados”, sem inventar tempos de resposta.');
   for(const note of notes)paragraph('• '+note,{size:8,gap:8});
   paragraph('Resumo gerado com os filtros e o acesso atuais. Os gráficos de participação usam as contagens completas do snapshot; as tabelas imprimem até '+integer.format(maxRows)+' linhas por seção. O relatório não contém o histórico das conversas ou uma lista de dados pessoais dos leads.',{size:7.5,gap:0});

   const rangePages=doc.bufferedPageRange();for(let pageIndex=rangePages.start;pageIndex<rangePages.start+rangePages.count;pageIndex++){doc.switchToPage(pageIndex);const oldBottom=doc.page.margins.bottom;doc.page.margins.bottom=0;doc.moveTo(42,doc.page.height-42).lineTo(42+width,doc.page.height-42).strokeColor(colors.line).lineWidth(.5).stroke();font(7,false,colors.muted).text('Follow Leadz CRM · Relatório no escopo autorizado',42,doc.page.height-31,{width:width-70});font(7,false,colors.muted).text((pageIndex+1)+' / '+rangePages.count,42+width-60,doc.page.height-31,{width:60,align:'right'});doc.page.margins.bottom=oldBottom;}
   doc.end();
  }catch(error){doc.destroy(error);reject(error);}
 });
}
