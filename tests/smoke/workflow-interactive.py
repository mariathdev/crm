#!/usr/bin/env python3
"""Browser + actual workflow-engine checks for the interactive test environment.

Run from the project root: python tests/smoke/workflow-interactive.py
Uses a temporary local HTTP harness, real production workflow/test-session modules,
and scripted AI replies. Never calls a model, WhatsApp or an external application.
"""
import json
import os
from pathlib import Path
import subprocess
import tempfile
import time
from urllib.request import urlopen
from playwright.sync_api import sync_playwright,expect

ROOT=Path(__file__).resolve().parents[2]
checks=[]
def check(label,value=True):
 if not value:raise AssertionError(label)
 checks.append(label);print(f'{len(checks):02d}. {label}',flush=True)
source=r'''
import {createServer} from 'node:http';
import {readFileSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {createWorkflowEngine} from './src/workflow/index.js';
import {createWorkflowTestSessions} from './src/workflow/trial-sessions.js';
const dir=process.env.WFI_DATA,owner={id:'fixture-owner'},events=[];
let agent={id:'fixture-agent',name:'Agente QA',enabled:false,provider:'openai',model:'fixture-model',training:{success:'O cliente confirmou o serviço desejado.',loss:'O cliente recusou claramente o serviço.'},responseDelaySeconds:5,handoffMessage:'Vou transferir você para uma pessoa da equipe.'};
const graph={start:'welcome',nodes:[
{id:'welcome',type:'message',title:'Dar boas-vindas',body:'Olá! Vamos conhecer sua necessidade.',next:'question',x:330,y:80},
{id:'question',type:'choice',title:'Escolher atendimento',body:'Quer conhecer o serviço ou falar com uma pessoa?',options:[{id:'services',label:'Conhecer o serviço',value:'servico',next:'ai'},{id:'human',label:'Falar com uma pessoa',value:'humano',next:'handoff'}],x:630,y:80},
{id:'ai',type:'ai',title:'Qualificar com IA',agentId:agent.id,next:'outcome',x:930,y:80},
{id:'outcome',type:'condition',title:'Verificar conclusão',field:'field:ai_outcome',operator:'equals',value:'success',yes:'delay',no:'handoff-result',x:1230,y:80},
{id:'delay',type:'delay',title:'Aguardar retorno',seconds:90,next:'tag',x:1530,y:80},
{id:'tag',type:'tag',title:'Marcar qualificado',action:'add',label:'Qualificado',next:'stage',x:1830,y:80},
{id:'stage',type:'stage',title:'Mover oportunidade',stageId:'qualificacao',next:'http',x:2130,y:80},
{id:'http',type:'http',title:'Integrar proposta',url:'https://example.com/action',method:'POST',headers:{Authorization:'Bearer fixture-secret-never-display'},body:'{}',next:'media',error:'httpfail',x:2430,y:80},
{id:'media',type:'media',title:'Enviar imagem',quickId:88,body:'Conheça nossa solução.',next:'success',x:2730,y:80},
{id:'success',type:'message',title:'Confirmar sucesso',body:'Sucesso confirmado. Próximos passos preparados.',next:'stop',x:3030,y:80},
{id:'handoff-result',type:'condition',title:'Verificar transferência',field:'field:ai_outcome',operator:'equals',value:'handoff',yes:'human-wait',no:'lost',x:1230,y:650},
{id:'human-wait',type:'delay',title:'Preparar retorno humano',seconds:30,next:'human-choice',x:1530,y:650},
{id:'human-choice',type:'choice',title:'Escolher retorno humano',body:'Qual período prefere para nossa equipe retornar?',options:[{label:'Manhã',next:'human-done'}],x:1830,y:650},
{id:'human-done',type:'message',title:'Confirmar retorno humano',body:'Retorno da equipe registrado para a manhã.',next:'stop',x:2130,y:650},
{id:'lost',type:'message',title:'Encerrar sem interesse',body:'Entendi. Seu atendimento foi encerrado sem interesse.',next:'stop',x:1530,y:370},
{id:'httpfail',type:'message',title:'Avisar falha da integração',body:'Não foi possível preparar a proposta neste teste.',next:'stop',x:2730,y:370},
{id:'handoff',type:'handoff',title:'Atendimento humano',message:'Vou transferir você para uma pessoa da equipe.',x:930,y:370},
{id:'stop',type:'stop',title:'Encerrar jornada',x:3330,y:80}
]};
const catalog=createWorkflowEngine({directory:join(dir,'catalog'),getLead:()=>null,send:async()=>{},account:()=> 'demo'});
const flow=catalog.create({name:'Qualificação interativa QA',enabled:false,trigger:{type:'manual'},graph});
const asset={id:88,title:'Imagem de apresentação',body:'Conheça nossa solução.',audio_id:44,attachment:{id:44,kind:'image',mime:'image/png',name:'apresentacao.png'}};
let providerCalls=0;
const aiPlatform={getAgent:id=>id===agent.id?agent:null,provider:()=>({configured:false}),respond:async()=>{providerCalls++;throw new Error('Live model calls are disabled in this harness');}};
const service=createWorkflowTestSessions({directory:join(dir,'tests'),workspaceId:'fixture',workflows:catalog,aiPlatform,crm:{quickReplies:()=>[asset]}});
const publicRoot=resolve('web'),types={'.js':'text/javascript','.css':'text/css','.svg':'image/svg+xml','.woff':'font/woff','.woff2':'font/woff2'};
const html=`<!doctype html><html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/style.css"><link rel="stylesheet" href="/workflows.css"><link rel="stylesheet" href="/agents.css"><link rel="stylesheet" href="/brand-system.css"><style>body{display:block;margin:0;padding:18px}.workspace{padding:0}</style><script>window.crmAccess={can:()=>true};</script><script type="module" src="/workflows.js"></script><script type="module" src="/agents.js"></script></head><body><main class="workspace"></main></body></html>`;
const server=createServer(async(req,res)=>{const url=new URL(req.url,'http://localhost'),path=url.pathname;function reply(value,status=200){res.writeHead(status,{'Content-Type':'application/json'});res.end(JSON.stringify(value));}try{let raw='';for await(const chunk of req)raw+=chunk;const body=raw?JSON.parse(raw):{};
 if(path==='/api/workflows')return reply(catalog.list());if(path==='/api/ai/agents')return reply([agent]);if(path==='/api/ai/providers')return reply([{id:'openai',name:'OpenAI',configured:false,validationStatus:'missing',models:[{id:'fixture-model',name:'Modelo de teste',tier:'balanced'}]}]);if(path==='/api/ai/actions')return reply([]);if(path==='/api/ai/agents/'+agent.id){if(req.method==='PATCH')agent={...agent,...body};return reply(agent);}if(path.startsWith('/api/ai/agents/'+agent.id+'/'))return reply([]);if(path==='/api/quick-replies')return reply([asset]);if(path==='/api/board')return reply({leads:[],stages:[['novo','Novo lead'],['qualificacao','Qualificação']],pipelines:[{id:'default',name:'Comercial',isDefault:true,stages:[['novo','Novo lead'],['qualificacao','Qualificação']]}]});if(path==='/api/pipelines')return reply({pipelines:[{id:'default',name:'Comercial',isDefault:true,stages:[['novo','Novo lead'],['qualificacao','Qualificação']]}]});if(path==='/api/fixture-info')return reply({providerCalls,events});
 if(path==='/api/workflows/'+flow.id)return reply(catalog.get(flow.id));if(path==='/api/workflows/'+flow.id+'/test')return reply(catalog.simulate(flow.id,body));
 if(path==='/api/workflow-test-sessions'&&req.method==='POST'){const value=await service.create(body,owner);events.push({type:'created',id:value.id});return reply({session:value},201);}const found=/^\/api\/workflow-test-sessions\/([^/]+)(?:\/(messages|advance))?$/.exec(path);if(found){const[id,action]=found.slice(1);if(req.method==='DELETE'){events.push({type:'removed',id});return reply(service.remove(id,owner));}if(action==='messages'){events.push({type:'message',id,eventId:body.eventId,message:body.message});return reply({session:await service.send(id,body,owner)});}if(action==='advance')return reply({session:await service.advance(id,body,owner)});return reply({session:service.get(id,owner)});}
 if(path==='/api/media/44'){res.writeHead(200,{'Content-Type':'image/png'});return res.end(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jFzQAAAAASUVORK5CYII=','base64'));}
 if(path==='/'){res.writeHead(200,{'Content-Type':'text/html'});return res.end(html);}const file=resolve(publicRoot,'.'+path);if(!file.startsWith(publicRoot+'/'))return reply({},404);const bytes=readFileSync(file),ext=file.slice(file.lastIndexOf('.'));res.writeHead(200,{'Content-Type':types[ext]||'application/octet-stream'});res.end(bytes);
 }catch(error){reply({error:error.message},error.status||500);}});
server.listen(0,'127.0.0.1',()=>console.log(JSON.stringify({port:server.address().port})));
for(const signal of['SIGTERM','SIGINT'])process.on(signal,()=>{service.close();catalog.close();server.close(()=>process.exit(0));});
'''
with tempfile.TemporaryDirectory(prefix='follow-workflow-interactive-') as temporary:
 os.chmod(temporary,0o700)
 server=subprocess.Popen(['node','--input-type=module','-e',source],cwd=ROOT,env={**os.environ,'WFI_DATA':temporary},stdout=subprocess.PIPE,stderr=subprocess.PIPE,text=True)
 try:
  raw=server.stdout.readline()
  if not raw:raise RuntimeError(server.stderr.read())
  base='http://127.0.0.1:'+str(json.loads(raw)['port'])
  with sync_playwright() as p:
   browser=p.chromium.launch(executable_path='/usr/bin/chromium',headless=True,args=['--no-sandbox']);page=browser.new_page(viewport={'width':1512,'height':982});errors=[];page.on('pageerror',lambda error:errors.append(str(error)))
   page.goto(base);page.wait_for_function('typeof window.openWorkflowStudio==="function"');page.evaluate('window.openWorkflowStudio()');page.locator('.wf-flow-name').click();page.get_by_role('button',name='Testar',exact=True).click();dialog=page.locator('.wf-interactive-dialog');expect(dialog).to_be_visible();expect(dialog.get_by_label('Modo de IA no teste')).to_have_value('real');check('Primary Testar opens a persistent conversational environment and labels real AI token use')
   dialog.get_by_label('Modo de IA no teste').select_option('scripted');dialog.get_by_role('button',name='Iniciar teste interativo',exact=True).click();expect(dialog.locator('.wfi-choices')).to_contain_text('Conhecer o serviço');check('The actual workflow engine sends the welcome and waits for a customer choice')
   dialog.locator('.wfi-choices').get_by_role('button',name='Conhecer o serviço',exact=True).click();expect(dialog.locator('.wfi-state-bar')).to_contain_text('Qualificar com IA');expect(dialog.get_by_role('button',name='Avançar até a próxima etapa',exact=True)).to_be_visible();check('Choosing a reply continues the same execution and honors the configured AI silence timer')
   dialog.get_by_role('button',name='Avançar até a próxima etapa',exact=True).click();expect(dialog.locator('.wfi-transcript')).to_contain_text('Vamos continuar.');expect(dialog.locator('.wfi-state-bar')).to_contain_text('Aguardando a próxima mensagem');check('An ordinary AI reply keeps the flow in the AI node')
   dialog.locator('#wfi-message').fill('Ainda tenho uma dúvida');dialog.get_by_role('button',name='Enviar mensagem',exact=True).click();expect(dialog.locator('.wfi-transcript')).to_contain_text('Ainda tenho uma dúvida');dialog.get_by_role('button',name='Avançar até a próxima etapa',exact=True).click();expect(dialog.locator('.wfi-state-bar')).to_contain_text('Qualificar com IA');check('Multiple customer turns remain in the same agent without advancing downstream actions');Path('/tmp/follow-workflow-interactive-qa').mkdir(exist_ok=True);page.screenshot(path='/tmp/follow-workflow-interactive-qa/interactive-desktop.png')
   dialog.locator('.wfi-scripted > summary').click();dialog.locator('#wfi-scripted-reply').fill('Serviço confirmado. Vou preparar os próximos passos.');dialog.locator('#wfi-scripted-status').select_option('success');dialog.locator('#wfi-scripted-reason').fill('O cliente confirmou o serviço desejado.');dialog.locator('#wfi-message').fill('Confirmo o serviço');dialog.get_by_role('button',name='Enviar mensagem',exact=True).click();dialog.get_by_role('button',name='Avançar até a próxima etapa',exact=True).click();expect(dialog.locator('.wfi-state-bar')).to_contain_text('Aguardando temporizador');check('Configured success with a completion reason releases the next workflow step')
   dialog.get_by_role('button',name='Avançar até a próxima etapa',exact=True).click();expect(dialog.locator('.wfi-transcript')).to_contain_text('Sucesso confirmado.');expect(dialog.locator('.wfi-lead-state')).to_contain_text('Qualificado');expect(dialog.locator('.wfi-lead-state')).to_contain_text('Qualificação');expect(dialog.locator('.wfi-transcript img')).to_have_count(1);expect(dialog.locator('.wfi-log-list')).to_contain_text('Resposta HTTP 200');check('Timers, tags, pipeline stage, HTTP result and image media execute inside the isolated test')
   expect(dialog.locator('#wfi-message')).to_be_disabled();check('Completed executions stop accepting messages and keep their transcript for inspection')
   dialog.get_by_role('button',name='Reiniciar conversa',exact=True).click();expect(dialog.locator('.wfi-choices')).to_contain_text('Falar com uma pessoa');dialog.locator('.wfi-choices').get_by_role('button',name='Falar com uma pessoa',exact=True).click();expect(dialog.locator('.wfi-transcript')).to_contain_text('Vou transferir você');expect(dialog.locator('.wfi-state-bar')).to_contain_text('Atendimento humano');check('Restart creates a new conversation and human handoff sends its notice before stopping')
   dialog.locator('.wfi-scripted > summary').click();dialog.locator('#wfi-scripted-status').select_option('lost');dialog.locator('#wfi-scripted-reply').fill('Entendi que não há interesse.');dialog.locator('#wfi-scripted-reason').fill('O cliente recusou claramente o serviço.');dialog.get_by_role('button',name='Reiniciar conversa',exact=True).click();dialog.locator('.wfi-choices').get_by_role('button',name='Conhecer o serviço',exact=True).click();dialog.get_by_role('button',name='Avançar até a próxima etapa',exact=True).click();expect(dialog.locator('.wfi-transcript')).to_contain_text('encerrado sem interesse');expect(dialog.locator('.wfi-state-bar')).to_contain_text('Fluxo concluído');check('A configured loss follows the downstream loss condition instead of the success branch')
   dialog.locator('.wfi-scripted > summary').click();dialog.locator('#wfi-scripted-status').select_option('continue');dialog.locator('#wfi-scripted-reply').fill('Me conte sua necessidade.');dialog.get_by_role('button',name='Reiniciar conversa',exact=True).click();dialog.locator('.wfi-choices').get_by_role('button',name='Conhecer o serviço',exact=True).click();dialog.get_by_role('button',name='Avançar até a próxima etapa',exact=True).click();dialog.locator('#wfi-message').fill('Quero falar com uma pessoa da equipe');dialog.get_by_role('button',name='Enviar mensagem',exact=True).click();expect(dialog.locator('.wfi-transcript')).to_contain_text('Vou transferir você');expect(dialog.locator('.wfi-state-bar')).to_contain_text('Atendimento humano');expect(dialog.locator('.wfi-state-bar')).to_contain_text('Aguardando temporizador');expect(dialog.get_by_role('button',name='Avançar até a próxima etapa',exact=True)).to_be_enabled();check('An AI human transfer delivers its notice and continues into a connected timer');dialog.get_by_role('button',name='Avançar até a próxima etapa',exact=True).click();expect(dialog.locator('.wfi-transcript')).to_contain_text('Qual período prefere');expect(dialog.locator('#wfi-message')).to_be_enabled();page.screenshot(path='/tmp/follow-workflow-interactive-qa/handoff-continuation-desktop.png');dialog.locator('.wfi-choices').get_by_role('button',name='Manhã',exact=True).click();expect(dialog.locator('.wfi-transcript')).to_contain_text('Retorno da equipe registrado para a manhã.');expect(dialog.locator('.wfi-state-bar')).to_contain_text('Fluxo concluído');check('The tester keeps its composer active after handoff and completes the downstream customer choice')
   dialog.locator('.wfi-setup > summary').click();dialog.get_by_label('Modo de IA no teste').select_option('real');dialog.get_by_role('button',name='Reiniciar conversa',exact=True).click();expect(dialog.locator('.wfi-status')).to_contain_text('credencial');expect(dialog.locator('#wfi-initial-message')).to_have_value('Olá! Quero saber mais.');expect(dialog.locator('.wfi-layout')).not_to_be_visible();check('Real mode reports an unconfigured provider honestly and preserves the editable test inputs')
   dialog.get_by_label('Modo de IA no teste').select_option('scripted');dialog.get_by_role('button',name='Iniciar teste interativo',exact=True).click();expect(dialog.locator('.wfi-choices')).to_contain_text('Conhecer o serviço')
   page.set_viewport_size({'width':390,'height':844});expect(dialog).to_be_visible();check('Interactive dialog and chat remain within a 390px viewport',page.evaluate('document.documentElement.scrollWidth<=innerWidth') and dialog.bounding_box()['width']<=390)
   shots=Path('/tmp/follow-workflow-interactive-qa');shots.mkdir(exist_ok=True);page.screenshot(path=str(shots/'interactive-mobile.png'))
   page.keyboard.press('Escape');expect(dialog).not_to_be_visible();info=page.request.get(base+'/api/fixture-info').json();check('Closing and restarting remove their sandbox sessions',len([event for event in info['events'] if event['type']=='removed'])>=1);check('Scripted tests made no real provider calls',info['providerCalls']==0)
   page.set_viewport_size({'width':1512,'height':982});page.evaluate('window.openAgentStudio()');expect(page.locator('#agent-config-form')).to_be_visible();page.locator('#agent-tab-behavior').click();page.locator('#agent-success').fill('O cliente confirmou os dados da proposta.');page.locator('#agent-loss').fill('O cliente recusou a proposta claramente.');page.get_by_role('button',name='Salvar agente',exact=True).click();expect(page.locator('#agents-feedback')).to_contain_text('Agente salvo');saved=page.request.get(base+'/api/ai/agents/fixture-agent').json();check('Agent success and loss criteria survive the complete UI save request',saved['training']['success']=='O cliente confirmou os dados da proposta.' and saved['training']['loss']=='O cliente recusou a proposta claramente.');page.reload();page.wait_for_function('typeof window.openAgentStudio==="function"');page.evaluate('window.openAgentStudio()');page.locator('#agent-tab-behavior').click();expect(page.locator('#agent-success')).to_have_value('O cliente confirmou os dados da proposta.');expect(page.locator('#agent-loss')).to_have_value('O cliente recusou a proposta claramente.');check('Reloading the agent preserves both configured completion conditions')
   check('No browser JavaScript error occurred',not errors);browser.close()
 finally:
  server.terminate()
  try:server.wait(timeout=8)
  except subprocess.TimeoutExpired:server.kill();server.wait()
print(json.dumps({'passed':len(checks),'pageErrors':errors,'liveExternalRequests':False}))
