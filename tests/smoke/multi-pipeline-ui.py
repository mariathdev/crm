#!/usr/bin/env python3
"""Real browser checks for multi-pipeline selection, routing and contact editing.
Run: python tests/smoke/multi-pipeline-ui.py
Uses an isolated static server and in-browser API fixtures; no external services.
"""
from pathlib import Path
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from threading import Thread
from urllib.parse import urlparse,parse_qs
import argparse,copy,json,re,uuid
from playwright.sync_api import sync_playwright,expect

parser=argparse.ArgumentParser(description=__doc__)
parser.add_argument('--screenshots',type=Path,default=Path('/tmp/follow-pipeline-ui-qa'))
args=parser.parse_args();args.screenshots.mkdir(exist_ok=True,parents=True)
root=Path(__file__).resolve().parents[2]/'web'
class Handler(SimpleHTTPRequestHandler):
 def __init__(self,*values,**kwargs):super().__init__(*values,directory=str(root),**kwargs)
 def log_message(self,*_):pass
 def do_GET(self):
  if self.path=='/':
   source=(root/'index.html').read_text()
   source=re.sub(r'<script type="module" src="([^"]+)"></script>',lambda match:match[0] if match[1] in ['/session.js','/access.js','/app.js','/lazy.js','/dashboard.js','/design.js'] else '',source)
   if '/pipelines.css' not in source:source=source.replace('</head>','<link rel="stylesheet" href="/pipelines.css"></head>')
   value=source.encode();self.send_response(200);self.send_header('Content-Type','text/html');self.send_header('Content-Length',str(len(value)));self.end_headers();self.wfile.write(value)
  elif self.path.split('?')[0]=='/app.css':
   # Mesmo pacote que src/http/assets.js entrega; este servidor estático não tem o pacote pronto.
   names=re.search(r"'app\.css':\s*\[([^\]]+)\]",(root.parent/'src/http/assets.js').read_text(encoding='utf-8'))[1]
   value=''.join((root/name).read_text(encoding='utf-8')+chr(10) for name in re.findall(r"'([^']+\.css)'",names)).encode()
   self.send_response(200);self.send_header('Content-Type','text/css');self.send_header('Content-Length',str(len(value)));self.end_headers();self.wfile.write(value)
  else:super().do_GET()
server=ThreadingHTTPServer(('127.0.0.1',0),Handler);Thread(target=server.serve_forever,daemon=True).start();base='http://127.0.0.1:'+str(server.server_port)
passed=[]
def check(label,condition=True):
 assert condition,label
 passed.append(label);print(f'{len(passed):02}. {label}')
P='11111111-1111-4111-8111-111111111111'
pipelines=[{'id':'default','name':'B2C · Consumidores','description':'Vendas para pessoas','color':'#3478f6','isDefault':True,'active':True,'leadCount':2,'stages':[['novo','Novo lead'],['ganho','Fechado']]},{'id':P,'name':'B2B · Empresas','description':'Vendas corporativas','color':'#735ad8','isDefault':False,'active':True,'leadCount':1,'stages':[['b2b-entrada','Empresa recebida'],['b2b-proposta','Contrato proposto']]}]
def lead(id,name,pipeline,stage,channel='whatsapp'):
 return {'id':id,'name':name,'email':f'pessoa{id}@example.test','address':f'551199999990{id}@s.whatsapp.net' if channel=='whatsapp' else f'pessoa{id}@example.test','channel':channel,'pipeline_id':pipeline,'stage':stage,'labels':[],'nativeLabels':[],'channels':[],'handoff':0,'outcome':'open','last_message':'Uma nova oportunidade','assigned_user_id':'owner'}
initial_leads=[lead(1,'Contato B2B',P,'b2b-entrada'),lead(2,'Contato B2C','default','novo'),lead(3,'Contato por e-mail','default','novo','email')]
native_labels=[{'id':'qa-1','name':'Etiqueta laranja'},{'id':'qa-2','name':'Etiqueta azul'}]
initial_leads[0].update(labels=['Parceiro'],nativeLabels=copy.deepcopy(native_labels))
initial_leads[2]['labels']=['Cadastro por e-mail']
permissions=['inbox.view','inbox.reply','inbox.assign','leads.view','leads.view_all','leads.view_unassigned','leads.create','leads.edit','pipeline.manage','channels.view','channels.manage','dashboard.view','dashboard.view_team','dashboard.export','tracking.view','tracking.manage','quickReplies.manage','tags.manage','automations.view','ai.view','campaigns.view','team.view','settings.view']
with sync_playwright() as p:
 browser=p.chromium.launch(executable_path='/usr/bin/chromium',headless=True,args=['--no-sandbox'])
 context=browser.new_context(viewport={'width':1512,'height':1050})
 page=context.new_page();errors=[];page.on('pageerror',lambda error:errors.append(str(error)))
 state={'pipelines':copy.deepcopy(pipelines),'leads':copy.deepcopy(initial_leads),'rules':[],'permissions':permissions.copy(),'writes':[],'reads':[]}
 def respond(route,status=200,data=None):route.fulfill(status=status,content_type='application/json',body=json.dumps(data if data is not None else {}))
 def fixture(route):
  request=route.request;parsed=urlparse(request.url);path=parsed.path.removeprefix('/api');method=request.method;query=parse_qs(parsed.query);data=json.loads(request.post_data or '{}') if method!='GET' else {}
  if method=='GET':state['reads'].append((path,query))
  else:state['writes'].append((path,method,data))
  if path=='/auth/me':return respond(route,data={'user':{'id':'owner','email':'owner@example.test','name':'Gestor QA','workspaceId':'default','workspace':{'id':'default','name':'Empresa de demonstração'},'jobRole':'administrador','permissions':state['permissions'],'permissionRevision':1}})
  if path=='/events':return route.fulfill(status=200,content_type='text/event-stream',body=': ready\n\n')
  if path=='/board':
   chosen=next((item for item in state['pipelines'] if item['id']==query.get('pipelineId',['default'])[0]),state['pipelines'][0]);return respond(route,data={'leads':state['leads'],'stages':chosen['stages'],'pipelines':state['pipelines'],'selectedPipelineId':chosen['id'],'defaultPipelineId':next(item['id'] for item in state['pipelines'] if item['isDefault']),'nativeLabels':native_labels,'channels':[],'defaultChannelId':''})
  if path=='/pipelines' and method=='GET':return respond(route,data={'pipelines':state['pipelines'],'defaultPipelineId':next(item['id'] for item in state['pipelines'] if item['isDefault'])})
  if path=='/pipelines' and method=='POST':
   value={**data,'id':str(uuid.uuid4()),'active':True,'isDefault':False,'leadCount':0,'stages':[[str(uuid.uuid4()),item['name']] for item in data['stages']]};state['pipelines'].append(value);return respond(route,201,{'pipeline':value})
  match=re.fullmatch('/pipelines/([^/]+)(/stages)?',path)
  if match:
   value=next(item for item in state['pipelines'] if item['id']==match[1])
   if match[2]:value['stages']=[[item.get('id') or str(uuid.uuid4()),item['name']] for item in data['stages']]
   elif data.get('isDefault'):
    for item in state['pipelines']:item['isDefault']=item is value
   else:value.update(data)
   return respond(route,data={'pipeline':value})
  if path=='/pipeline-routing':
   if method=='PUT':state['rules']=data['rules']
   return respond(route,data={'rules':state['rules']})
  if path=='/pipeline-routing/preview':
   match=next((item for item in state['rules'] if item['enabled']),None);target=next(item for item in state['pipelines'] if item['id']==(match['pipelineId'] if match else'default'));return respond(route,data={'pipelineId':target['id'],'stageId':target['stages'][0][0],'ruleId':match['id'] if match else None})
  if path=='/channel':return respond(route,data={'state':'demo','history':{'state':'complete'},'totalChannels':0,'onlineCount':0})
  if path=='/channels':return respond(route,data={'channels':[],'defaultChannelId':''})
  if path=='/team/directory' or path=='/team':return respond(route,data={'members':[]})
  match=re.fullmatch(r'/leads/(\d+)(/metrics)?',path)
  if match:
   value=next(item for item in state['leads'] if item['id']==int(match[1]))
   if match[2]:return respond(route,data={'id':value['id'],'leadId':value['id'],'attribution':{}})
   if method=='GET' and state.get('fail_detail_once')==value['id']:
    state.pop('fail_detail_once')
    return respond(route,503,{'error':'Falha temporária de leitura'})
   if method=='PATCH':
    if data.get('profile'):value.update(data['profile'])
    if data.get('pipeline'):
     value['pipeline_id']=data['pipeline']['id'];value['stage']=data['pipeline'].get('stageId') or next(item for item in state['pipelines'] if item['id']==value['pipeline_id'])['stages'][0][0]
    if data.get('stage'):value['stage']=data['stage']
    return respond(route,data=value)
   return respond(route,data={'lead':value,'messages':[],'hasMore':False,'schedules':[]})
  if path=='/dashboard':return respond(route,data={'summary':{'totalLeads':1,'leadsReceived':1},'series':[],'funnel':[],'attendants':[],'sources':[],'leads':[],'quality':{'notes':[]}})
  if path in ['/quick-replies','/ai/providers','/ai/agents','/workflows']:return respond(route,data=[])
  return respond(route,data={})
 context.route('**/api/**',fixture)
 page.goto(base);expect(page.locator('#pipeline-switch')).to_be_visible();page.locator('#channel-filter').select_option('all');page.locator('#nav-board').click()
 expect(page.locator('#board')).to_contain_text('Contato B2C');expect(page.locator('#board')).not_to_contain_text('Contato B2B');check('Commercial board starts with one pipeline while Inbox data stays unified')
 page.locator('#pipeline-switch').select_option(P);expect(page.locator('#board')).to_contain_text('Empresa recebida');expect(page.locator('#board')).to_contain_text('Contato B2B');expect(page.locator('#board')).not_to_contain_text('Contato B2C');check('Switching to B2B loads its own stages and leads')
 page.locator('#board .card').filter(has_text='Contato B2B').click();expect(page.locator('#lead-stage option')).to_have_count(2);expect(page.locator('#lead-stage')).to_have_value('b2b-entrada');check('Lead stage selector follows its own pipeline rather than another board')
 page.locator('#lead-profile>summary').click();page.locator('#lead-contact-email').fill('compras@example.test');page.get_by_role('button',name='Salvar contato',exact=True).click()
 page.wait_for_function("() => document.querySelector('#lead-name').textContent==='Contato B2B'");check('Contact email edits use the lead profile endpoint',any(path=='/leads/1' and payload.get('profile',{}).get('email')=='compras@example.test' for path,method,payload in state['writes']))
 page.locator('#lead-pipeline').select_option('default');page.get_by_role('button',name='Atualizar funil',exact=True).click();page.wait_for_function("() => document.querySelector('#lead-stage').value==='novo'");check('Manual pipeline move selects a stage in the destination pipeline',state['leads'][0]['pipeline_id']=='default')
 page.evaluate("window.__leadEvents=[];document.addEventListener('crm:lead-open',e=>window.__leadEvents.push(e.detail.lead.id));window.crmOpenLead(3)");expect(page.locator('#lead-name')).to_have_text('Contato por e-mail');expect(page.locator('#reply-form')).to_be_hidden();check('Email leads open through the shared lead API and hide the WhatsApp composer',3 in page.evaluate('window.__leadEvents'))
 page.locator('#close-chat').click();page.locator('#queue-options > summary').click();page.locator('#manage-pipelines').click();expect(page.locator('.pc-center')).to_be_visible();expect(page.locator('.pc-card')).to_have_count(2);check('Pipeline center lists distinct commercial operations')
 page.get_by_role('button',name='+ Criar funil',exact=True).click();editor=page.locator('.pc-editor-form');editor.get_by_label('Nome do funil *').fill('Parceiros');editor.get_by_role('button',name='Criar funil',exact=True).click();expect(page.locator('.pc-card')).to_have_count(3);check('A new pipeline creates independent named stages',len(state['pipelines'][-1]['stages'])==4)
 card=page.locator('.pc-card').filter(has_text='Parceiros');card.get_by_role('button',name='Etapas',exact=True).click();stage_editor=page.locator('.pc-editor-form');stage_editor.get_by_role('button',name='+ Adicionar etapa',exact=True).click();stage_editor.get_by_label('Nome da etapa').last.fill('Renovação');stage_editor.get_by_role('button',name='Salvar etapas',exact=True).click();expect(card).to_contain_text('5 etapas');check('Stages can be added without touching another pipeline',len(state['pipelines'][1]['stages'])==2)
 card.get_by_role('button',name='Usar como padrão',exact=True).click();expect(card).to_contain_text('Funil padrão');check('Changing the default pipeline is explicit')
 page.get_by_role('button',name='Regras de entrada',exact=True).last.click();page.get_by_role('button',name='+ Nova regra',exact=True).click();rule=page.locator('.pc-rule-card');rule.get_by_label('Nome da regra').fill('Anúncios B2B');rule.get_by_label('Valor da condição').fill('b2b');rule.get_by_label('Funil de destino').select_option(P);page.get_by_role('button',name='Salvar regras de entrada',exact=True).click();expect(page.locator('.pc-center>.pc-feedback')).to_contain_text('Regras salvas');check('UTM routing persists priority and destination',state['rules'][0]['conditions']==[{'field':'utm_campaign','operator':'contains','value':'b2b'}] and state['rules'][0]['pipelineId']==P)
 page.get_by_text('Simular uma nova entrada',exact=True).click();page.get_by_label('utm_campaign',exact=True).fill('oferta_b2b');page.get_by_role('button',name='Simular regras salvas',exact=True).click();expect(page.locator('.pc-preview-result')).to_contain_text('B2B · Empresas');check('Routing preview reports the destination without creating a lead',len(state['leads'])==3)
 page.screenshot(path=str(args.screenshots/'routing-desktop.png'),full_page=True)
 page.set_viewport_size({'width':390,'height':844});page.screenshot(path=str(args.screenshots/'routing-mobile.png'),full_page=True);check('Routing forms fit a 390px viewport',page.evaluate('document.documentElement.scrollWidth<=innerWidth+1'))
 page.locator('.pc-center').get_by_role('button',name='Fechar Uma operação, vários caminhos.',exact=True).click();page.set_viewport_size({'width':1512,'height':1050});page.locator('#nav-dashboard').click();page.locator('#dash-advanced > summary').click();expect(page.locator('#dash-pipeline')).to_be_visible();page.locator('#dash-pipeline').select_option(P);page.get_by_role('button',name='Aplicar',exact=True).click();page.wait_for_timeout(100);check('Dashboard requests are scoped to the chosen pipeline',any(path=='/dashboard' and query.get('pipelineId')==[P] for path,query in state['reads']))
 page.keyboard.press('Control+k');expect(page.locator('#lead-search')).to_be_focused()
 page.locator('#channel-filter').select_option('email')
 page.locator('#lead-search').fill('Contato por e-mail')
 page.locator('#queue-options > summary').click()
 page.locator('#label-filter').select_option(label='Cadastro por e-mail')
 expect(page.locator('#chat-list .card')).to_have_count(1)
 page.locator('#nav-native').click();page.locator('#queue-options > summary').click()
 expect(page.locator('#lead-search')).to_have_value('')
 page.locator('#label-filter').select_option(label='Parceiro');page.locator('#queue-options > summary').click()
 expect(page.locator('#board .card')).to_have_count(2);expect(page.locator('#board-count')).to_have_text('1')
 check('A CRM tag filters unique contacts; each native label keeps its own non-draggable card',page.locator('#board .card').evaluate_all('(cards)=>cards.every(card=>!card.draggable)'))
 native_card=page.locator('#board .column').nth(1).locator('.card')
 native_card.click();expect(page.locator('#lead-name')).to_have_text('Contato B2B')
 page.locator('#close-chat').click();expect(native_card).to_be_focused()
 check('Closing a native card returns focus to the same label column',page.locator('#nav-native').get_attribute('aria-current')=='page')
 expect(page.locator('#label-filter')).to_have_value('parceiro')
 page.locator('#nav-inbox').click()
 expect(page.locator('#channel-filter')).to_have_value('email')
 expect(page.locator('#label-filter')).to_have_value('cadastro por e-mail')
 expect(page.locator('#lead-search')).to_have_value('Contato por e-mail')
 expect(page.locator('#chat-list .card')).to_have_count(1)
 check('Inbox restores its channel, search and tag after a visit to the native funnel')
 page.locator('#nav-native').click()
 expect(page.locator('#label-filter')).to_have_value('parceiro')
 expect(page.locator('#board .card')).to_have_count(2)
 check('Native labels keep their separate filter on return')
 page.locator('#nav-inbox').click()
 page.locator('#lead-search').fill('')
 page.locator('#channel-filter').select_option('all')
 retry_card=page.locator('#chat-list [data-lead-id="2"]')
 for width,height in [(1440,900),(390,844)]:
  page.set_viewport_size({'width':width,'height':height})
  writes_before=len(state['writes'])
  state['fail_detail_once']=2
  retry_card.press('Enter')
  retry=page.get_by_role('button',name='Tentar novamente',exact=True)
  expect(page.locator('#lead-load-error [role=alert]')).to_have_text('Falha temporária de leitura')
  expect(retry).to_be_focused()
  expect(page.locator('#conversation')).not_to_have_attribute('aria-busy','true')
  expect(page.locator('#send')).to_be_hidden()
  retry.press('Enter')
  expect(page.locator('#lead-name')).to_have_text('Contato B2C')
  expect(page.locator('#lead-name')).to_be_focused()
  expect(retry).to_be_hidden()
  page.locator('#close-chat').press('Enter')
  expect(retry_card).to_be_focused()
  check(f'A failed conversation recovers with its keyboard action at {width}px without a write',len(state['writes'])==writes_before)
 page.set_viewport_size({'width':1512,'height':1050})
 page.locator('#nav-inbox').click();page.evaluate('window.crmOpenLead(2)');expect(page.locator('#lead-name')).to_have_text('Contato B2C');page.locator('#close-chat').click();check('Lead close events clear independent activity panels',page.locator('#conversation').is_hidden())
 state['permissions']=['inbox.view','leads.view','leads.view_all','channels.view','dashboard.view'];page.reload();expect(page.locator('#pipeline-switch')).to_be_visible();page.locator('#queue-options > summary').click();expect(page.locator('#manage-pipelines')).to_be_hidden();expect(page.locator('#manage-pipeline-routing')).to_be_hidden();check('Read-only users can switch funnels without management controls')
 page.evaluate('window.crmOpenLead(2)');expect(page.locator('#lead-name')).to_have_text('Contato B2C');page.locator('#lead-profile>summary').click();expect(page.locator('#lead-contact-email')).to_be_disabled();expect(page.locator('#lead-pipeline')).to_be_disabled();expect(page.locator('#lead-stage option')).to_have_count(2);check('Read-only lead metadata stays visible while contact and pipeline editing are disabled')
 mobile=browser.new_context(viewport={'width':390,'height':844},has_touch=True)
 mobile.route('**/api/**',fixture)
 switching=mobile.new_page()
 switching.on('pageerror',lambda error:errors.append(str(error)))
 held=[]
 switching.route('**/dashboard.js',lambda route:held.append(route))
 switching.goto(base)
 toggle=switching.locator('#nav-toggle')
 toggle.press('Enter')
 with switching.expect_request('**/dashboard.js'):
  switching.locator('#nav-dashboard').press('Enter')
 expect(toggle).to_have_attribute('aria-expanded','false')
 toggle.press('Enter')
 switching.locator('#nav-board').press('Enter')
 title=switching.locator('#page-title')
 expect(title).to_be_focused()
 held.pop().continue_()
 switching.wait_for_load_state('networkidle')
 expect(title).to_have_text('Pipeline comercial')
 expect(title).to_be_focused()
 check('Completing a slow dashboard module preserves a newer mobile navigation and its keyboard focus')
 toggle.press('Enter')
 switching.keyboard.press('Escape')
 expect(toggle).to_be_focused()
 check('Dismissing the mobile drawer by Escape returns focus to the menu button')
 mobile.close()
 check('Browser reports no unhandled JavaScript errors',not errors)
 context.close();browser.close()
server.shutdown();server.server_close();print(json.dumps({'passed':len(passed),'pageErrors':errors,'externalRequests':False}))
