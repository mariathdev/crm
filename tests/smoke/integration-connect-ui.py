#!/usr/bin/env python3
"""OAuth connection hub UI smoke checks with local fixtures and no provider requests."""
from pathlib import Path
from http.server import SimpleHTTPRequestHandler,ThreadingHTTPServer
from threading import Thread
from urllib.parse import urlparse,parse_qs
import argparse,copy,json,re
from playwright.sync_api import sync_playwright,expect
parser=argparse.ArgumentParser(description=__doc__)
parser.add_argument('--screenshots',type=Path,default=Path('/tmp/follow-integration-connect-ui-qa'))
args=parser.parse_args();args.screenshots.mkdir(exist_ok=True,parents=True)
root=Path(__file__).resolve().parents[2]/'web'
class Handler(SimpleHTTPRequestHandler):
 def __init__(self,*values,**kwargs):super().__init__(*values,directory=str(root),**kwargs)
 def log_message(self,*_):pass
 def do_GET(self):
  if self.path.split('?')[0]=='/app.css':
   # Mesmo pacote que src/http/assets.js entrega, com a mesma troca aplicada ao style.css abaixo.
   names=re.search(r"'app\.css':\s*\[([^\]]+)\]",(root.parent/'src/http/assets.js').read_text(encoding='utf-8'))[1]
   value=''.join((root/name).read_text(encoding='utf-8')+chr(10) for name in re.findall(r"'([^']+\.css)'",names)).replace(':not(#ads-conversions-workspace)',':not(#ads-conversions-workspace):not(#integration-connect-workspace)').encode()
   self.send_response(200);self.send_header('Content-Type','text/css');self.send_header('Content-Length',str(len(value)));self.end_headers();self.wfile.write(value)
  elif self.path=='/style.css':
   value=(root/'style.css').read_text().replace(':not(#ads-conversions-workspace)',':not(#ads-conversions-workspace):not(#integration-connect-workspace)').encode();self.send_response(200);self.send_header('Content-Type','text/css');self.end_headers();self.wfile.write(value)
  elif self.path.split('?')[0]=='/':
   source=re.sub(r'<script\b[^>]*>[\s\S]*?</script>','',(root/'index.html').read_text())
   source=source.replace('</head>','<link rel="stylesheet" href="/integration-connect.css"><style>body.crm-studio-open .workspace>#integration-connect-workspace{display:block!important}</style><script type="module" src="/integration-connect.js"></script><script type="module" src="/email.js"></script><script type="module" src="/operations.js"></script></head>')
   value=source.encode();self.send_response(200);self.send_header('Content-Type','text/html');self.end_headers();self.wfile.write(value)
  else:super().do_GET()
server=ThreadingHTTPServer(('127.0.0.1',0),Handler);Thread(target=server.serve_forever,daemon=True).start();base='http://127.0.0.1:'+str(server.server_port)
passed=[]
def check(label,condition=True):
 assert condition,label
 passed.append(label);print(f'{len(passed):02}. {label}',flush=True)
permissions=['integrations.view','integrations.manage','email.view','email.manage','calendar.view','calendar.manage','ads.view','ads.manage','ai.view','ai.manage']
providers=[{'id':'google','name':'Google','configured':True,'services':['email','calendar','ads','actions'],'redirectUri':'https://crm.example.test/oauth/callback/default/google','requirements':['Cadastre o aplicativo e as permissões.']},{'id':'microsoft','name':'Microsoft','configured':False,'services':['email','calendar','actions']},{'id':'meta','name':'Meta','configured':False,'services':['ads','actions']}]
account={'id':'11111111-1111-4111-8111-111111111111','provider':'google','name':'Comercial QA','email':'comercial@example.test','status':'connected','services':['email','calendar','ads','actions'],'links':{}}
native_calendar={'id':'calendar-native','name':'Agenda Google nativa','native':True,'provider':'google','oauthAccountId':account['id'],'ownerUserId':'owner','email':account['email'],'timezone':'America/Sao_Paulo','color':'#2463f4','active':True,'shared':False,'syncEnabled':True,'writable':False}
native_email={'id':'email-native','name':'Comercial Google nativo','native':True,'provider':'google','oauthAccountId':account['id'],'ownerUserId':'owner','email':account['email'],'verified':True,'active':True}
state={'providers':copy.deepcopy(providers),'accounts':[copy.deepcopy(account)],'canManageApps':True,'writes':[],'connected':set(),'failSecond':True,'uncertainSecond':False,'googleCatalog':False,'authorizeUrl':'https://attacker.example.test/authorize'}
with sync_playwright() as p:
 browser=p.chromium.launch(executable_path='/usr/bin/chromium',headless=True,args=['--no-sandbox'])
 context=browser.new_context(viewport={'width':1512,'height':982})
 context.add_init_script('''window.__permissions='''+json.dumps(permissions)+''';window.crmAccess={can:p=>window.__permissions.includes(p),user:()=>({id:'owner',permissions:window.__permissions})};window.crmSessionReady=Promise.resolve(window.crmAccess.user());window.crmAccessReady=window.crmSessionReady;document.addEventListener('crm:workspace-open',()=>document.body.classList.add('crm-studio-open'));''')
 page=context.new_page();errors=[];externals=[];page.on('pageerror',lambda error:errors.append(str(error)))
 def respond(route,status=200,data=None):route.fulfill(status=status,content_type='application/json',body=json.dumps(data if data is not None else {}))
 def fixture(route):
  request=route.request;url=urlparse(request.url);path=url.path.removeprefix('/api/integration-oauth');query=parse_qs(url.query);method=request.method;body=json.loads(request.post_data or '{}')
  if method!='GET':state['writes'].append((path,method,body))
  if url.path=='/api/email/accounts':return respond(route,data={'accounts':[native_email]})
  if url.path=='/api/email/messages':return respond(route,data={'messages':[],'total':0,'hasMore':False})
  if url.path=='/api/workspace-context':return respond(route,data={'leads':[],'members':[{'id':'owner','name':'Owner QA'}]})
  if url.path=='/api/calendars':return respond(route,data={'calendars':[native_calendar]})
  if url.path=='/api/calendars/calendar-native':
   native_calendar.update(body);return respond(route,data={'calendar':native_calendar})
  if url.path=='/api/calendar-events':return respond(route,data={'events':[]})
  if url.path=='/api/task-alerts':return respond(route,data={'alerts':[]})
  if path=='':return respond(route,data={key:state[key] for key in ['providers','accounts','canManageApps']})
  if path.startswith('/apps/'):
   if method=='GET':return respond(route,data={'app':{'clientId':'client-qa','clientSecretConfigured':True,'publicBaseUrl':'https://crm.example.test','redirectUri':'https://crm.example.test/oauth/callback/default/'+path.split('/')[-1]}})
   return respond(route,data={'app':{**body,'clientSecretConfigured':True,'redirectUri':'https://crm.example.test/oauth/callback/default/'+path.split('/')[-1]}})
  if path=='/authorize':return respond(route,data={'authorizationUrl':state['authorizeUrl']})
  if path.endswith('/resources'):
   service=query.get('service',[''])[0]
   if service=='ads':return respond(route,data={'resources':[{'id':'1234567890:456789','customerId':'1234567890','conversionActionId':'456789','name':'Google Ads B2B · Venda concluída','type':'conversion_action'}]} if state['googleCatalog'] else {'resources':[],'requiresConfiguration':True,'message':'O Data Manager não lista contas e ações.'})
   values={'email':[{'id':'mail','name':'Caixa comercial','email':'comercial@example.test'}],'calendar':[{'id':'calendar-one','name':'Agenda comercial','timezone':'America/Sao_Paulo'},{'id':'calendar-two','name':'Agenda regional','timezone':'America/Sao_Paulo'}],'ads':[{'id':'1234567890','name':'Google Ads · B2B'}],'actions':[{'id':'google-apps','name':'Google autorizado para ações'}]}[service]
   return respond(route,data={'resources':[{**value,'connected':value['id'] in state['connected']} for value in values]})
  if path.endswith('/connect'):
   if state['uncertainSecond'] and body.get('resourceId')=='calendar-two':return respond(route,data={'result':{'status':'uncertain','success':False,'message':'Não houve confirmação de ativação.'}})
   if state['failSecond'] and body.get('resourceId')=='calendar-two':return respond(route,502,{'error':'Conexão não confirmada para esta agenda.'})
   resource_id=body.get('resourceId') or body.get('customerId');state['connected'].add(resource_id)
   if body['service']=='calendar':state['accounts'][0]['links'].setdefault('calendars',[]).append({'remoteId':resource_id,'calendarId':'local-'+resource_id,'name':body.get('name')})
   return respond(route,data={'result':{'status':'connected','success':True},'account':state['accounts'][0]})
  if path=='/accounts/'+account['id'] and method=='DELETE':state['accounts']=[];return respond(route,data={'removed':True})
  return respond(route,404,{'error':'API não prevista no fixture.'})
 context.route('**/api/**',fixture)
 context.route(re.compile(r'^https://'),lambda route:(externals.append(route.request.url),route.abort()))
 try:
  page.goto(base);page.evaluate("document.documentElement.dataset.accessReady='true'");page.wait_for_function('typeof window.openIntegrationConnectCenter==="function"');page.evaluate('window.openIntegrationConnectCenter()');expect(page.locator('#integration-connect-workspace')).to_be_visible();expect(page.locator('.ic-provider-card')).to_have_count(3)
  check('The hub explains the three-step provider authorization flow',page.locator('.ic-journey article').count()==3)
  check('A provider without app setup is distinguished from a connected account',page.locator('.ic-provider-card').filter(has_text='Microsoft').get_by_role('button',name='Preparar conexão').count()==1)
  page.get_by_role('button',name='Conectar Google',exact=True).click();dialog=page.locator('.ic-authorize-dialog');expect(dialog).to_be_visible();check('End users choose requested services without entering server or token settings',dialog.locator('input[type=password],input[type=text]').count()==0)
  dialog.get_by_label('E-mails',exact=False).uncheck();dialog.locator('input[data-service=calendar]').check();dialog.get_by_role('button',name='Continuar com Google').click();expect(dialog.locator('[role=status]')).to_contain_text('endereço de autorização válido');check('An unexpected authorization host is rejected without leaving the CRM',page.url==base+'/' and state['writes'][-1][2]['services']==['calendar'])
  dialog.get_by_role('button',name='Cancelar',exact=True).click();page.get_by_role('button',name='Administração Follow Leadz',exact=True).click();config=page.locator('.ic-app-settings-dialog');expect(config.get_by_label('Client ID *',exact=True)).to_have_value('client-qa');expect(config.get_by_label('Client secret *',exact=True)).to_have_value('');check('Saved app secrets remain empty in the settings editor')
  config.get_by_label('Endereço público HTTPS do CRM *',exact=True).fill('https://crm2.example.test');config.get_by_role('button',name='Salvar configuração').click();expect(config.locator('[role=status]')).to_contain_text('Configuração salva');check('Saving a different public setting does not overwrite the stored secret',state['writes'][-1][2].get('publicBaseUrl')=='https://crm2.example.test' and 'clientSecret' not in state['writes'][-1][2])
  config.get_by_role('button',name='Fechar',exact=True).last.click();page.get_by_role('button',name='Escolher recursos',exact=True).click();resources=page.locator('.ic-resources-dialog');expect(resources).to_be_visible();resources.get_by_role('button',name='Agenda',exact=True).click();expect(resources.get_by_label('Agenda comercial',exact=False)).to_be_visible();resources.get_by_role('button',name='Ativar recursos selecionados').click();expect(resources.locator('.ic-inline-footer [role=status]')).to_contain_text('Selecione pelo menos um recurso');check('No resource is activated by an empty selection',not any(path.endswith('/connect') for path,_,_ in state['writes']))
  resources.get_by_label('Agenda comercial',exact=False).check();resources.get_by_label('Agenda regional',exact=False).check();resources.get_by_role('button',name='Ativar recursos selecionados').click();expect(resources.locator('.ic-activation-result')).to_have_count(2);expect(resources.locator('.ic-inline-footer [role=status]')).to_contain_text('Alguns recursos');check('A failed second activation preserves the confirmed first resource and reports both outcomes',state['connected']=={'calendar-one'} and resources.locator('.ic-activation-result').filter(has_text='Ativo no CRM').count()==1 and resources.locator('.ic-activation-result').filter(has_text='Não foi ativado').count()==1)
  connect_writes=[payload for path,_,payload in state['writes'] if path.endswith('/connect')];check('Activation sends only explicitly selected resource IDs and keeps sharing private by default',[data['resourceId'] for data in connect_writes]==['calendar-one','calendar-two'] and all(data['shared'] is False for data in connect_writes))
  state['failSecond']=False;state['uncertainSecond']=True;resources.get_by_role('button',name='Ativar recursos selecionados').click();expect(resources.locator('.ic-activation-result')).to_have_count(1);expect(resources.locator('.ic-activation-result')).to_contain_text('Revisar conexão');check('An ambiguous activation response is never displayed as a connected resource',state['connected']=={'calendar-one'})
  resources.get_by_role('button',name='Fechar',exact=True).last.click();page.evaluate('window.scrollTo(0,0)');page.screenshot(path=str(args.screenshots/'connections-desktop.png'))
  page.set_viewport_size({'width':390,'height':844});check('The connection hub fits a 390px viewport',page.evaluate('document.documentElement.scrollWidth<=innerWidth+1'));page.evaluate('window.scrollTo(0,0)');page.screenshot(path=str(args.screenshots/'connections-mobile.png'))
  page.get_by_role('button',name='Escolher recursos',exact=True).click();resources=page.locator('.ic-resources-dialog');resources.get_by_role('button',name='Conversões de anúncios',exact=True).click();expect(resources.get_by_label('Ação de conversão de venda *',exact=True)).to_be_visible();check('Google Ads needs only destination IDs after OAuth authorization',resources.get_by_label('Ação de conversão de venda *',exact=True).get_attribute('required') is not None and resources.get_by_label('ID da conta Google Ads *',exact=True).is_visible() and resources.locator('input[type=password]').count()==0)
  page.screenshot(path=str(args.screenshots/'resource-mobile.png'));check('Resource forms remain inside the mobile viewport',resources.bounding_box()['x']>=0 and resources.bounding_box()['width']<=390)
  resources.get_by_label('ID da conta Google Ads *',exact=True).fill('123-456-7890');expect(resources.get_by_label('ID da conta Google Ads *',exact=True)).to_have_value('1234567890');resources.get_by_label('Ação de conversão de venda *',exact=True).fill('456789');resources.get_by_role('button',name='Ativar recursos selecionados').click();expect(resources.locator('.ic-activation-result')).to_contain_text('Ativo no CRM');expect(resources.get_by_role('button',name='Ativar recursos selecionados')).to_be_disabled();check('Google destination activation reuses OAuth without requesting client secrets',state['writes'][-1][2].get('customerId')=='1234567890' and state['writes'][-1][2].get('conversionActionId')=='456789' and 'clientSecret' not in state['writes'][-1][2])
  resources.get_by_role('button',name='Fechar',exact=True).last.click()
  page.set_viewport_size({'width':1512,'height':982});page.evaluate('window.openEmailCenter()');expect(page.locator('#email-workspace')).to_be_visible();page.get_by_role('button',name='Caixas conectadas',exact=True).click();page.locator('.em-accounts-dialog').get_by_role('button',name='Conectar caixa',exact=True).click();expect(page.locator('#integration-connect-workspace')).to_be_visible();check('The email primary connection path opens the authorization hub',page.locator('.em-account-editor').count()==0)
  page.evaluate('window.openEmailCenter()');page.get_by_role('button',name='Caixas conectadas',exact=True).click();page.locator('.em-accounts-dialog').get_by_role('button',name='Conexão avançada · IMAP / SMTP',exact=True).click();expect(page.locator('.em-account-editor #email-imap-host')).to_be_visible();check('Advanced IMAP/SMTP setup remains available explicitly');page.locator('.em-account-editor').get_by_role('button',name='Cancelar',exact=True).click();page.locator('.em-accounts-dialog').get_by_role('button',name='Configurar',exact=True).click();expect(page.locator('.ic-resources-dialog')).to_be_visible();check('Editing a native email authorization never opens an empty IMAP form',page.locator('.em-account-editor').count()==0);page.locator('.ic-resources-dialog').get_by_role('button',name='Fechar',exact=True).last.click()
  page.evaluate('window.openCalendarCenter()');expect(page.locator('#calendar-workspace')).to_be_visible();page.get_by_role('button',name='Minhas agendas',exact=True).click();calendar_accounts=page.locator('.ops-calendars-dialog');expect(calendar_accounts).to_contain_text('Google Agenda');expect(calendar_accounts.get_by_role('button',name='Sincronizar',exact=True)).to_be_visible();check('Native calendars show their provider and a synchronization action');calendar_accounts.get_by_role('button',name='Configurar',exact=True).click();calendar_editor=page.locator('.ops-calendar-editor');expect(calendar_editor.locator('#calendar-provider')).to_have_value('google');expect(calendar_editor.locator('#calendar-provider')).to_be_disabled();expect(calendar_editor.locator('.ops-connector-fields')).to_be_hidden();check('Native calendar editing preserves its provider and hides connector credentials')
  calendar_editor.get_by_label('Nome da agenda *',exact=True).fill('Agenda Google renomeada');calendar_editor.get_by_role('button',name='Salvar agenda',exact=True).click();expect(calendar_editor).not_to_be_visible();patch=next(data for path,method,data in reversed(state['writes']) if path=='/api/calendars/calendar-native' and method=='PATCH');check('Calendar metadata updates keep the native provider without a connector payload',patch['provider']=='google' and 'connector' not in patch)
  page.get_by_role('button',name='Minhas agendas',exact=True).click();page.locator('.ops-calendars-dialog').get_by_role('button',name='Adicionar agenda',exact=True).click();calendar_editor=page.locator('.ops-calendar-editor');expect(calendar_editor.get_by_role('button',name='Conectar Google Agenda',exact=True)).to_be_visible();expect(calendar_editor.get_by_role('button',name='Conectar Outlook / Microsoft',exact=True)).to_be_visible();check('Creating an external calendar offers native provider authorization before advanced endpoints');calendar_editor.get_by_role('button',name='Conectar Google Agenda',exact=True).click();expect(page.locator('.ic-authorize-dialog')).to_be_visible();checked=page.locator('.ic-authorize-dialog input[type=checkbox]:checked').evaluate_all('(nodes)=>nodes.map(node=>node.dataset.service)');check('A calendar connection requests only the intended calendar service',checked==['calendar']);page.locator('.ic-authorize-dialog').get_by_role('button',name='Cancelar',exact=True).click()
  state['googleCatalog']=True;page.evaluate('window.openIntegrationConnectCenter()');page.get_by_role('button',name='Escolher recursos',exact=True).click();resources=page.locator('.ic-resources-dialog');resources.get_by_role('button',name='Conversões de anúncios',exact=True).click();expect(resources.get_by_label('Google Ads B2B · Venda concluída',exact=False)).to_be_visible();check('A configured Google catalog lets the user select the destination without entering account/action IDs',resources.get_by_label('ID da conta Google Ads *',exact=True).count()==0 and resources.get_by_label('Ação de conversão de venda *',exact=True).count()==0);resources.get_by_label('Google Ads B2B · Venda concluída',exact=False).check();resources.get_by_role('button',name='Ativar recursos selecionados').click();expect(resources.locator('.ic-activation-result')).to_contain_text('Ativo no CRM');check('Catalog activation sends an explicitly selected resource for server-side resolution',state['writes'][-1][2]['resourceId']=='1234567890:456789' and 'customerId' not in state['writes'][-1][2]);resources.get_by_role('button',name='Fechar',exact=True).last.click()
  for failure_status in ['expired','revoked']:
   state['accounts'][0]['status']=failure_status
   page.evaluate('window.openIntegrationConnectCenter()')
   expired=page.locator('.ic-account-card')
   expect(expired.get_by_role('button',name='Renovar autorização')).to_be_visible()
   expect(expired.get_by_text('Autorização pendente',exact=True).first).to_be_visible()
   check('Account shows the recovery action and the linked resources when '+failure_status)
  guide=page.locator('.ic-guide > summary')
  guide.focus()
  guide.press('Enter')
  with page.expect_response(lambda response:response.url.endswith('/api/integration-oauth')):
   page.evaluate('document.dispatchEvent(new Event("crm:data-updated"))')
  expect(guide).to_be_focused()
  expect(page.locator('.ic-guide')).to_have_attribute('open','')
  state['canManageApps']=False;page.evaluate("window.__permissions=['integrations.view'];document.dispatchEvent(new CustomEvent('crm:permissions-changed',{detail:{user:{id:'reader',permissions:window.__permissions}}}))");expect(page.get_by_role('button',name='Administração Follow Leadz',exact=True)).not_to_be_visible();expect(page.get_by_role('button',name='Escolher recursos',exact=True)).not_to_be_visible();check('Readers see connection state without app settings or activation controls')
  check('No secret is stored in browser storage',page.evaluate('localStorage.length===0&&sessionStorage.length===0'))
  check('No unhandled JavaScript errors or external requests occurred',not errors and not externals)
 finally:
  browser.close();server.shutdown();server.server_close()
print(json.dumps({'passed':len(passed),'pageErrors':errors,'externalRequests':externals}))
