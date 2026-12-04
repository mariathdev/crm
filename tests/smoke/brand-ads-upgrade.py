#!/usr/bin/env python3
"""Real local-server/browser QA for the Follow Leadz CRM 1.5 brand and ads settings.

Run: python tests/smoke/brand-ads-upgrade.py [--port 0] [--screenshots /tmp/follow-brand-ads-qa]
Requires Python Playwright and Chromium. Generates a private, temporary installation,
disables WhatsApp, keeps conversion delivery globally disabled, and blocks outbound
Node HTTPS/fetch calls in a temporary preload. No real ads, email or AI account is used.
"""
import argparse
from datetime import datetime, timedelta, timezone
import json
import os
from pathlib import Path
import re
import secrets
import socket
import subprocess
import tempfile
import time
from urllib.parse import urlparse
from urllib.request import urlopen
from playwright.sync_api import sync_playwright, expect

ROOT=Path(__file__).resolve().parents[2]
OWNER='proprietario@example.test'
parser=argparse.ArgumentParser(description=__doc__)
parser.add_argument('--port',type=int,default=0)
parser.add_argument('--screenshots',type=Path)
parser.add_argument('--chromium',default='/usr/bin/chromium')
args=parser.parse_args()
checks=[]; private=[]; errors=[]; remote=[]

def scrub(value):
 text=str(value)
 for secret in private:text=text.replace(secret,'[redacted]')
 return re.sub(r'#(?:setup|token)=[^\s\"<>]+','#token=[redacted]',text)

def check(name,condition=True):
 if not condition:raise AssertionError(name)
 checks.append(name);print(f'{len(checks):02d}. {name}',flush=True)

def api(context,path,method='GET',data=None,expected=200):
 response=context.request.fetch(BASE+'/api'+path,method=method,data=data,timeout=20000)
 statuses=[expected] if isinstance(expected,int) else list(expected)
 if response.status not in statuses:raise AssertionError(f'{method} {path}: expected {statuses}, got {response.status}: {scrub(response.text())}')
 return response.json()

def login(browser,email,password):
 context=browser.new_context(viewport={'width':1512,'height':982})
 api(context,'/auth/login','POST',{'email':email,'password':password})
 return context

def protect_browser(context):
 def route(request):
  host=urlparse(request.request.url).hostname
  if host not in ('localhost','127.0.0.1'):
   remote.append(request.request.url.split('?')[0]);request.abort();return
  request.continue_()
 context.route('**/*',route)

def shot(page,name):
 if args.screenshots:
  args.screenshots.mkdir(parents=True,exist_ok=True)
  page.screenshot(path=str(args.screenshots/name),full_page=False)

def no_overflow(page):return page.evaluate('document.documentElement.scrollWidth <= window.innerWidth + 1')

def opened(page,nav,workspace):
 menu=page.locator('#nav-toggle')
 if menu.is_visible() and menu.get_attribute('aria-expanded')=='false':
  menu.click()
  expect(menu).to_have_attribute('aria-expanded','true')
 page.locator(nav).click();expect(page.locator(workspace)).to_be_visible(timeout=12000)
 page.wait_for_timeout(150)

if args.port:port=args.port
else:
 with socket.socket() as candidate:candidate.bind(('127.0.0.1',0));port=candidate.getsockname()[1]
BASE=f'http://127.0.0.1:{port}'
fixture=r'''
import {createAuth} from './src/auth/index.js';
import {openCrm} from './src/crm.js';
import {join} from 'node:path';
let raw='';for await(const chunk of process.stdin)raw+=chunk;const data=JSON.parse(raw);
const auth=createAuth({directory:data.directory,ownerEmail:data.owner}),request={headers:{},socket:{remoteAddress:'127.0.0.1'}};
const token=new URLSearchParams(new URL(auth.bootstrapUrl).hash.slice(1)).get('setup');
const owner=auth.setup({email:data.owner,password:data.password,token},request);
const authorized={headers:{cookie:owner.cookies.map(value=>value.split(';')[0]).join('; ')},socket:request.socket};
const people={};for(const [key,permissions]of Object.entries({reader:['ads.view','leads.view','inbox.view','channels.view'],restricted:['leads.view','inbox.view','channels.view'],manager:['ads.manage','integrations.manage']}))people[key]=auth.createTeamMember({name:'QA '+key,email:key+'@example.test',jobRole:'sdr',permissions,password:data.password},authorized).member;
const crm=openCrm(join(data.directory,'inbox.sqlite'),{externalAutomations:true});
const lead=crm.captureLead({channel:'demo',address:'brand-qa-one',name:'Oportunidade B2B QA',email:'lead-qa@example.test',traffic:{utm_source:'meta',utm_medium:'cpc',utm_campaign:'bluevechub-b2b',fbclid:'qa-click-not-real'}});
crm.assignLead(lead.id,{id:people.reader.id,name:people.reader.name});crm.receive({channel:'demo',address:'brand-qa-one',name:'Oportunidade B2B QA',body:'Olá! Gostaria de conhecer as soluções B2B da Bluevechub. Podemos agendar uma demonstração?',externalId:'brand-qa-inbound',suppressAutomation:true});
const other=crm.captureLead({channel:'demo',address:'brand-qa-two',name:'Outro contato QA',email:'other-qa@example.test'});crm.assignLead(other.id,{id:people.restricted.id,name:people.restricted.name});
crm.setOutcome(lead.id,{outcome:'won',value:1200});
process.stdout.write(JSON.stringify({people:Object.fromEntries(Object.entries(people).map(([key,value])=>[key,{id:value.id,email:value.email}])),leadId:lead.id,otherLeadId:other.id}));crm.close();auth.close();
'''
with tempfile.TemporaryDirectory(prefix='follow-brand-ads-qa-') as temporary:
 directory=Path(temporary);os.chmod(directory,0o700);data_dir=directory/'data';password=secrets.token_urlsafe(28);private.append(password)
 seeded=subprocess.run(['node','--input-type=module','-e',fixture],cwd=ROOT,input=json.dumps({'directory':str(data_dir),'owner':OWNER,'password':password}),text=True,capture_output=True)
 if seeded.returncode:raise RuntimeError(scrub(seeded.stderr))
 records=json.loads(seeded.stdout);calls=directory/'outbound.log';calls.write_text('')
 preload=directory/'block-outbound.mjs'
 preload.write_text("import https from 'node:https';import {syncBuiltinESMExports} from 'node:module';import {appendFileSync} from 'node:fs';const record=()=>{appendFileSync("+json.dumps(str(calls))+",'blocked outbound request\\n');throw new Error('Outbound provider requests disabled in isolated QA');};https.request=record;https.get=record;globalThis.fetch=record;syncBuiltinESMExports();")
 log_path=directory/'server.log'
 with log_path.open('w') as output:
  server=subprocess.Popen(['node','--import',preload.as_uri(),'src/server.js'],cwd=ROOT,env={**os.environ,'DATA_DIR':str(data_dir),'PORT':str(port),'WHATSAPP_ENABLED':'0', 'CRM_LEGACY_SQLITE_CHARACTERIZATION': '1'},stdout=output,stderr=output)
  try:
   for _ in range(150):
    if server.poll() is not None:raise RuntimeError('Isolated test server exited: '+scrub(log_path.read_text()))
    try:
     if urlopen(BASE+'/api/auth/status',timeout=.5).status==200:break
    except Exception:time.sleep(.1)
   else:raise RuntimeError('Isolated test server did not start')
   with sync_playwright() as p:
    browser=p.chromium.launch(executable_path=args.chromium,headless=True,args=['--no-sandbox'])
    owner=login(browser,OWNER,password);reader=login(browser,records['people']['reader']['email'],password);restricted=login(browser,records['people']['restricted']['email'],password);manager=login(browser,records['people']['manager']['email'],password);anonymous=browser.new_context(viewport={'width':1512,'height':982})
    for context in (owner,reader,restricted,manager,anonymous):protect_browser(context)
    page=owner.new_page();page.on('pageerror',lambda error:errors.append(scrub(error)))
    login_page=anonymous.new_page();login_page.on('pageerror',lambda error:errors.append(scrub(error)));login_page.goto(BASE+'/login');expect(login_page.locator('#access-form')).to_be_visible();login_page.evaluate('document.fonts.ready')
    login_family = login_page.locator('#access-title').evaluate('(node) => getComputedStyle(node).fontFamily.split(",")[0]')
    check('Login loads the official variable Noto Sans font', login_family.strip('"') == 'Noto Sans Login' and login_page.evaluate("""[...document.fonts].some(face => face.family.replaceAll('"', '') === 'Noto Sans Login' && face.status === 'loaded')"""))
    check('Public login styling and icon assets are available',all(anonymous.request.get(BASE+path).status==200 for path in ['/brand-system.css','/brand/crm-favicon.ico','/brand/crm-icon-180.png','/brand/noto-sans-regular.woff']))
    for asset, mime in (
     ('conversa-grande.webp', 'image/webp'), ('conversa-compacta.webp', 'image/webp'),
     ('login-simbolo.svg', 'image/svg+xml'), ('noto-sans-latin-variable.woff2', 'font/woff2'),
    ):
     response=anonymous.request.get(BASE+'/brand/'+asset)
     check('Public login asset has the expected media type: '+asset,
           response.status==200 and response.headers.get('content-type')==mime)
    check('The app uses the official blue and navy brand tokens',login_page.evaluate("getComputedStyle(document.documentElement).getPropertyValue('--fl-primary').trim().toLowerCase()")=='#2463f4' and login_page.evaluate("getComputedStyle(document.documentElement).getPropertyValue('--fl-navy').trim().toLowerCase()")=='#0c1738')
    shot(login_page,'login-desktop.png');login_page.set_viewport_size({'width':390,'height':844});check('Login fits a 390px screen',no_overflow(login_page));shot(login_page,'login-mobile.png')
    for served,reference in [('crm-logo.svg','02_Vetores_SVG/Follow_Leadz_CRM_Fundo_Claro.svg'),('crm-logo-dark.svg','02_Vetores_SVG/Follow_Leadz_CRM_Fundo_Escuro.svg'),('crm-mark.svg','02_Vetores_SVG/Follow_Leadz_CRM_Icone.svg')]:
     expected=Path('/workspace/brand-reference-150')/reference
     if expected.exists():check('Official asset is preserved byte for byte: '+served,owner.request.get(BASE+'/brand/'+served).body()==expected.read_bytes())
    page.goto(BASE);expect(page.locator('#nav-inbox')).to_be_visible();page.evaluate('document.fonts.ready');check('Authenticated application loads Noto Sans','Noto Sans' in page.locator('body').evaluate('(node)=>getComputedStyle(node).fontFamily'));page.locator('#channel-filter').select_option('all');page.evaluate('(id)=>window.crmOpenLead(id)',records['leadId']);expect(page.locator('#lead-name')).to_have_text('Oportunidade B2B QA')
    expect(page.locator('#lead-ads-conversions-panel summary')).to_be_visible()
    check('Opening a lead directly loads its conversion history before visiting the ads menu')
    check('The historical sale is not retroactively queued on upgrade',api(owner,'/ads-conversions')['settings']['enabled'] is False and not api(owner,'/ads-conversions')['deliveries'])
    due=(datetime.now(timezone.utc)+timedelta(days=2)).isoformat()
    api(owner,'/tasks','POST',{'title':'Revisar oportunidade B2B QA','leadId':records['leadId'],'dueAt':due},201)
    api(owner,'/company-profile','PUT',{'name':'Bluevechub QA','description':'Empresa de validação visual','services':'Soluções B2B e B2C','billingModels':'Mensalidade e implantação','shareWithAgents':False})
    for nav,workspace,name in [('#nav-dashboard','#dashboard-workspace','dashboard'),('#nav-inbox','#inbox','inbox'),('#nav-board','#board','pipeline'),('#nav-ai','#agents-workspace','agents'),('#open-automation','#workflows-workspace','automations'),('#nav-email','#email-workspace','email'),('#nav-calendar','#calendar-workspace','calendar'),('#nav-tasks','#tasks-workspace','tasks'),('#nav-company','#company-workspace','company'),('#nav-team','#team-workspace','team'),('#nav-ads-conversions','#ads-conversions-workspace','ads')]:
     opened(page,nav,workspace);check('Desktop workspace fits and remains usable: '+name,no_overflow(page));check('One navigation item is selected: '+name,page.locator('.nav-item[aria-current=page]').count()==1);
     if name in ('inbox','pipeline','agents','automations','company','ads'):shot(page,name+'-desktop.png')
    page.get_by_role('button',name='Contas conectadas',exact=True).click()
    expect(page.get_by_role('button',name='Configuração avançada',exact=True)).to_be_visible();page.get_by_role('button',name='Configuração avançada',exact=True).click();dialog=page.locator('.ads-connection-dialog');expect(dialog).to_be_visible();dialog.locator('#ads-connection-name').fill('Meta · Bluevechub B2B QA');dialog.get_by_label('ID do conjunto de dados / pixel *',exact=True).fill('123456789012345');dialog.get_by_label('Token de acesso *',exact=True).fill('qa-private-token-not-real');private.append('qa-private-token-not-real')
    page.evaluate("document.dispatchEvent(new Event('crm:data-updated'))");page.wait_for_timeout(1000);expect(dialog.locator('#ads-connection-name')).to_have_value('Meta · Bluevechub B2B QA');check('Live data refresh preserves an unfinished connection draft')
    dialog.get_by_role('button',name='Criar conexão',exact=True).click();expect(dialog).not_to_be_visible();expect(page.locator('#ads-conversions-workspace')).to_contain_text('Meta · Bluevechub B2B QA');connection=next(row for row in api(owner,'/ads-conversions')['connections'] if row['name']=='Meta · Bluevechub B2B QA');check('The panel creates a persisted, disabled Meta connection without exporting a sale',connection['enabled'] is False and api(owner,'/ads-conversions')['settings']['enabled'] is False and 'qa-private-token-not-real' not in json.dumps(connection))
    page.get_by_role('button',name='Configurar',exact=True).click();dialog=page.locator('.ads-connection-dialog');expect(dialog.get_by_label('Token de acesso *',exact=True)).to_have_value('');check('Saved credentials never repopulate editable fields');dialog.get_by_role('button',name='Cancelar',exact=True).click()
    page.get_by_role('button',name='Regras de conversão',exact=True).click();page.get_by_role('button',name='Nova regra',exact=True).click();rule=page.locator('.ads-rule-card');rule.locator('[data-rule-name]').fill('Campanha B2B QA');rule.locator('[data-condition-field]').select_option('utm_campaign');rule.locator('[data-condition-operator]').select_option('contains');rule.locator('[data-condition-value]').fill('bluevechub-b2b');page.evaluate("document.dispatchEvent(new Event('crm:data-updated'))");page.wait_for_timeout(900);expect(rule.locator('[data-rule-name]')).to_have_value('Campanha B2B QA');page.get_by_role('button',name='Salvar regras de conversão',exact=True).click();expect(page.locator('.ads-feedback').first).to_contain_text('Regras salvas');check('Routing rules preserve unsaved drafts and persist UTM conditions',api(owner,'/ads-conversions')['rules'][0]['conditions'][0]['field']=='utm_campaign')
    page.get_by_role('button',name='Simular regras salvas',exact=True).click();preview=page.locator('.ads-preview-dialog');preview.locator('#ads-preview-lead').select_option(str(records['leadId']));preview.get_by_role('button',name='Simular conversão',exact=True).click();expect(preview.locator('.ads-preview-result')).to_be_visible();expect(preview.locator('.ads-preview-result')).to_contain_text('nenhum envio realizado');check('Routing preview is a dry run and explains a disabled destination',not api(owner,'/ads-conversions')['deliveries']);shot(page,'ads-preview-desktop.png');preview.get_by_role('button',name='Cancelar',exact=True).click()
    # Enabling a connection while the global switch stays off allows a positive dry run only.
    api(owner,'/ads-conversions/connections/'+connection['id'],'PATCH',{'enabled':True});positive=api(owner,'/ads-conversions/preview','POST',{'leadId':records['leadId']});check('UTM rules select the intended ad account in a positive simulation',positive.get('connection',{}).get('id')==connection['id'] and positive.get('dryRun') is True and not positive.get('blockedReasons'));page.get_by_role('button',name='Simular regras salvas',exact=True).click();preview=page.locator('.ads-preview-dialog');preview.locator('#ads-preview-lead').select_option(str(records['leadId']));preview.get_by_role('button',name='Simular conversão',exact=True).click();expect(preview.locator('.ads-preview-result')).to_contain_text('Meta · Bluevechub B2B QA');shot(page,'ads-preview-desktop.png');preview.get_by_role('button',name='Cancelar',exact=True).click()
    api(owner,'/ads-conversions/connections/'+connection['id'],'PATCH',{'enabled':False});check('No raw customer identifier or token is exposed by previews','lead-qa@example.test' not in json.dumps(positive) and 'qa-private-token-not-real' not in json.dumps(positive) and 'qa-click-not-real' not in json.dumps(positive))
    page.get_by_role('button',name='Opções de envio',exact=True).click();options=page.locator('dialog[open]');options.get_by_label('Moeda padrão',exact=True).fill('USD');options.get_by_role('button',name='Salvar opções',exact=True).click();expect(options).to_have_count(0);check('Sending options save a changed currency without activating delivery',api(owner,'/ads-conversions')['settings']['currency']=='USD' and api(owner,'/ads-conversions')['settings']['enabled'] is False);api(owner,'/ads-conversions/settings','PUT',{'currency':'BRL'})
    page.get_by_role('button',name='Contas conectadas',exact=True).click()
    page.get_by_role('button',name='Configuração avançada',exact=True).click();google=page.locator('.ads-connection-dialog');google.locator('#ads-connection-provider').select_option('google');expect(google.locator('#ads-google-mode')).to_have_value('datamanager');expect(google.locator('#ads-developerToken')).not_to_be_visible();check('A new Google connection defaults to Data Manager without a required developer token',not google.locator('#ads-developerToken').evaluate('(node)=>node.required'));google.locator('#ads-google-mode').select_option('legacy');expect(google.locator('#ads-developerToken')).to_be_visible();check('Legacy Google access explicitly requires its developer token',google.locator('#ads-developerToken').evaluate('(node)=>node.required'));google.locator('#ads-google-mode').select_option('datamanager');google.locator('#ads-connection-name').fill('Google · B2B QA');google.locator('#ads-customerId').fill('1234567890');google.locator('#ads-conversionActionId').fill('123456789');google.locator('#ads-clientId').fill('qa-client-id.apps.googleusercontent.com');google.get_by_label('Client secret OAuth *',exact=True).fill('qa-client-secret-not-real');google.get_by_label('Refresh token OAuth *',exact=True).fill('qa-refresh-token-not-real');private.extend(['qa-client-secret-not-real','qa-refresh-token-not-real']);google.get_by_role('button',name='Criar conexão',exact=True).click();expect(google).to_have_count(0);google_dto=next(row for row in api(owner,'/ads-conversions')['connections'] if row['name']=='Google · B2B QA');check('A disabled Google Data Manager connection persists without calling OAuth or ads APIs',google_dto['mode']=='datamanager' and google_dto['enabled'] is False and 'qa-refresh-token-not-real' not in json.dumps(google_dto));
    api(reader,'/ads-conversions/connections','POST',{'name':'Forbidden'},403);api(restricted,'/ads-conversions',expected=403);api(reader,'/ads-conversions/deliveries?leadId='+str(records['otherLeadId']),expected=404);check('Ad history and configuration enforce capabilities and independent lead visibility')
    viewer=reader.new_page();viewer.on('pageerror',lambda error:errors.append(scrub(error)));viewer.goto(BASE);opened(viewer,'#nav-ads-conversions','#ads-conversions-workspace');expect(viewer.get_by_role('button',name='Configuração avançada',exact=True)).to_have_count(0);expect(viewer.get_by_role('button',name='Regras de conversão',exact=True)).to_have_count(0);viewer.get_by_role('button',name='Contas conectadas',exact=True).click();expect(viewer.get_by_role('button',name='Configurar',exact=True)).to_have_count(0);check('Ad viewers see connection names and history without configuration controls');shot(viewer,'ads-readonly-desktop.png')
    blocked=restricted.new_page();blocked.goto(BASE);expect(blocked.locator('#nav-inbox')).to_be_visible();expect(blocked.locator('#nav-ads-conversions')).not_to_be_visible();check('Users without ad capabilities do not see the traffic menu')
    only_manager=manager.new_page();only_manager.on('pageerror',lambda error:errors.append(scrub(error)));only_manager.goto(BASE);opened(only_manager,'#nav-ads-conversions','#ads-conversions-workspace');only_manager.get_by_role('button',name='Contas conectadas',exact=True).click();expect(only_manager.get_by_role('button',name='Configuração avançada',exact=True)).to_be_visible();check('Explicit ad management opens the panel without requiring an additional ad-view checkbox')
    page.set_viewport_size({'width':390,'height':844})
    for nav,workspace,name in [('#nav-inbox','#inbox','inbox'),('#nav-dashboard','#dashboard-workspace','dashboard'),('#nav-ai','#agents-workspace','agents'),('#open-automation','#workflows-workspace','automations'),('#nav-email','#email-workspace','email'),('#nav-calendar','#calendar-workspace','calendar'),('#nav-tasks','#tasks-workspace','tasks'),('#nav-company','#company-workspace','company'),('#nav-team','#team-workspace','team'),('#nav-ads-conversions','#ads-conversions-workspace','ads')]:
     opened(page,nav,workspace);check('Mobile workspace fits a 390px screen: '+name,no_overflow(page));
     if name in ('ads','tasks','company'):shot(page,name+'-mobile.png')
    page.get_by_role('button',name='Contas conectadas',exact=True).click()
    page.get_by_role('button',name='Configuração avançada',exact=True).click();dialog=page.locator('.ads-connection-dialog');expect(dialog).to_be_visible();check('Connection form stays inside the mobile viewport',dialog.evaluate('(node)=>{const box=node.getBoundingClientRect();return box.left>=0&&box.right<=window.innerWidth+1&&box.top>=0&&box.bottom<=window.innerHeight+1;}'));shot(page,'ads-connection-mobile.png');dialog.get_by_role('button',name='Cancelar',exact=True).click()
    check('The browser reported no unhandled JavaScript errors',not errors);check('No external browser or provider request was attempted',not remote and not calls.read_text());check('Conversion delivery remains disabled at the end of QA',api(owner,'/ads-conversions')['settings']['enabled'] is False)
    browser.close()
   print(json.dumps({'passed':len(checks),'pageErrors':errors,'externalRequests':remote,'providerRequests':0}),flush=True)
  except Exception as error:
   print('FAILED: '+scrub(error),flush=True);raise
  finally:
   server.terminate()
   try:server.wait(timeout=8)
   except subprocess.TimeoutExpired:server.kill();server.wait()
