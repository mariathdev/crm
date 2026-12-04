#!/usr/bin/env python3
"""Full CRM 1.6 local integration QA with actual server, sessions, routes and browser.

Uses a temporary Node loader to inject the OAuth fixture transport into the actual
server runtime and block external requests. All credentials, messages and provider
results are test fixtures.
Run: python tests/smoke/integration.py [--chromium PATH] [--screenshots PATH]
Set --chromium to use an installed executable. Otherwise use Chromium on PATH or
the browser installed by python -m playwright install chromium.
"""
import csv
import argparse
from contextlib import ExitStack
from datetime import datetime, timedelta
from http.client import HTTPConnection
import json
import os
from pathlib import Path
import re
import secrets
import shutil
import socket
import subprocess
import tempfile
import time
from urllib.parse import parse_qs,urlparse
from urllib.error import URLError
from urllib.request import ProxyHandler, build_opener
from playwright.sync_api import sync_playwright,expect

ROOT=Path(__file__).resolve().parents[2]
OWNER='owner@example.test'
ENCODING='utf-8'
REQUEST_TIMEOUT=25000
parser=argparse.ArgumentParser(description=__doc__)
parser.add_argument('--chromium',default=shutil.which('chromium'))
parser.add_argument('--screenshots',type=Path,help='Save screenshots and the failure log to PATH')
args=parser.parse_args()
checks=[];private=[];errors=[];remote=[]
def scrub(value):
 text=str(value)
 for secret in private:
  if secret:text=text.replace(secret,'[redacted]')
 text=re.sub(r'(#setup=)[A-Za-z0-9_-]+',r'\1[redacted]',text)
 return re.sub(r'(?:state=|ticket=)[A-Za-z0-9_%.-]+',r'[redacted-oauth]',text)
def screenshot(page,name,**options):
 if args.screenshots is not None:
  page.screenshot(path=str(args.screenshots/name),**options)
def check(name,condition=True):
 if not condition:raise AssertionError(name)
 checks.append(name);print(f'{len(checks):02d}. {name}',flush=True)
def get(ctx,path,**options):
 if not path.startswith('/') or path.startswith('//'):
  raise ValueError('QA requests require a path on the local CRM')
 return ctx.request.get(BASE+path,timeout=REQUEST_TIMEOUT,max_redirects=0,**options)
def api(ctx,path,method='GET',data=None,expected=200):
 response=ctx.request.fetch(BASE+'/api'+path,method=method,data=data,timeout=REQUEST_TIMEOUT,max_redirects=0)
 allowed=[expected] if isinstance(expected,int) else expected
 if response.status not in allowed:raise AssertionError(f'{method} {scrub(path)} expected {allowed}, got {response.status}: {scrub(response.text())}')
 return response.json()
def local_context(browser):
 ctx=browser.new_context(viewport={'width':1512,'height':982},service_workers='block')
 def route_request(route):
  url=urlparse(route.request.url)
  if url.scheme=='http' and url.netloc==urlparse(BASE).netloc:
   route.continue_()
  else:
   remote.append(url.hostname)
   route.abort()
 ctx.route('**/*',route_request)
 ctx.on('weberror',lambda error:errors.append(scrub(error.error)))
 ctx.set_default_timeout(REQUEST_TIMEOUT)
 return ctx
def login(browser,email,password):
 ctx=local_context(browser)
 api(ctx,'/auth/login','POST',{'email':email,'password':password});return ctx

def context_cookie(context):
 return '; '.join(f"{item['name']}={item['value']}" for item in context.cookies(BASE))

def wait_for_request_body(connection):
 ready=b''
 while not ready.endswith(b'\r\n\r\n'):
  chunk=connection.sock.recv(64)
  if not chunk:raise RuntimeError('The server closed the connection before accepting the request body')
  ready+=chunk
 if ready!=b'HTTP/1.1 100 Continue\r\n\r\n':raise RuntimeError('The server did not accept the request body')

def check_live_authorization(browser,owner,manager,password):
 member=api(manager,'/auth/me')['user']
 api(owner,f"/team/{member['id']}",'PATCH',{'permissions':[*member['permissions'],'channels.manage']})
 payload=json.dumps({'name':'Canal revogado durante a requisição'}).encode(ENCODING)
 request=HTTPConnection('127.0.0.1',port,timeout=5)
 try:
  request.putrequest('POST','/api/channels')
  for key,value in {'Cookie':context_cookie(manager),'Content-Type':'application/json',
                    'Content-Length':str(len(payload)),'Expect':'100-continue'}.items():
   request.putheader(key,value)
  request.endheaders()
  wait_for_request_body(request)
  api(owner,f"/team/{member['id']}",'PATCH',{'permissions':member['permissions']})
  request.send(payload)
  status=request.getresponse().status
  channels=api(manager,'/channels')['channels']
  check('Revocation during an administrative body read blocks the channel write',
        status==403 and all(channel['name']!='Canal revogado durante a requisição' for channel in channels))
 finally:
  request.close()

 switched=login(browser,OWNER,password)
 stream=HTTPConnection('127.0.0.1',port,timeout=5)
 try:
  api(switched,'/auth/connect','POST',{'email':'manager@example.test','password':password})
  owner_id=api(switched,'/auth/me')['user']['id']
  stream.request('GET','/api/events',headers={'Cookie':context_cookie(switched)})
  response=stream.getresponse()
  if response.status!=200 or response.readline()!=b'event: inbox\n':
   raise AssertionError('The original identity did not receive its SSE ready event')
  response.readline();response.readline()
  switched_user=api(switched,'/auth/switch-user','POST',{'userId':member['id']})['user']
  response.read()
  preserved=api(switched,'/auth/connected')['accounts']
  check('Changing connected identity closes the old SSE while retaining the connected account',
        switched_user['id']==member['id'] and any(item['id']==owner_id for item in preserved))
 finally:
  stream.close()
  switched.close()

def check_contact_permissions(browser,owner,password,second_workspace):
 creator=login(browser,'creator@example.test',password)
 creator_id=api(creator,'/auth/me')['user']['id']
 page=creator.new_page()
 page.goto(BASE,wait_until='domcontentloaded')
 central=page.locator('#contact-tools')
 opener=page.locator('#open-contact-tools')
 expect(opener).to_be_visible();opener.focus();opener.press('Enter')
 expect(central.locator('[name=nome]')).to_be_focused()
 expect(central.locator('#contact-task option[value=import]')).to_have_count(1)
 expect(central.locator('[name=mensagem]')).to_be_hidden()
 expect(central.locator('[data-action=json]')).to_be_hidden()
 page.set_viewport_size({'width':320,'height':760})
 check('The creator can open the lead center by keyboard and use it at 320 px',central.bounding_box()['width']<=320)
 central.locator('[data-action=create]').click()
 expect(central.get_by_role('status')).to_contain_text('Informe telefone ou e-mail')
 central.locator('[name=nome]').fill('Contato empresa A')
 central.locator('[name=email]').fill('contato-empresas@example.test')
 central.locator('[data-action=create]').press('Enter')
 expect(central).to_be_hidden()
 contact_a=next(row for row in api(creator,'/board')['leads'] if row['name']=='Contato empresa A')
 contact_a_path=f"/leads/{contact_a['id']}"
 created=api(creator,contact_a_path)['lead']
 check('A creator with leads.view saves, owns and can read the lead',created['assigned_user_id']==creator_id and created['email']=='contato-empresas@example.test')
 api(creator,contact_a_path,'PATCH',{'profile':{'name':'Edicao indevida'}},expected=403)
 api(creator,contact_a_path,'POST',{'body':'Mensagem indevida'},expected=403)
 api(creator,'/contact-tools',expected=403)
 check('Creation leaves profile edits, messages and export independently restricted',api(creator,contact_a_path)['lead']['name']=='Contato empresa A')
 page.set_viewport_size({'width':1512,'height':982})
 opener.click()
 imported_rows=[{'nome':'Contato importado '+index,'email':'importado-'+index+'@example.test'} for index in ['a','b']]
 central.locator('#contact-task').select_option('import')
 central.locator('input[type=file]').set_input_files({'name':'contatos.json','mimeType':'application/json','buffer':json.dumps(imported_rows).encode(ENCODING)})
 central.locator('[data-action=import]').click();expect(central.get_by_role('status')).to_contain_text('2 criados')
 persisted=[row for row in api(owner,'/board')['leads'] if row['name'].startswith('Contato importado ')]
 check('A creator without leads.edit imports both contacts and receives their assignment',len(persisted)==2 and all(row['assigned_user_id']==creator_id for row in persisted))
 page.keyboard.press('Escape');expect(opener).to_be_focused()
 creator_only=login(browser,'creator-only@example.test',password)
 no_read_page=creator_only.new_page();no_read_page.goto(BASE,wait_until='domcontentloaded');no_read_page.locator('#open-contact-tools').click()
 for action in ['create','import','json']:
  expect(no_read_page.locator(f'#contact-tools [data-action={action}]')).to_be_hidden()
 blocked_row={'nome':'Contato sem leitura','email':'criacao-sem-leitura@example.test'}
 api(creator_only,'/contact-tools','POST',{'rows':[blocked_row]},expected=403)
 api(creator_only,'/contact-tools','POST',{'rows':[blocked_row,*imported_rows]},expected=403)
 api(creator_only,'/contact-tools',expected=403)
 creator_only.close()
 check('Creation and export without lead visibility leave the central controls hidden',all(row['name']!=blocked_row['nome'] for row in api(owner,'/board')['leads']))
 duplicates=api(creator,'/contact-tools','POST',{'rows':[{'email':'contato-empresas@example.test','nome':'Alteracao por duplicata'},{'email':'client-qa@example.test'}]})['results']
 check('A visible duplicate preserves the lead and a hidden duplicate returns only a generic row error',duplicates==[{'id':contact_a['id'],'status':'existente'},{'linha':2,'erro':'Contato indisponível.'}] and api(creator,contact_a_path)['lead']['name']=='Contato empresa A')
 page.close()

 # The server accepts headers while the upload is paused. Revoke creation before releasing the body.
 cookie=context_cookie(creator)
 suspended_row={'nome':'Contato após revogação','email':'criacao-revogada@example.test'}
 body=json.dumps({'rows':[suspended_row]}).encode(ENCODING)
 connection=HTTPConnection('127.0.0.1',port,timeout=REQUEST_TIMEOUT/1000)
 try:
  connection.putrequest('POST','/api/contact-tools')
  for header,value in {'Cookie':cookie,'Content-Type':'application/json','Content-Length':str(len(body)),'Expect':'100-continue'}.items():
   connection.putheader(header,value)
  connection.endheaders()
  wait_for_request_body(connection)
  api(owner,f'/team/{creator_id}','PATCH',{'permissions':['leads.view']})
  connection.send(body)
  response=connection.getresponse()
  check('Revoking creation during an upload blocks writes before the server handles its rows',response.status==403 and all(row['name']!=suspended_row['nome'] for row in api(owner,'/board')['leads']))
 finally:
  connection.close()
 api(owner,f'/team/{creator_id}','PATCH',{'permissions':['inbox.view','leads.create']})
 check('Inbox access also allows creation without the lead board capability',api(creator,'/contact-tools','POST',{'rows':[{'email':'leitura-caixa@example.test'}]})['results'][0]['status']=='criado')

 api(owner,'/accounts/switch','POST',{'workspaceId':second_workspace})
 api(creator,'/accounts/switch','POST',{'workspaceId':second_workspace})
 editor=creator.new_page();editor.goto(BASE,wait_until='domcontentloaded');editor.locator('#open-contact-tools').click()
 for action in ['create','import','ranking']:
  expect(editor.locator(f'#contact-tools [data-action={action}]')).to_be_hidden()
 expect(editor.locator('#contact-tools [data-action=json]')).to_be_visible()
 api(creator,'/whatsapp-ad-ranking',expected=403)
 api(creator,'/contact-tools','POST',{'rows':[blocked_row]},expected=403)
 api(creator,'/contact-tools','POST',{'rows':[blocked_row,*imported_rows]},expected=403)
 existing_a={'email':'contato-empresas@example.test','nome':'Contato empresa B'}
 contact_b=api(owner,'/contact-tools','POST',{'rows':[existing_a]})['results'][0]
 contact_b_path=f"/leads/{contact_b['id']}"
 api(owner,contact_b_path,'PATCH',{'assignment':{'userId':creator_id}})
 api(creator,contact_b_path,'PATCH',{'profile':{'name':'Contato empresa B revisado'}})
 demo=api(owner,'/demo/inbound','POST',{'address':'central-qa','name':'Conversa da empresa B','body':'Oi'},expected=201)
 demo_path=f"/leads/{demo['id']}"
 api(owner,demo_path,'PATCH',{'assignment':{'userId':creator_id}})
 api(creator,demo_path,'POST',{'body':'Resposta de teste'},expected=201)
 export_b=api(creator,'/contact-tools')['rows']
 check('An edit-only operator in a second company can still edit, send and export only its own contacts',contact_b['status']=='criado' and api(creator,demo_path)['messages'][-1]['body']=='Resposta de teste' and [row['nome'] for row in export_b]==['Contato empresa B revisado'] and len(api(owner,'/board')['leads'])==2)
 editor.goto(BASE,wait_until='domcontentloaded')
 seen_keys={}
 seen_draft_flags=[]
 draft='Resposta preservada no reenvio de QA'
 reply_receipts=[]
 reply_url=BASE+'/api'+demo_path
 schedule_url=reply_url+'/scheduled'
 def fail_first_post(route):
  request=route.request
  if request.method!='POST':
   if request.url==reply_url and not reply_receipts:
    response=route.fetch();payload=response.json();payload['lead']['draft']=draft
    route.fulfill(response=response,json=payload);return
   route.continue_();return
  keys=seen_keys.setdefault(urlparse(request.url).path,[])
  keys.append(request.headers.get('idempotency-key'))
  if request.url==reply_url:
   seen_draft_flags.append(request.post_data_json['usedDraft'])
   if len(keys)==1:
    persisted=route.fetch()
    if persisted.status!=201:raise AssertionError('O envio de teste não foi confirmado.')
    reply_receipts.append(persisted.json())
   else:
    route.fulfill(status=201,json=reply_receipts[0]);return
  if len(keys)==1:route.fulfill(status=502,json={'error':'Resposta temporariamente indisponível'})
  else:route.continue_()
 editor.route(reply_url,fail_first_post)
 editor.route(schedule_url,fail_first_post)
 editor.evaluate(f'window.crmOpenLead({demo["id"]})')
 expect(editor.locator('#lead-name')).to_have_text('Conversa da empresa B')
 expect(editor.locator('#draft')).to_be_visible()
 editor.locator('#composer-options > summary').click()
 editor.locator('#attachment-mode').select_option('document')
 with editor.expect_file_chooser() as chooser:
  editor.locator('#attach-file').click()
 chooser.value.set_files([
  {'name':'rascunho-a.txt','mimeType':'text/plain','buffer':b'QA A'},
  {'name':'rascunho-b.txt','mimeType':'text/plain','buffer':b'QA B'},
 ])
 expect(editor.locator('#attachment-preview li')).to_have_count(2)
 expect(editor.locator('#send')).to_be_enabled()
 expect(editor.locator('#open-schedules')).to_be_disabled()
 editor.get_by_role('button',name='Remover rascunho-a.txt').click()
 expect(editor.locator('#attachment-preview li')).to_have_count(1)
 expect(editor.locator('#open-schedules')).to_be_enabled()
 editor.get_by_role('button',name='Remover rascunho-b.txt').click()
 expect(editor.locator('#attachment-preview li')).to_have_count(0)
 check('Attachment drafts update send and scheduling controls as files are added and removed')
 editor.locator('#reply').fill(draft)
 editor.locator('#send').click()
 expect(editor.locator('#conversation > .error')).to_contain_text('Resposta temporariamente indisponível')
 expect(editor.locator('#draft')).to_be_hidden()
 expect(editor.locator('#reply')).to_have_value(draft)
 editor.locator('#send').click()
 expect(editor.locator('#reply')).to_have_value('')
 expect(editor.locator('#history')).to_contain_text(draft)
 check('A confirmation lost after consuming the draft keeps the original send command in the browser',
  seen_draft_flags==[True,True] and len([message for message in api(creator,demo_path)['messages'] if message['body']==draft])==1)
 editor.locator('#open-schedules').click()
 editor.locator('#schedule-text').fill('Agendamento preservado no reenvio de QA')
 editor.locator('#schedule-date').fill((datetime.now()+timedelta(days=1)).strftime('%Y-%m-%dT%H:%M'))
 editor.locator('#schedule-form [type=submit]').click()
 expect(editor.locator('#schedule-dialog .error')).to_contain_text('Resposta temporariamente indisponível')
 editor.locator('#schedule-form [type=submit]').click()
 expect(editor.locator('#schedule-list')).to_contain_text('Agendamento preservado no reenvio de QA')
 keys=[values[0] for values in seen_keys.values()]
 check('Chat and schedule retry reuse their own idempotency key through the browser',len(keys)==2 and len(set(keys))==2 and all(
  len(values)==2 and values[0]==values[1] and re.fullmatch(r'[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}',values[0] or '')
  for values in seen_keys.values()))
 api(owner,'/accounts/switch','POST',{'workspaceId':'default'})
 check('Editing and exporting in the second company leave the original lead unchanged',api(owner,contact_a_path)['lead']['name']=='Contato empresa A')
 creator.close()

def fixture_source():return r'''
import{createAuth}from'./src/auth/index.js';import{openCrm}from'./src/crm.js';import{join}from'node:path';
let raw='';process.stdin.setEncoding('utf8');for await(const chunk of process.stdin)raw+=chunk;const input=JSON.parse(raw),auth=createAuth({directory:input.directory});
const request={headers:{},socket:{remoteAddress:'127.0.0.1'}};const result=auth.login({email:input.owner,password:input.password},request),authorized={headers:{cookie:result.cookies.map(value=>value.split(';')[0]).join('; ')},socket:request.socket};
const users={};for(const [name,permissions]of Object.entries({manager:['inbox.view','leads.view','leads.view_all','leads.edit','integrations.view','integrations.manage','email.view','email.manage','email.send','calendar.view','calendar.manage','ai.view','ai.manage','automations.view','automations.manage','ads.view','ads.manage','dashboard.view','dashboard.export','channels.view','tracking.view'],builder:['inbox.view','leads.view','leads.view_unassigned','channels.view','automations.view','automations.manage'],reader:['inbox.view','leads.view','leads.view_unassigned','channels.view','integrations.view','calendar.view','ai.view','automations.view','dashboard.view']}))users[name]=auth.createTeamMember({name:'QA '+name,email:name+'@example.test',password:input.password,jobRole:'sdr',permissions},authorized).member;
const creator={name:'QA creator',email:'creator@example.test',password:input.password,jobRole:'sdr'};
auth.createTeamMember({...creator,permissions:['leads.create','leads.view']},authorized);
auth.createTeamMember({...creator,name:'QA creator only',email:'creator-only@example.test',permissions:['leads.create','dashboard.export']},authorized);
const secondWorkspace=auth.createWorkspace({name:'Empresa B Central QA'},authorized).workspace.id;
const secondSession=auth.switchWorkspace(secondWorkspace,authorized);
auth.createTeamMember({...creator,permissions:['inbox.view','inbox.reply','leads.edit','dashboard.export','dashboard.view_team']},{headers:{cookie:secondSession.cookies.map(value=>value.split(';')[0]).join('; ')},socket:request.socket});
const crm=openCrm(join(input.directory,'inbox.sqlite'));
const lead=crm.captureLead({channel:'email',address:'client-qa@example.test',email:'client-qa@example.test',name:'Cliente comercial QA'});crm.assignLead(lead.id,{id:result.user.id,name:result.user.name});
for(let i=0;i<85;i++)crm.receive({channel:'whatsapp',address:'5511900000177@s.whatsapp.net',body:'Linha "'+i+'", QA\ncontinuação',externalId:'export-'+i,createdAt:new Date(Date.UTC(2026,0,1,0,i)).toISOString()});
crm.close();console.log(JSON.stringify({users,leadId:lead.id,ownerId:result.user.id,secondWorkspace}));auth.close();
'''

preload_source=r'''
import childProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
import { appendFileSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { registerHooks, syncBuiltinESMExports } from 'node:module';
import net from 'node:net';
import { pathToFileURL } from 'node:url';

const log=(value)=>appendFileSync(process.env.CRM_QA_TRANSPORT_LOG,JSON.stringify(value)+'\n');
const blocked = kind => () => {
 log({ blocked: true, kind });
 throw new Error('External '+kind+' is blocked in QA');
};
http.get = http.request = blocked('HTTP');
https.get = https.request = blocked('HTTPS');
net.Socket.prototype.connect = blocked('socket');
childProcess.spawn = command => {
 if (process.platform === 'win32' && command === 'explorer.exe') {
  return Object.assign(new EventEmitter(), { unref() {} });
 }
 return blocked('subprocess')();
};
syncBuiltinESMExports();
globalThis.fetch=async(url,options={})=>{
 const answer=data=>new Response(JSON.stringify(data),{status:200,headers:{'Content-Type':'application/json'}});
 if(url==='https://api.openai.com/v1/models'){log({fixture:true,host:'api.openai.com',path:'/v1/models'});return answer({data:[{id:'gpt-4.1-mini'}]});}
 if(url==='https://api.openai.com/v1/responses'){
  const body=JSON.parse(options.body),catalog=body.instructions?.includes('Anexos autorizados: ')?JSON.parse(body.instructions.split('Anexos autorizados: ').at(-1)):[];
  log({fixture:true,host:'api.openai.com',path:'/v1/responses',attachmentIds:catalog.map(row=>row.id)});
  let conversation={};try{conversation=JSON.parse(typeof body.input==='string'?body.input:body.input?.[0]?.content?.find(part=>part.type==='input_text')?.text||'{}');}catch{}
  const history=conversation.history||[],incoming=conversation.incoming||'',first=history.find(row=>row.role==='user')?.text||'';
  let selected=catalog.find(row=>row.kind==='image'),reply=selected?'Segue a foto autorizada.':'Não há uma foto autorizada neste teste.';
  if(incoming.includes('MEMORIA-COMPLETA-173')){selected=null;reply='Código anotado. Prefere receber a imagem ou o vídeo?';}
  if(incoming==='A imagem'){reply=history.some(row=>row.text?.includes('Prefere receber a imagem'))?'Entendido, você escolheu a imagem que ofereci.':'Faltou o histórico anterior.';}
  if(incoming==='Qual foi meu código inicial?'){selected=null;reply=first.includes('MEMORIA-COMPLETA-173')?'Seu código inicial é MEMORIA-COMPLETA-173.':'Você ainda não informou um código neste atendimento.';}
  log({fixture:true,kind:'conversation',historyLength:history.length,firstMessagePreserved:first.includes('MEMORIA-COMPLETA-173')});
  return answer({output:[{content:[{type:'output_text',text:body.input==='Responda somente OK.'?'OK':JSON.stringify({reply,attachmentId:selected?.id||null,handoff:false})}]}]});
 }
 return blocked('fetch')();
};
const messages=new Map(),events=new Map();
const ok=(data,status=200)=>({ok:status>=200&&status<300,status,data});
const oauthFixture = async(urlValue,options={})=>{
 const url=new URL(urlValue),method=options.method||'GET';log({fixture:true,host:url.hostname,path:url.pathname,method});
 if(url.hostname==='oauth2.googleapis.com')return ok({access_token:'qa-access-owner',refresh_token:'qa-refresh-owner',expires_in:3600});
 if(url.hostname==='openidconnect.googleapis.com')return ok({sub:'qa-google-owner',name:'Conta Google QA',email:'ownerbox@example.test',email_verified:true});
 if(url.pathname.endsWith('/calendarList'))return ok({items:[{id:'primary',summary:'Google Agenda comercial QA',timeZone:'America/Sao_Paulo',accessRole:'owner',conferenceProperties:{allowedConferenceSolutionTypes:['hangoutsMeet']}},{id:'readonly',summary:'Agenda de consulta QA',timeZone:'America/Sao_Paulo',accessRole:'reader'}]});
 if(url.pathname==='/gmail/v1/users/me/messages'&&method==='GET')return ok({messages:[{id:'mail-in-1'}]});
 if(url.pathname==='/gmail/v1/users/me/messages/mail-in-1')return ok({raw:Buffer.from('From: Cliente QA <client-qa@example.test>\r\nTo: ownerbox@example.test\r\nSubject: Interesse comercial QA\r\nMessage-ID: <qa-native-in-1@example.test>\r\nDate: Tue, 17 Nov 2026 10:00:00 -0300\r\nContent-Type: text/plain; charset=utf-8\r\n\r\nPodemos conversar sobre a proposta?').toString('base64url'),labelIds:['INBOX']});
 if(url.pathname==='/gmail/v1/users/me/messages/send'&&method==='POST')return ok({id:'mail-out-'+String(Date.now())});
 if(url.pathname.includes('/calendar/v3/calendars/')&&url.pathname.endsWith('/events')){
  if(method==='GET')return ok({items:[...events.values()]});
  if(method==='POST'){const event=JSON.parse(options.body);const value={...event,id:event.id||'qa-event-'+events.size,hangoutLink:'https://meet.example.test/qa-room',status:'confirmed'};events.set(value.id,value);return ok(value);}
 }
 if(url.pathname.includes('/calendar/v3/calendars/')&&url.pathname.includes('/events/')){
  const id=decodeURIComponent(url.pathname.split('/').at(-1));if(method==='DELETE'){events.delete(id);return ok({},204);}if(method==='PATCH'){const value={...events.get(id),...JSON.parse(options.body),id};events.set(id,value);return ok(value);}
 }
 throw new Error('Unexpected QA provider request '+url.hostname+url.pathname);
};
export { oauthFixture };
const serverUrl = pathToFileURL(process.argv[1]).href;
const hubUrl = new URL('./workspace/hub.js', serverUrl).href;
const runtimeUrl = new URL('./workspace/runtime.js', serverUrl).href;
const runtimeFixture = `
 import { createWorkspaceRuntime as createRuntime } from ${JSON.stringify(runtimeUrl)};
 import { oauthFixture } from ${JSON.stringify(import.meta.url)};
 export function createWorkspaceRuntime(options) {
  return createRuntime({ ...options, oauthOptions: { ...options.oauthOptions, transport: oauthFixture } });
 }
`;
const runtimeFixtureUrl = 'data:text/javascript;base64,'+Buffer.from(runtimeFixture).toString('base64');
registerHooks({
 resolve(specifier, context, nextResolve) {
  const result = nextResolve(specifier, context);
  if (context.parentURL === hubUrl && result.url === runtimeUrl) {
   return nextResolve(runtimeFixtureUrl, context);
  }
  return result;
 }
});
'''

def stop_server(server):
 if server.poll() is None:
  server.terminate()
  try:server.wait(timeout=8)
  except subprocess.TimeoutExpired:server.kill();server.wait(timeout=5)

def start_server(resources, server_log, owner_email):
 output=resources.enter_context(server_log.open('w',encoding=ENCODING))
 server=subprocess.Popen(['node','--import',preload.as_uri(),str(ROOT/'src/server.js')],cwd=ROOT,
  env={**env,'PORT':str(port),'DATA_DIR':str(data),'CRM_BIND_ADDRESS':'127.0.0.1','CRM_OWNER_EMAIL':owner_email,
       'WHATSAPP_ENABLED':'0', 'CRM_LEGACY_SQLITE_CHARACTERIZATION': '1','CRM_QA_TRANSPORT_LOG':str(transport_log)},stdout=output,stderr=output)
 resources.callback(stop_server,server)
 opener=build_opener(ProxyHandler({}))
 deadline=time.monotonic()+20
 while time.monotonic()<deadline:
  if server.poll() is not None:raise RuntimeError('QA server exited: '+scrub(server_log.read_text(encoding=ENCODING)))
  try:
   with opener.open(BASE+'/api/auth/status',timeout=.5) as response:
    if response.status==200:return
  except (URLError,TimeoutError):
   time.sleep(.1)
 raise RuntimeError('QA server did not start')

def first_access_link(server_log):
 deadline=time.monotonic()+5
 while time.monotonic()<deadline:
  match=re.search(r'^'+re.escape(BASE)+r'/login#setup=([A-Za-z0-9_-]{43})$',server_log.read_text(encoding=ENCODING),re.MULTILINE)
  if match:
   private.extend([match.group(),match.group(1)])
   return match.group()
  time.sleep(.1)
 raise RuntimeError('QA server did not produce a first-access link')

with tempfile.TemporaryDirectory(prefix='follow-crm-16-integrated-') as temporary:
 directory=Path(temporary);os.chmod(directory,0o700);data=directory/'data';password=secrets.token_urlsafe(28);private.append(password)
 system_env=('PATH','SYSTEMROOT','WINDIR','TEMP','TMP','TMPDIR','LANG','LC_ALL','TZ')
 env={name:os.environ[name] for name in system_env if name in os.environ}
 with socket.socket() as sock:sock.bind(('127.0.0.1',0));port=sock.getsockname()[1]
 BASE=f'http://127.0.0.1:{port}'
 preload=directory/'preload.mjs';preload.write_text(preload_source,encoding=ENCODING);transport_log=directory/'transport.log';transport_log.write_text('',encoding=ENCODING)
 if args.screenshots is not None:
  args.screenshots.mkdir(parents=True,exist_ok=True)
 def transport_calls():
  return [json.loads(row) for row in transport_log.read_text(encoding=ENCODING).splitlines()]
 with ExitStack() as resources, ExitStack() as server_resources:
  server_log=directory/'server-first-access.log'
  browser_version=None;page=None
  try:
   p=resources.enter_context(sync_playwright())
   browser_env={**os.environ,'XDG_CONFIG_HOME':str(directory/'browser-config'),
                'XDG_CACHE_HOME':str(directory/'browser-cache')}
   browser=p.chromium.launch(executable_path=args.chromium,headless=True,env=browser_env,timeout=REQUEST_TIMEOUT)
   resources.callback(browser.close)
   browser_version=browser.version
   anonymous=local_context(browser)
   first_owner=local_context(browser)
   page=first_owner.new_page()
   with ExitStack() as first_access_resources:
    start_server(first_access_resources,server_log,OWNER)
    check('Anonymous status exposes only setup flags before first access',api(anonymous,'/auth/status')=={'initialized':False,'setupRequired':True})
    api(anonymous,'/auth/me',expected=401)
    page.goto(BASE+'/login')
    expect(page.locator('#first-access-note')).to_be_visible()
    expect(page.locator('#access-form')).not_to_be_visible()
    check('Opening login without a first-access link shows instructions')
    page.goto(first_access_link(server_log))
    page.wait_for_url(BASE+'/login')
    email_field=page.locator('#access-email')
    expect(email_field).to_be_focused()
    expect(email_field).to_be_editable()
    expect(email_field).to_have_value('')
    email_field.press('Tab')
    expect(page.locator('#access-password')).to_be_focused()
    check('First access clears the link from the address and starts with a blank email field and keyboard focus')
    page.set_viewport_size({'width':320,'height':844})
    email_field.fill('outra-conta@example.test')
    page.locator('#access-password').fill(password)
    page.locator('#confirm-password').fill(password)
    page.locator('#access-submit').click()
    expect(page.locator('#access-message')).to_contain_text('Confira o e-mail definido')
    expect(email_field).to_have_value('outra-conta@example.test')
    api(first_owner,'/auth/me',expected=401)
    check('First access rejects a mismatched owner, preserves the entry and fits a narrow mobile viewport',page.evaluate('document.documentElement.scrollWidth<=innerWidth'))
    email_field.fill(OWNER)
    page.locator('#access-submit').click()
    page.wait_for_url(BASE+'/')
    first_user=api(first_owner,'/auth/me')['user']
    check('First access establishes the configured owner session in the default workspace',first_user['email']==OWNER and first_user['role']=='owner' and first_user['workspaceId']=='default')
    check('Anonymous status exposes only login flags after first access',api(anonymous,'/auth/status')=={'initialized':True,'setupRequired':False})
    api(anonymous,'/auth/me',expected=401)

   seed=subprocess.run(['node','--input-type=module','-e',fixture_source()],cwd=ROOT,env=env,input=json.dumps({'directory':str(data),'password':password,'owner':OWNER}),encoding=ENCODING,capture_output=True,timeout=30)
   if seed.returncode:raise RuntimeError(scrub(seed.stderr))
   fixture=json.loads(seed.stdout.strip().splitlines()[-1]);lead_id=fixture['leadId']
   server_log=directory/'server.log'
   start_server(server_resources,server_log,'outro-proprietario@example.test')
   check('Restarting with a different configured email preserves the established owner session and workspace',api(first_owner,'/auth/me')['user']==first_user)
   first_owner.close()
   owner=local_context(browser)
   page=owner.new_page()
   page.goto(BASE+'/login')
   email_field=page.locator('#access-email')
   expect(page.locator('#access-form')).to_be_visible()
   expect(email_field).to_have_value('')
   email_field.fill(OWNER)
   page.locator('#access-password').fill(password)
   page.locator('#access-submit').click()
   page.wait_for_url(BASE+'/')
   check('The established owner can enter through the normal login form without a prefilled email',api(owner,'/auth/me')['user']==first_user)
   manager=login(browser,'manager@example.test',password);builder=login(browser,'builder@example.test',password);reader=login(browser,'reader@example.test',password)
   for path in ['/integration-connect.js','/calendar-ai-actions.js','/dashboard-distributions.js']:
    response=get(owner,path);check('Authenticated new module is available: '+path,response.status==200)
   status=get(anonymous,'/oauth-complete');check('The first-party OAuth completion document is public and protected by browser headers',status.status==200 and "object-src 'none'" in status.headers.get('content-security-policy','') and 'same-origin-allow-popups' in status.headers.get('cross-origin-opener-policy',''))
   app={'clientId':'qa-google-client','clientSecret':'qa-private-client-secret','publicBaseUrl':BASE};private.append(app['clientSecret'])
   api(owner,'/integration-oauth/apps/google','PUT',app);overview=api(owner,'/integration-oauth');check('A configured OAuth app is reported without its secret',next(item for item in overview['providers'] if item['id']=='google')['configured'] and app['clientSecret'] not in json.dumps(overview))
   api(manager,'/integration-oauth/apps/google','PUT',app,expected=403);api(reader,'/integration-oauth/authorize','POST',{'provider':'google','services':['calendar']},expected=403);check('App setup and end-user consent use independent capabilities')
   start=api(owner,'/integration-oauth/authorize','POST',{'provider':'google','services':['email','calendar','actions']});parsed=urlparse(start['url']);query=parse_qs(parsed.query);state=query['state'][0];private.append(state)
   check('Google consent uses a fixed official endpoint, PKCE S256 and the shared platform callback',parsed.hostname=='accounts.google.com' and query['code_challenge_method']==['S256'] and query['redirect_uri']==[BASE+'/oauth/callback/google'])
   before=transport_calls();response=get(anonymous,'/oauth/callback/google',params={'state':state,'code':'qa-owner-code'});location=response.headers.get('location','');private.append(location)
   check('The provider callback stages a one-use ticket without login cookies or a token exchange',response.status==303 and location.startswith('/oauth-complete#ticket=') and before==transport_calls())
   ticket=parse_qs(urlparse(location).fragment)['ticket'][0];private.append(ticket);api(manager,'/integration-oauth/finalize','POST',{'ticket':ticket},expected=403);check('Another logged-in user cannot consume the staged authorization')
   page.goto(BASE+location);expect(page.locator('#integration-connect-workspace')).to_be_visible(timeout=15000);expect(page.locator('#integration-connect-workspace')).to_contain_text('Conta Google QA');check('The real browser resumes the Strict-cookie session, finalizes OAuth and opens resource selection')
   check('The OAuth return markers are removed after navigation',
         not {'integration_oauth','accountId','service','integration_error'}.intersection(parse_qs(urlparse(page.url).query)))
   account=api(owner,'/integration-oauth')['accounts'][0];account_id=account['id'];check('Authorized accounts remain personal and OAuth tickets cannot be replayed',api(manager,'/integration-oauth')['accounts']==[]);api(owner,'/integration-oauth/finalize','POST',{'ticket':ticket},expected=[400,409]);api(manager,f'/integration-oauth/accounts/{account_id}/resources?service=calendar',expected=404)
   resources=api(owner,f'/integration-oauth/accounts/{account_id}/resources?service=calendar')['resources'];check('The actual provider adapter returns a calendar picker including read-only metadata',len(resources)==2 and resources[1]['writable'] is False)
   result=api(owner,f'/integration-oauth/accounts/{account_id}/connect','POST',{'service':'calendar','resourceId':'primary','name':'Google Comercial QA','shared':False});calendar_id=result['result']['id'];check('Selecting a native calendar activates a real CRM calendar without connector endpoints',result['result']['success'] and api(owner,'/calendars')['calendars'][0]['native'])
   api(manager,f'/calendars/{calendar_id}',expected=404);api(manager,'/ai/calendar-actions','POST',{'calendarId':calendar_id,'kind':'both'},expected=404);check('Private calendar IDs cannot bypass resource or native-tool setup visibility')
   tools=api(owner,'/ai/calendar-actions','POST',{'calendarId':calendar_id,'kind':'both'},expected=201)['actions'];again=api(owner,'/ai/calendar-actions','POST',{'calendarId':calendar_id,'kind':'both'},expected=201)['actions'];check('Native calendar tools are generated and reused without duplicating configuration',{row['id'] for row in tools}=={row['id'] for row in again} and {row['nativeKind'] for row in tools}=={'calendar_availability','calendar_book'})
   meeting=api(owner,'/calendar-events','POST',{'calendarId':calendar_id,'leadId':lead_id,'title':'Demonstração comercial QA','start':'2030-06-01T14:00:00-03:00','end':'2030-06-01T14:30:00-03:00','timezone':'America/Sao_Paulo','attendees':[{'email':'client-qa@example.test','name':'Cliente QA'}],'requestId':'qa-native-meeting-1'},expected=201)['event'];check('A native calendar meeting is confirmed by the injected provider and stores its join link on the lead',meeting['syncStatus']=='synced' and meeting['externalId'] and meeting['meetingUrl']=='https://meet.example.test/qa-room')
   result=api(owner,f'/integration-oauth/accounts/{account_id}/connect','POST',{'service':'email','name':'Gmail comercial QA','shared':False});mailbox_id=result['result']['id'];api(owner,f'/email/accounts/{mailbox_id}/sync','POST',{});emails=api(owner,f'/email/messages?leadId={lead_id}')['messages'];check('Native Gmail synchronization archives exact-email matches inside the existing lead history',any(row['subject']=='Interesse comercial QA' and row['leadId']==lead_id for row in emails))
   agent=api(owner,'/ai/agents','POST',{'name':'Qualificador QA','provider':'openai','model':'','enabled':False,'responseDelaySeconds':0,'training':{'success':'Cliente confirma interesse na reunião.','loss':'Cliente recusa o serviço claramente.'}},expected=201);agent=agent.get('agent',agent);agent_id=agent['id']
   api(manager,f'/ai/agents/{agent_id}','PATCH',{'actionIds':[row['id'] for row in tools]},expected=404);check('Binding another owner’s private native tool to an agent is rejected')
   graph={'start':'hello','nodes':[{'id':'hello','type':'message','body':'Bem-vindo ao teste QA','next':'ai'},{'id':'ai','type':'ai','agentId':agent_id,'next':'result'},{'id':'result','type':'condition','field':'field:ai_outcome','operator':'equals','value':'success','yes':'success','no':'lost'},{'id':'success','type':'tag','label':'Qualificado','next':'done'},{'id':'done','type':'message','body':'Atendimento concluído com sucesso.','next':'stop'},{'id':'lost','type':'message','body':'Atendimento encerrado sem interesse.','next':'stop'},{'id':'stop','type':'stop'}]}
   flow=api(owner,'/workflows','POST',{'name':'Qualificação QA integrada','enabled':False,'trigger':{'type':'manual'},'graph':graph},expected=201);flow=flow.get('workflow',flow);flow_id=flow['id'];lead_before=api(owner,'/leads/'+str(lead_id));prod_count=len(api(owner,'/board')['leads'])
   session=api(builder,'/workflow-test-sessions','POST',{'flowId':flow_id,'mode':'scripted','message':'Olá','scriptedReplies':[{'reply':'Como posso ajudar?'}]},expected=201)['session'];session_id=session['id'];check('The real test route runs the production workflow engine and holds the AI after its first reply',session['run']['status']=='waiting_input' and session['run']['nodeId']=='ai' and any(row['body']=='Como posso ajudar?' for row in session['messages']))
   api(reader,f'/workflow-test-sessions/{session_id}',expected=403);api(owner,f'/workflow-test-sessions/{session_id}',expected=404);api(builder,'/workflow-test-sessions','POST',{'flowId':flow_id,'mode':'real'},expected=403);check('Test sessions enforce capabilities, ownership and separate permission for real AI')
   session=api(builder,f'/workflow-test-sessions/{session_id}/messages','POST',{'message':'Ainda tenho uma dúvida','eventId':'qa-message-1','scriptedReply':{'reply':'Pode continuar.'}})['session'];check('A second customer turn remains in the same AI node',session['run']['status']=='waiting_input' and session['run']['nodeId']=='ai')
   repeated=api(builder,f'/workflow-test-sessions/{session_id}/messages','POST',{'message':'Ainda tenho uma dúvida','eventId':'qa-message-1'})['session'];check('Retrying one customer event does not duplicate its transcript',len(repeated['messages'])==len(session['messages']))
   session=api(builder,f'/workflow-test-sessions/{session_id}/messages','POST',{'message':'Confirmo o interesse na reunião','eventId':'qa-message-2','scriptedReply':{'reply':'Interesse confirmado.','conversationStatus':'success','completionReason':'O cliente confirmou interesse na reunião.'}})['session'];check('Configured success releases the next blocks and their isolated state',session['run']['status']=='completed' and 'Qualificado' in session['lead']['labels'] and any(row['body']=='Atendimento concluído com sucesso.' for row in session['messages']))
   check('Testing changes neither production leads nor the lead transcript',len(api(owner,'/board')['leads'])==prod_count and api(owner,'/leads/'+str(lead_id))['messages']==lead_before['messages'] and api(owner,'/leads/'+str(lead_id))['lead']['labels']==lead_before['lead']['labels'])
   loss=api(owner,'/workflow-test-sessions','POST',{'flowId':flow_id,'mode':'scripted','message':'Não tenho interesse','scriptedReplies':[{'reply':'Entendido, encerramos por aqui.','conversationStatus':'lost','completionReason':'O cliente recusou o serviço claramente.'}]},expected=201)['session'];check('Configured loss follows the actual downstream loss branch without marking a sale',loss['run']['status']=='completed' and any(row['body']=='Atendimento encerrado sem interesse.' for row in loss['messages']) and 'Qualificado' not in loss['lead']['labels'])
   human=api(owner,'/workflow-test-sessions','POST',{'flowId':flow_id,'mode':'scripted','message':'Olá'},expected=201)['session'];human=api(owner,f"/workflow-test-sessions/{human['id']}/messages",'POST',{'message':'Quero falar com uma pessoa da equipe','eventId':'qa-human-1'})['session'];check('A clear human request sends a transfer notice and continues the connected workflow',human['run']['status']=='completed' and human['lead']['handoff'] and any('transfer' in row['body'].lower() or 'equipe' in row['body'].lower() for row in human['messages'] if row['direction']=='out'))
   timer={'start':'delay','nodes':[{'id':'delay','type':'delay','seconds':2,'next':'message'},{'id':'message','type':'message','body':'O temporizador funcionou.','next':'stop'},{'id':'stop','type':'stop'}]};timed=api(owner,'/workflow-test-sessions','POST',{'graph':timer,'mode':'scripted'},expected=201)['session'];check('A timer stays waiting in the actual workflow state',timed['run']['status']=='waiting_delay');timed=api(owner,f"/workflow-test-sessions/{timed['id']}/advance",'POST',{'next':True})['session'];check('Advancing the test clock executes the pending timer and message',timed['run']['status']=='completed' and any(row['body']=='O temporizador funcionou.' for row in timed['messages']))
   api(builder,f'/workflow-test-sessions/{session_id}','DELETE');api(builder,f'/workflow-test-sessions/{session_id}',expected=404);check('Explicit test cleanup removes the owned sandbox')
   hook=api(owner,'/workflows','POST',{'name':'Webhook de entrada QA','enabled':True,'trigger':{'type':'webhook'},'graph':{'start':'stop','nodes':[{'id':'stop','type':'stop'}]}},expected=201)
   hook_details=api(owner,f"/workflows/{hook['id']}/webhook");private.append(hook_details['token'])
   hook_payload={'address':'qa-mig64-non-phone','eventId':'qa-mig64-receipt','body':'qa-mig64-body'}
   failed_hook=anonymous.request.post(BASE+hook_details['path'],data=hook_payload,timeout=REQUEST_TIMEOUT,max_redirects=0)
   repeated_hook=anonymous.request.post(BASE+hook_details['path'],data=hook_payload,timeout=REQUEST_TIMEOUT,max_redirects=0)
   hook_logs=api(owner,f"/workflows/{hook['id']}/logs");api(reader,f"/workflows/{hook['id']}/logs",expected=403)
   check('Webhook failure keeps the original HTTP error and acknowledges a duplicate reservation',
         failed_hook.status==400 and failed_hook.json()['error']=='Informe o telefone com código do país.'
         and repeated_hook.status==202 and repeated_hook.json()=={'accepted':True,'duplicate':True})
   check('Only the workflow manager sees the sanitized uncertainty and the inbox stays unchanged',
         len(hook_logs)==1 and hook_logs[0]['status']=='uncertain' and hook_logs[0]['runId'] is None
         and all(value not in str(hook_logs) for value in [hook_details['token'],*hook_payload.values()])
         and len(api(owner,'/board')['leads'])==prod_count)
   pdf=get(owner,'/api/dashboard/export.pdf');check('The actual PDF route exports an authenticated binary report',pdf.status==200 and pdf.body().startswith(b'%PDF-') and pdf.headers.get('content-type')=='application/pdf');api(reader,'/dashboard/export.pdf',expected=403)
   pending=api(owner,'/integration-oauth/authorize','POST',{'provider':'google','service':'calendar'});pending_state=parse_qs(urlparse(pending['url']).query)['state'][0];private.append(pending_state)
   other=api(owner,'/accounts','POST',{'name':'Empresa isolada QA'},expected=201);other_id=other.get('workspace',other).get('id') or other.get('id');api(owner,'/accounts/switch','POST',{'workspaceId':other_id})
   staged=get(anonymous,'/oauth/callback/google',params={'state':pending_state,'code':'qa-cross-workspace-code'});cross_ticket=parse_qs(urlparse(staged.headers['location']).fragment)['ticket'][0];private.append(cross_ticket);before_calls=transport_calls();api(owner,'/integration-oauth/finalize','POST',{'ticket':cross_ticket},expected=[400,403]);check('Switching companies cannot consume a callback from the original workspace',before_calls==transport_calls())
   api(owner,'/accounts/switch','POST',{'workspaceId':'default'});api(owner,'/integration-oauth/finalize','POST',{'ticket':cross_ticket},expected=403);check('Returning to a company does not reuse a ticket bound to the previous authenticated session',before_calls==transport_calls())
   api(owner,'/integration-oauth/apps/google','PUT',{**app,'publicBaseUrl':'https://crm.example.test'});api(owner,'/integration-oauth/authorize','POST',{'provider':'google','service':'calendar'},expected=409);api(owner,'/integration-oauth/apps/google','PUT',app);check('Authorization cannot leave a browser session on a different configured CRM origin')
   failure=anonymous.new_page();failure.set_viewport_size({'width':390,'height':844});failure.goto(BASE+'/oauth-complete#ticket='+'x'*43,wait_until='domcontentloaded');expect(failure.locator('#oauth-back')).to_be_visible();expect(failure.locator('#oauth-result')).not_to_contain_text('Validando');check('An unauthenticated OAuth completion fails visibly in a branded mobile page',failure.evaluate('document.documentElement.scrollWidth<=innerWidth') and failure.locator('img[alt="Follow Leadz CRM"]').count()==1);screenshot(failure,'oauth-error-mobile.png');failure.close()
   page.close();page=owner.new_page()
   page.goto(BASE,wait_until='domcontentloaded');page.locator('#nav-integrations').click();expect(page.locator('#integration-connect-workspace')).to_be_visible();screenshot(page,'connections-desktop.png');page.locator('#nav-calendar').click();expect(page.locator('#calendar-workspace')).to_be_visible();page.get_by_role('button',name='Minhas agendas',exact=True).click();expect(page.locator('.ops-calendars-dialog')).to_contain_text('Google Comercial QA');page.keyboard.press('Escape');check('The full app navigates to native connections and calendars without replacing them with protocol forms')
   page.locator('#open-automation').click();expect(page.locator('#workflows-workspace')).to_be_visible();page.locator('.wf-flow-name').filter(has_text='Qualificação QA integrada').click();page.get_by_role('button',name='Testar',exact=True).click();dialog=page.locator('.wf-interactive-dialog');expect(dialog).to_be_visible();dialog.get_by_label('Modo de IA no teste').select_option('scripted');dialog.get_by_role('button',name='Iniciar teste interativo',exact=True).click();expect(dialog.locator('.wfi-state-bar')).to_contain_text('Aguardando a próxima mensagem');screenshot(page,'automation-interactive-desktop.png');check('The primary Testar button reaches the persistent test API in the actual application')
   page.set_viewport_size({'width':390,'height':844});check('The integrated interactive tester fits a mobile viewport',page.evaluate('document.documentElement.scrollWidth<=innerWidth') and dialog.bounding_box()['width']<=390);screenshot(page,'automation-interactive-mobile.png');page.keyboard.press('Escape')
   page.set_viewport_size({'width':1512,'height':982})
   api(owner,'/ai/providers/openai','PUT',{'token':'qa-fixture-token-not-a-real-credential'})
   photo=api(owner,'/quick-replies','POST',{'title':'Foto produto QA','body':'Foto autorizada','upload':{'name':'produto-qa.png','mime':'image/png','mode':'media','data':'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/ahoAAAAASUVORK5CYII='}},expected=201)
   secret_file=api(owner,'/quick-replies','POST',{'title':'Arquivo interno QA','body':'Não autorizado para envio','upload':{'name':'catálogo & ficha.pdf','mime':'application/pdf','mode':'document','data':'JVBERi0xLjc='}},expected=201)
   api(owner,f'/ai/agents/{agent_id}','PATCH',{'attachmentIds':[photo['id']]})
   selected=api(owner,f'/ai/agents/{agent_id}/test','POST',{'message':'Consegue me mandar uma foto?','attachments':[{'id':secret_file['id']}]})
   check('The individual agent endpoint loads the saved authorization and returns a local simulated photo',selected['attachmentId']==photo['id'] and selected['attachment']['name']=='produto-qa.png' and selected['attachment']['simulated'] is True)
   file_response=get(owner,selected['attachment']['url']);check('The selected photo preview resolves through the authenticated CRM media route',file_response.status==200 and file_response.headers.get('content-type')=='image/png')
   part=get(owner,selected['attachment']['url'],headers={'Range':'bytes=2-7'})
   beyond=get(owner,selected['attachment']['url'],headers={'Range':'bytes=10000-'})
   size=len(file_response.body())
   check('Authorized media returns the exact requested bytes and reports a range outside the object',part.status==206 and part.headers.get('content-range')==f'bytes 2-7/{size}' and part.body()==file_response.body()[2:8] and beyond.status==416 and beyond.headers.get('content-range')==f'bytes */{size}')
   document=get(owner,f"/api/media/{secret_file['audio_id']}",headers={'Range':'bytes=0-2'})
   check('A document uses a safe download disposition and preserves the Unicode name and whole file',document.status==200 and document.headers.get('content-type')=='application/octet-stream' and document.headers.get('content-disposition')=="attachment; filename*=UTF-8''cat%C3%A1logo%20%26%20ficha.pdf" and document.body()==b'%PDF-1.7')
   page.evaluate('window.openAgentStudio()');page.locator('.agent-list-card').filter(has_text='Qualificador QA').click();page.locator('#agent-tab-test').click();page.locator('#agent-test-input').fill('Consegue me mandar uma foto?');page.locator('#agent-test-send').click()
   preview=page.locator('#agent-test-log .agent-test-attachment');expect(preview).to_be_visible();expect(preview).to_contain_text('produto-qa.png');expect(preview).to_contain_text('Envio simulado');page.wait_for_function('() => document.querySelector(".agent-test-attachment img")?.naturalWidth > 0');check('The real agent test UI displays the authorized photo and identifies the simulated delivery')
   screenshot(page,'agent-photo-test-desktop.png')
   page.set_viewport_size({'width':390,'height':844});check('The attachment preview fits the mobile agent test',page.evaluate('document.documentElement.scrollWidth<=innerWidth'));screenshot(page,'agent-photo-test-mobile.png')
   page.set_viewport_size({'width':1512,'height':982});page.get_by_role('button',name='Novo atendimento',exact=True).click();expect(page.locator('#agent-test-log')).to_contain_text('Veja como seu agente responde')
   initial_message='Meu código é MEMORIA-COMPLETA-173. '+('Detalhe do início. '*75)
   page.locator('#agent-test-input').fill(initial_message);page.locator('#agent-test-send').click();expect(page.locator('#agent-test-log')).to_contain_text('Prefere receber a imagem ou o vídeo?')
   page.locator('#agent-test-input').fill('A imagem');page.locator('#agent-test-send').click();expect(page.locator('#agent-test-log')).to_contain_text('você escolheu a imagem que ofereci');check('A short reply uses the previous question from the complete server-side attendance')
   session_id=page.evaluate('Object.keys(sessionStorage).filter(key=>key.startsWith("follow-agent-test:")).map(key=>sessionStorage.getItem(key))[0]')
   for number in range(15):api(owner,f'/ai/agents/{agent_id}/test','POST',{'sessionId':session_id,'message':'Continuar atendimento '+str(number),'eventId':'memory-turn-'+str(number)})
   final=api(owner,f'/ai/agents/{agent_id}/test','POST',{'sessionId':session_id,'message':'Qual foi meu código inicial?'})
   check('The real endpoint retains the complete beginning after more than twelve turns without a 1000-character cut',final['testSession']['history'][0]['text']==initial_message.strip() and len(final['testSession']['history'])==36 and final['reply']=='Seu código inicial é MEMORIA-COMPLETA-173.')
   api(manager,f'/ai/agents/{agent_id}/test?sessionId={session_id}',expected=404);check('Another authenticated user cannot read or reuse the private agent attendance')
   page.reload();page.wait_for_function('() => typeof window.openAgentStudio==="function"');page.evaluate('() => window.openAgentStudio()');page.locator('.agent-list-card').filter(has_text='Qualificador QA').click();page.locator('#agent-tab-test').click();expect(page.locator('#agent-test-log')).to_contain_text('Seu código inicial é MEMORIA-COMPLETA-173.');check('Reloading the browser restores the full private attendance from the server')
   screenshot(page,'agent-full-memory-desktop.png');page.set_viewport_size({'width':390,'height':844});check('The complete attendance remains usable on mobile',page.evaluate('document.documentElement.scrollWidth<=innerWidth'));screenshot(page,'agent-full-memory-mobile.png')
   page.get_by_role('button',name='Novo atendimento',exact=True).click();expect(page.locator('#agent-test-log')).to_contain_text('Veja como seu agente responde');page.locator('#agent-test-input').fill('Qual foi meu código inicial?');page.locator('#agent-test-send').click();expect(page.locator('#agent-test-log')).to_contain_text('Você ainda não informou um código neste atendimento.');check('An explicitly new attendance starts clean without contaminating it with the previous session')
   api(owner,f'/ai/agents/{agent_id}','PATCH',{'attachmentIds':[]})
   denied=api(owner,f'/ai/agents/{agent_id}/test','POST',{'message':'Envie uma foto','attachments':[{'id':photo['id']}]});check('A forged test request cannot send a file after agent permission is removed',denied['attachmentId'] is None and 'attachment' not in denied)
   page.set_viewport_size({'width':1512,'height':982});page.locator('#open-contact-tools').click();central=page.locator('#contact-tools');expect(central).to_be_visible()
   central.locator('#contact-task').select_option('import')
   central.locator('input[type=file]').set_input_files({'name':'clientes.csv','mimeType':'text/csv','buffer':b'nome,telefone,email\r\n"Cliente, QA",5511900000199,qa-import@example.test\r\n'});central.locator('[data-action=import]').click();expect(central.locator('[role=status]')).to_contain_text('1 criados');central.locator('[data-action=import]').click();expect(central.locator('[role=status]')).to_contain_text('1 existentes')
   central.locator('#contact-task').select_option('export')
   with page.expect_download() as download:central.locator('[data-action=json]').click()
   exported=json.loads(Path(download.value.path()).read_text(encoding=ENCODING));check('CSV import preserves quoted names, deduplicates and exports the same contact in JSON',any(row['nome']=='Cliente, QA' and row['telefone']=='5511900000199' for row in exported))
   history=next(row['historico'] for row in exported if row['telefone']=='5511900000177')
   check('JSON exports all 85 chronological messages beyond the 80-message UI page',len(history)==85 and history[0]['texto'].startswith('Linha "0"') and history[-1]['texto'].startswith('Linha "84"'))
   check('JSON includes linked email from an authorized mailbox',any(m.get('assunto')=='Interesse comercial QA' for row in exported for m in row['historico']))
   with page.expect_download() as download:central.locator('[data-action=csv]').click()
   with Path(download.value.path()).open(encoding='utf-8-sig',newline='') as stream:csv_rows=list(csv.DictReader(stream))
   check('CSV preserves one row per message including quotes and multiline bodies',[r['texto'] for r in csv_rows if r['telefone']=='5511900000177']==[m['texto'] for m in history])
   check('Leads without messages are retained',any(r['telefone']=='5511900000199' and not r['texto'] for r in csv_rows))
   api(reader,'/contact-tools',expected=403)
   central.locator('#contact-task').select_option('create')
   central.locator('[name=nome]').fill('Contato manual QA');central.locator('[name=telefone]').fill('5511900000188');central.locator('[data-action=create]').click();expect(central).not_to_be_visible();check('Manual entry creates a WhatsApp lead',any(row['telefone']=='5511900000188' for row in api(owner,'/contact-tools')['rows']))
   check_contact_permissions(browser,owner,password,fixture['secondWorkspace'])
   check_live_authorization(browser,owner,manager,password)
   check('No unhandled browser error occurred',not errors)
   check('All provider operations used the injected transport and no external browser or network request ran',not remote and not any(row.get('blocked') for row in transport_calls()))
  except Exception as error:
   if args.screenshots is not None:
    if server_log.is_file():
     (args.screenshots/'server-failure.log').write_text(scrub(server_log.read_text(encoding=ENCODING)),encoding=ENCODING)
    if page is not None and not page.is_closed():
     try:screenshot(page,'failure.png',timeout=2000)
     except Exception:pass
   raise SystemExit('FAILED: '+scrub(error)) from None
  finally:
   server_resources.close()
   calls=transport_calls()
   blocked_server=sum(bool(row.get('blocked')) for row in calls)
   print(json.dumps({'passed':len(checks),'browserVersion':browser_version,'pageErrors':errors,
                     'externalRequests':bool(remote or blocked_server),'blockedBrowserRequests':len(remote),
                     'blockedServerRequests':blocked_server,
                     'fixtureProviderRequests':sum(bool(row.get('fixture')) for row in calls)}),flush=True)
