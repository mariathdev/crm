#!/usr/bin/env python3
"""Verify multitenant accounts, number selection and real observed CRM metrics.

Run: python tests/smoke/multichannel-workspace.py
By default a disposable local CRM starts with a synthetic owner and two attendants.
For an already provisioned local test fixture, use --url, --password-file and
--members-file. The private JSON file holds memberEmail, outsiderEmail and memberPassword.

Python Playwright and Chromium are optional development tools, not app dependencies.
All WhatsApp channels remain disabled. No provider, real number, email or external
integration is contacted. Passwords and session/capture tokens are never printed.
For external fixtures --password-file reads the test owner's password from a private file.
"""
import argparse
import atexit
from contextlib import ExitStack
from datetime import datetime, timedelta
import json
import os
from pathlib import Path
import re
import secrets
import socket
import subprocess
import tempfile
import time
from urllib.parse import parse_qs, urlparse
from urllib.request import urlopen
from zoneinfo import ZoneInfo
from playwright.sync_api import expect, sync_playwright

parser=argparse.ArgumentParser(description=__doc__)
parser.add_argument('--url')
parser.add_argument('--server-log',type=Path)
parser.add_argument('--password-file',type=Path)
parser.add_argument('--members-file',type=Path)
parser.add_argument('--chromium',default='/usr/bin/chromium')
parser.add_argument('--owner-email',default='proprietario@example.test')
parser.add_argument('--screenshots',type=Path)
parser.add_argument('--api-only',action='store_true')
args=parser.parse_args()
if args.url and not (args.members_file and args.password_file):
 parser.error('An external synthetic server requires --members-file and --password-file.')
if args.members_file and not args.url:
 parser.error('--members-file is only used with an existing local fixture URL.')
resources=ExitStack()
atexit.register(resources.close)
directory=Path(resources.enter_context(tempfile.TemporaryDirectory(prefix='follow-multichannel-')))
if not args.url:
 with socket.socket() as reserved:
  reserved.bind(('127.0.0.1',0))
  args.url='http://127.0.0.1:'+str(reserved.getsockname()[1])
base=args.url.rstrip('/');url=urlparse(base)
if url.scheme!='http' or url.hostname not in ('127.0.0.1','localhost'):parser.error('Use an isolated local HTTP server.')
if args.screenshots:args.screenshots.mkdir(parents=True,exist_ok=True)
password=args.password_file.read_text(encoding='utf-8').strip() if args.password_file else secrets.token_urlsafe(24)
other_password=secrets.token_urlsafe(24);owner_email=args.owner_email.strip().lower();prefix='MULTI-QA-'+secrets.token_hex(4)
checks=[];errors=[];secrets_to_hide=[password,other_password];identity=None;workspace=None

def stop_server(server):
 server.terminate()
 try:server.wait(timeout=10)
 except subprocess.TimeoutExpired:
  server.kill()
  server.wait()

if args.members_file:
 prepared=json.loads(args.members_file.read_text(encoding='utf-8'))
 member_email=prepared['memberEmail'];outsider_email=prepared['outsiderEmail'];other_password=prepared['memberPassword']
 secrets_to_hide.append(other_password)
else:
 root=Path(__file__).resolve().parents[2]
 fixture_dir=directory/'data'
 fixture_dir.mkdir(mode=0o700)
 member_email=prefix.lower()+'@example.test'
 outsider_email=prefix.lower()+'-other@example.test'
 # Seed identity and access before the HTTP process starts. Invitations and SMTP
 # delivery have their own end-to-end test in team-invitations.py.
 fixture="""
 import {createAuth} from './src/auth/index.js';
 let input='';for await(const chunk of process.stdin)input+=chunk;
 const data=JSON.parse(input);
 const auth=createAuth({directory:data.directory,ownerEmail:data.ownerEmail});
 const request={headers:{},socket:{remoteAddress:'127.0.0.1'}};
 const token=new URLSearchParams(new URL(auth.bootstrapUrl).hash.slice(1)).get('setup');
 const result=auth.setup({email:data.ownerEmail,password:data.password,token},request);
 const owner={...request,headers:{cookie:result.cookies.map(value=>value.split(';')[0]).join('; ')}};
 for(const email of data.members)auth.createTeamMember({name:'Atendente de teste',email,password:data.memberPassword,jobRole:'comercial'},owner);
 auth.close();
 """
 payload={'directory':str(fixture_dir),'ownerEmail':owner_email,'password':password,'members':[member_email,outsider_email],'memberPassword':other_password}
 seeded=subprocess.run(['node','--input-type=module','-e',fixture],input=json.dumps(payload),text=True,capture_output=True,cwd=root)
 if seeded.returncode:raise AssertionError('Could not provision the isolated identity fixture.')
 log=resources.enter_context((directory/'server.log').open('w'))
 env={**os.environ,'PORT':str(url.port),'DATA_DIR':str(fixture_dir),'CRM_BIND_ADDRESS':'127.0.0.1','CRM_OWNER_EMAIL':owner_email,'WHATSAPP_ENABLED':'0','CRM_LEGACY_SQLITE_CHARACTERIZATION':'1'}
 server=subprocess.Popen(['node','src/server.js'],cwd=root,env=env,stdout=log,stderr=subprocess.STDOUT)
 resources.callback(stop_server,server)
 deadline=time.monotonic()+60
 while time.monotonic()<deadline:
  if server.poll() is not None:raise AssertionError('Isolated CRM process stopped before readiness.')
  try:
   if urlopen(base+'/api/auth/status',timeout=.5).status==200:break
  except OSError:time.sleep(.2)
 else:raise AssertionError('The isolated CRM did not become ready.')

def scrub(value):
 value=str(value)
 for secret in secrets_to_hide:
  if secret:value=value.replace(secret,'[redacted]')
 return re.sub(r'/(capture|webhooks)/[^\s"?]+',r'/\1/[redacted]',value)

def check(name,condition=True):
 if not condition:raise AssertionError(name)
 checks.append(name);print(f'{len(checks):02d}. {name}',flush=True)

def api(ctx,path,method='GET',data=None,expected=200,headers=None,scope=True):
 h={}
 if scope and identity and workspace and not path.startswith('/auth/'):
  h.update({'x-workspace-id':workspace,'x-user-id':identity})
 if data is not None:h['Content-Type']='application/json'
 if headers:h.update(headers)
 response=ctx.request.fetch(base+'/api'+path,method=method,data=data,headers=h)
 allowed=[expected] if isinstance(expected,int) else expected
 if response.status not in allowed:
  raise AssertionError(f'{method} {path}: expected {allowed}, got {response.status}: {scrub(response.text())}')
 if response.headers.get('content-type','').startswith('application/json'):return response.json()
 return response.text()

def adopt(user):
 global identity,workspace
 identity=user['id'];workspace=user['workspaceId'];return user

def rows(value,key):return value.get(key,[]) if isinstance(value,dict) else value

def detail(ctx,lead_id):return api(ctx,f'/leads/{lead_id}')['lead']

def screenshot(page,name):
 if args.screenshots:
  page.evaluate('scrollTo(0,0)');page.screenshot(path=str(args.screenshots/(name+'.png')),full_page=True)

with sync_playwright() as p:
 browser=p.chromium.launch(executable_path=args.chromium,headless=True,args=['--no-sandbox'])
 ctx=browser.new_context(viewport={'width':1512,'height':982})
 anonymous=browser.new_context()
 try:
  check('Protected workspace API requires login',api(anonymous,'/board',expected=401)['code']=='authentication_required')
  status=api(ctx,'/auth/status')
  if not status['initialized']:
   if not args.server_log:raise AssertionError('--server-log is needed for first access')
   setup=re.search(re.escape(base)+r'/login#setup=([^\s]+)',args.server_log.read_text())
   if not setup:raise AssertionError('Fresh setup URL was not found in the private server log')
   token=setup.group(1);secrets_to_hide.append(token)
   user=adopt(api(ctx,'/auth/setup','POST',{'email':owner_email,'password':password,'token':token},expected=201)['user'])
  else:user=adopt(api(ctx,'/auth/login','POST',{'email':owner_email,'password':password})['user'])
  check('Owner session is scoped to its default company',workspace=='default' and user['workspaceRole']=='admin')
  check('Test instance disables every WhatsApp network connection',api(ctx,'/channel')['state']=='demo')
  accounts=api(ctx,'/accounts');check('Initial company appears in account picker',any(item['id']=='default' for item in accounts['workspaces']))
  team_result=api(ctx,'/team');check('Owner is an administrator in the local team',any(item['id']==identity and item['role']=='admin' for item in team_result['members']))
  member=next(item for item in team_result['members'] if item['email']==member_email)
  member_id=member['id'];check('Owner sees the provisioned attendant identity',bool(member_id) and member['role']=='agent')
  outsider=next(item for item in team_result['members'] if item['email']==outsider_email)
  check('Knowing a team ID cannot switch to an unconnected identity',api(ctx,'/auth/switch-user','POST',{'userId':outsider['id']},expected=403).get('error') is not None)
  initial=api(ctx,'/channels');check('Legacy primary number is preserved as an independent channel',any(item['id']=='primary' for item in initial['channels']))
  number=api(ctx,'/channels','POST',{'name':prefix+' Vendas'},expected=201);number_id=number['id']
  check('A company can add a second independent WhatsApp channel',len(api(ctx,'/channels')['channels'])>=2)
  api(ctx,'/channels/'+number_id,'PATCH',{'name':prefix+' Comercial','isDefault':True})
  check('Selecting another default number does not remove other channels',api(ctx,'/channels')['defaultChannelId']==number_id)
  tracking=api(ctx,'/tracking');capture_url=tracking['url'];secrets_to_hide.append(urlparse(capture_url).path)
  phone='5511'+str(int(time.time()*1000))[-9:]
  captured=anonymous.request.post(capture_url,data={'phone':phone,'name':prefix+' Origem A','email':'capture@example.test','utm_source':'google','utm_medium':'cpc','utm_campaign':prefix,'utm_content':'creative-a','eventId':prefix+'-capture'})
  check('A form captures a real lead with UTMs without a paired WhatsApp',captured.status==202)
  lead_id=captured.json()['leadId'];lead=detail(ctx,lead_id)
  check('Traffic acquisition is stored in structured first-touch fields',lead['attribution']['firstTouch']['utm_source']=='google' and lead['attribution']['firstTouch']['utm_campaign']==prefix)
  api(ctx,f'/leads/{lead_id}','PATCH',{'traffic':{'utm_source':'instagram','utm_medium':'paid_social','utm_campaign':prefix+'-return','eventId':prefix+'-return'}})
  lead=detail(ctx,lead_id)
  check('A later touch preserves original acquisition and updates last-touch',lead['attribution']['firstTouch']['utm_source']=='google' and lead['attribution']['lastTouch']['utm_source']=='instagram')
  check('Explicit offline outgoing number is rejected instead of falling back',api(ctx,f'/leads/{lead_id}','POST',{'body':'Não deve ser enviado','channelId':number_id},expected=409).get('error') is not None)
  check('Rejected offline delivery does not create a false sent message',not api(ctx,f'/leads/{lead_id}')['messages'])
  agent=api(ctx,'/ai/agents','POST',{'name':prefix+' Agente','provider':'openai','enabled':False},expected=201)
  demo=api(ctx,'/demo/inbound','POST',{'name':prefix+' Conversa','address':prefix.lower(),'body':'Olá, quero conhecer as soluções.'},expected=201)
  demo_id=demo['id'];api(ctx,f'/leads/{demo_id}','PATCH',{'assignment':{'userId':member_id}})
  flow=api(ctx,'/workflows','POST',{'name':prefix+' Temporizador','enabled':True,'trigger':{'type':'manual'},'graph':{'start':'tag','nodes':[
   {'id':'tag','type':'tag','label':prefix,'next':'delay'},
   {'id':'delay','type':'delay','seconds':1,'next':'stage'},
   {'id':'stage','type':'stage','stageId':'qualificacao','next':'reply'},
   {'id':'reply','type':'message','body':'Resposta automática de demonstração'}]}},expected=201)
  run=api(ctx,'/workflows/'+flow['id']+'/run','POST',{'leadId':demo_id},expected=201)
  check('Workflow timer persists a pending continuation',run['status']=='waiting_delay')
  deadline=time.monotonic()+6
  while time.monotonic()<deadline:
   if any(item['direction']=='out' for item in api(ctx,f'/leads/{demo_id}')['messages']):break
   time.sleep(.2)
  metrics=api(ctx,f'/leads/{demo_id}/metrics',headers=None)
  check('Automation replies do not masquerade as a human response',metrics['firstResponseSeconds'] is None and metrics['humanMessages']==0)
  api(ctx,f'/leads/{demo_id}','POST',{'body':'Resposta humana registrada no CRM.'},expected=201)
  metrics=api(ctx,f'/leads/{demo_id}/metrics')
  check('Human response time is observed from actual sent messages',metrics['firstResponseSeconds'] is not None and metrics['responseSamples']>=1 and metrics['humanMessages']==1)
  api(ctx,f'/leads/{demo_id}','PATCH',{'stage':'proposta'})
  api(ctx,f'/leads/{demo_id}','PATCH',{'outcome':{'status':'won','value':1500}})
  first_dashboard=api(ctx,'/dashboard?includeDemo=true')
  check('Dashboard uses real response samples and recorded conversion events',first_dashboard['summary']['responseSamples']>=1 and first_dashboard['summary']['won']>=1)
  check('Owner is identified in attendant performance',any(row['id']=='owner' and row['humanMessages']>=1 for row in first_dashboard['attendants']))
  check('UTMs do not fabricate ad-spend or traffic click metrics',all(first_dashboard['traffic'][field] is None for field in ['adSpend','impressions','clicks','roas']))
  check('Pending leads are separate from explicitly lost leads',first_dashboard['summary']['open']>=1)
  export=api(ctx,'/dashboard/export?includeDemo=true');check('Dashboard CSV exports captured lead information',prefix in export and 'Lead' in export)
  other_company=api(ctx,'/accounts','POST',{'name':prefix+' Empresa B'},expected=201)['workspace'];company_b=other_company['id']
  old_owner=identity;old_workspace=workspace
  user=adopt(api(ctx,'/accounts/switch','POST',{'workspaceId':company_b})['user'])
  check('Switching company updates the authenticated session scope',workspace==company_b)
  check('Other company has no contacts from the previous company',not api(ctx,'/board')['leads'])
  check('AI credentials and agents are isolated between companies',not api(ctx,'/ai/agents') and not any(row['configured'] for row in api(ctx,'/ai/providers')))
  check('Workflows are isolated between companies',not api(ctx,'/workflows'))
  check('Each company starts with its own channel catalog',len(api(ctx,'/channels')['channels'])==1)
  check('A foreign company agent ID is not readable',api(ctx,'/ai/agents/'+agent['id'],expected=404).get('error') is not None)
  check('Stale workspace tab cannot read the new company through old headers',api(ctx,'/board',headers={'x-workspace-id':old_workspace},expected=409).get('code')=='workspace_changed')
  company_demo=api(ctx,'/demo/inbound','POST',{'name':prefix+' Empresa B contato','address':prefix.lower(),'body':'Outro contexto de empresa.'},expected=201)
  check('Same customer identity has an independent record in another company',company_demo['name']==prefix+' Empresa B contato')
  # Public capture capability remains bound to its URL, never to the active browser's company.
  repeated=anonymous.request.post(capture_url,data={'phone':phone,'name':prefix+' Origem A','utm_source':'newsletter','utm_medium':'email','eventId':prefix+'-capture-2'})
  check('Public attribution URL receives into its owning company while another company is selected',repeated.status==202 and not any(row['channel']=='whatsapp' for row in api(ctx,'/board')['leads']))
  user=adopt(api(ctx,'/accounts/switch','POST',{'workspaceId':'default'})['user'])
  check('Returning to the original company restores its unified lead panel',any(row['id']==lead_id and row['name']==prefix+' Origem A' for row in api(ctx,'/board')['leads']))
  connected=api(ctx,'/auth/connect','POST',{'email':member_email,'password':other_password})
  check('Connecting another identity does not change the active user',api(ctx,'/auth/me')['user']['id']=='owner' and any(row['id']==member_id for row in connected['accounts']))
  user=adopt(api(ctx,'/auth/switch-user','POST',{'userId':member_id})['user'])
  check('An already validated identity can switch without another password',user['id']==member_id and user['workspaceRole']=='agent')
  check('Stale user tab is rejected rather than mutating under another identity',api(ctx,'/board',headers={'x-user-id':'owner'},expected=409).get('code')=='session_changed')
  check('Attendant cannot manage number connections',api(ctx,'/channels','POST',{'name':'Não autorizado'},expected=403).get('error') is not None)
  check('Attendant cannot invite users with administrative access',api(ctx,'/team/invitations','POST',{'name':'Não autorizado','email':'unauthorized@example.test','jobRole':'administrador','permissions':['team.manage']},expected=403).get('error') is not None)
  check('Workspace membership is checked when switching companies',api(ctx,'/accounts/switch','POST',{'workspaceId':company_b},expected=403).get('error') is not None)
  api(ctx,'/demo/inbound','POST',{'name':prefix+' Conversa','address':prefix.lower(),'body':'Tenho mais uma dúvida.'},expected=201)
  api(ctx,f'/leads/{demo_id}','POST',{'body':'Outro atendente responde com autoria própria.'},expected=201)
  second_dashboard=api(ctx,'/dashboard?includeDemo=true')
  check('Messages from distinct attendants are credited to their actual authors',any(row['id']==member_id and row['humanMessages']>=1 for row in second_dashboard['attendants']))
  if not args.api_only:
   page=ctx.new_page();page.on('pageerror',lambda error:errors.append(str(error)));page.goto(base,wait_until='domcontentloaded')
   expect(page.locator('#page-title')).to_contain_text('Caixa de entrada');check('Integrated authenticated workspace loads without a mocked backend')
   page.locator('#nav-dashboard').click();expect(page.locator('#dashboard-workspace')).to_be_visible();expect(page.locator('#dashboard-workspace')).to_contain_text('Leads recebidos');check('Dashboard navigation renders the metrics workspace')
   screenshot(page,'01-dashboard')
   page.evaluate("window.openAccountCenter('users')");expect(page.locator('#account-center')).to_be_visible();expect(page.locator('#account-center')).to_contain_text(owner_email);check('Account center exposes connected identity switching')
   page.locator('#account-center').evaluate('(dialog)=>dialog.close()')
   page.locator('#nav-inbox').click();page.select_option('#channel-filter','demo');page.locator('#chat-list .card').filter(has_text=prefix+' Conversa').click()
   expect(page.locator('#lead-profile')).to_be_visible();check('Chat exposes assignment, attribution and outcome profile')
   page.set_viewport_size({'width':390,'height':844});page.locator('#nav-toggle').click();page.locator('#nav-dashboard').click();expect(page.locator('#dashboard-workspace')).to_be_visible();check('Mobile dashboard has no horizontal document overflow',page.locator('body').evaluate('(el)=>el.scrollWidth===innerWidth'))
   screenshot(page,'02-mobile-dashboard');page.close()
  api(ctx,'/auth/logout','POST',{})
  check('Logout invalidates the current identity session',api(ctx,'/auth/me',expected=401).get('code')=='authentication_required')
  remaining=api(ctx,'/auth/connected');check('Other connected identity remains available after current logout',any(row['id']=='owner' for row in remaining['accounts']) and not any(row['id']==member_id for row in remaining['accounts']))
  user=adopt(api(ctx,'/auth/switch-user','POST',{'userId':'owner'})['user'])
  check('Remaining connected identity can enter from the logged-out browser',user['id']=='owner')
  api(ctx,'/auth/logout-all','POST',{})
  check('Logout all clears the browser bundle as well as the active session',not api(ctx,'/auth/connected')['accounts'])
  check('An ended bundle cannot switch to any previous identity',api(ctx,'/auth/switch-user','POST',{'userId':'owner'},expected=(401,403)).get('error') is not None)
  check('No JavaScript runtime errors were observed',not errors)
  print(json.dumps({'passed':len(checks),'pageErrors':errors},ensure_ascii=False))
 except Exception as error:
  print('FAILED: '+scrub(error),flush=True)
  raise SystemExit(1)
 finally:
  anonymous.close();ctx.close();browser.close()
