#!/usr/bin/env python3
"""Browser regressions for creating CRM leads from unmatched email messages.
Run: python tests/smoke/email-contact-create.py
Uses only a private static server and intercepted API fixtures. No email is sent.
"""
from pathlib import Path
from http.server import SimpleHTTPRequestHandler,ThreadingHTTPServer
from threading import Thread
from urllib.parse import urlparse,parse_qs
import argparse,copy,json
from playwright.sync_api import sync_playwright,expect

parser=argparse.ArgumentParser(description=__doc__)
parser.add_argument('--screenshots',type=Path,default=Path('/tmp/follow-email-contact-qa'))
args=parser.parse_args();args.screenshots.mkdir(parents=True,exist_ok=True)
root=Path(__file__).resolve().parents[2]/'web'
class Handler(SimpleHTTPRequestHandler):
 def __init__(self,*values,**kwargs):super().__init__(*values,directory=str(root),**kwargs)
 def log_message(self,*_):pass
server=ThreadingHTTPServer(('127.0.0.1',0),Handler);Thread(target=server.serve_forever,daemon=True).start();base='http://127.0.0.1:'+str(server.server_port)
account={'id':'account-1','name':'Comercial','email':'comercial@example.test','verified':True}
def message(id,name,address,direction='in'):
 contact={'name':name,'address':address};own={'name':'Comercial','address':'comercial@example.test'}
 return {'id':id,'accountId':account['id'],'leadId':None,'direction':direction,'from':[contact if direction=='in' else own],'to':[own if direction=='in' else contact],'subject':'Conversa '+name,'date':'2026-11-13T15:00:00Z','messageId':'<'+id+'@example.test>','text':'Quero conversar sobre os serviços.','textSnippet':'Quero conversar sobre os serviços.','status':'received' if direction=='in' else'accepted','attachments':[]}
initial=[message('incoming','Ana Silva','ana@example.test'),message('outgoing','Bruno Costa','bruno@example.test','out'),message('own','Comercial','COMERCIAL@example.test'),message('duplicate','Nome duplicado','duplicado@example.test'),message('existing','Nome novo','existente@example.test'),message('new-reader','Contato leitor','leitor@example.test')]
state={'messages':copy.deepcopy(initial),'leads':[{'id':7,'name':'Cliente existente','email':'existente@example.test'}],'permissions':['email.view','email.send','leads.create','leads.view','leads.edit'],'writes':[]}
checks=[]
def check(label,condition=True):
 assert condition,label
 checks.append(label);print(f'{len(checks):02}. {label}')
with sync_playwright() as p:
 browser=p.chromium.launch(executable_path='/usr/bin/chromium',headless=True,args=['--no-sandbox']);context=browser.new_context(viewport={'width':1512,'height':1000});page=context.new_page();errors=[];page.on('pageerror',lambda error:errors.append(str(error)))
 def api(route):
  request=route.request;parsed=urlparse(request.url);path=parsed.path;query=parse_qs(parsed.query);method=request.method;body=json.loads(request.post_data or '{}') if method!='GET' else{}
  if method!='GET':state['writes'].append((path,method,body))
  def finish(data,status=200):route.fulfill(status=status,content_type='application/json',body=json.dumps(data))
  if path=='/api/email/accounts':return finish({'accounts':[account],'archiveOnly':state.get('archiveOnly',False)})
  if path=='/api/workspace-context':return finish({'leads':state['leads'],'pipelines':[{'id':'default','name':'B2C · Consumidores','active':True},{'id':'b2b','name':'B2B · Empresas','active':True}]})
  if path=='/api/email/messages':
   rows=state['messages'];rows=[value for value in rows if(not query.get('unmatched')or not value['leadId'])and(not query.get('leadId')or value['leadId']==int(query['leadId'][0]))]
   return finish({'messages':[{key:value for key,value in row.items() if key!='text'} for row in rows],'total':len(rows),'page':1,'hasMore':False,'archiveOnly':state.get('archiveOnly',False)})
  if path.startswith('/api/email/messages/'):
   id=path.split('/')[4];value=next(row for row in state['messages'] if row['id']==id)
   if path.endswith('/create-lead'):
    if body['email']=='duplicado@example.test':return finish({'error':'Há mais de um lead com este e-mail. Selecione o contato correto.'},409)
    if body['email']=='existente@example.test':lead=state['leads'][0];created=False
    else:lead={'id':40+len(state['leads']),'name':body['name'],'email':body['email'],'pipeline_id':body.get('pipelineId','automatic')};state['leads'].append(lead);created=True
    value['leadId']=lead['id'];return finish({'lead':lead,'message':value,'created':created},201)
   if path.endswith('/link'):value['leadId']=body['leadId'];return finish({'message':value})
   return finish({'message':value})
  if path=='/api/email/messages/send':return finish({'error':'This smoke never sends email'},400)
  return finish({})
 context.route('**/api/**',api)
 html='''<!doctype html><html lang="pt-BR"><head><meta charset="utf-8"><link rel="stylesheet" href="/style.css"><link rel="stylesheet" href="/email.css"></head><body><main><section class="workspace"></section><section id="conversation"></section></main><script>window.PERMS=%s;window.crmSessionUser=()=>({id:'owner',permissions:PERMS});window.crmSessionReady=Promise.resolve(crmSessionUser());window.crmAccess={can:p=>PERMS.includes(p),user:()=>crmSessionUser()};window.crmOpenLead=async id=>{window.openedLead=id;};</script><script type="module">import '/email.js';window.emailReady=true;</script></body></html>'''%json.dumps(state['permissions'])
 page.route(base+'/',lambda route:route.fulfill(status=200,content_type='text/html',body=html));page.goto(base);page.wait_for_function('window.emailReady===true');page.evaluate('window.openEmailCenter()');page.get_by_role('button',name='Sem lead vinculado',exact=True).click()
 page.locator('.em-thread').filter(has_text='Ana Silva').click();expect(page.get_by_role('button',name='Criar lead deste e-mail',exact=True)).to_be_visible();check('Lead creation is available without email account-management permission')
 page.get_by_role('button',name='Criar lead deste e-mail',exact=True).click();expect(page.locator('#email-create-lead-name')).to_have_value('Ana Silva');expect(page.locator('#email-create-lead-email')).to_have_value('ana@example.test');expect(page.locator('#email-create-lead-pipeline option')).to_have_count(3);check('Incoming contact prefill uses the external sender and offers automatic funnel routing')
 page.locator('#email-create-lead-name').fill('');page.locator('#email-create-lead-submit').click();check('Contact name is required before the creation request',not state['writes'])
 page.locator('#email-create-lead-name').fill('Ana Comercial');page.locator('#email-create-lead-pipeline').select_option('b2b');page.locator('#email-create-lead-submit').click();expect(page.locator('.em-create-lead-dialog')).to_have_count(0);page.wait_for_function('window.openedLead>0');payload=next(body for path,method,body in state['writes'] if path.endswith('/incoming/create-lead'));check('Manual funnel selection is sent with the contact and opens its lead',payload=={'name':'Ana Comercial','email':'ana@example.test','pipelineId':'b2b'})
 check('Creating a lead never sends an outgoing email',not any(path.endswith('/send') for path,_,_ in state['writes']))
 page.locator('.em-thread').filter(has_text='Bruno Costa').click();page.get_by_role('button',name='Criar lead deste e-mail',exact=True).click();expect(page.locator('#email-create-lead-name')).to_have_value('Bruno Costa');expect(page.locator('#email-create-lead-email')).to_have_value('bruno@example.test');check('Outgoing-message prefill uses the recipient rather than the mailbox sender')
 page.locator('#email-create-lead-submit').click();expect(page.locator('.em-create-lead-dialog')).to_have_count(0);payload=next(body for path,method,body in state['writes'] if path.endswith('/outgoing/create-lead'));check('Automatic routing omits pipelineId and lets saved origin rules decide','pipelineId' not in payload)
 page.locator('.em-thread').filter(has_text='Conversa Comercial').click();page.get_by_role('button',name='Criar lead deste e-mail',exact=True).click();expect(page.locator('#email-create-lead-name')).to_have_value('');expect(page.locator('#email-create-lead-email')).to_have_value('');check('Own mailbox addresses are excluded from suggested contacts');page.get_by_role('button',name='Cancelar',exact=True).click();page.get_by_role('button',name='Vincular lead',exact=True).click();page.locator('.em-link-dialog').get_by_role('button',name='Criar lead deste e-mail',exact=True).click();expect(page.locator('.em-link-dialog')).to_have_count(0);expect(page.locator('#email-create-lead-email')).to_have_value('');check('The link dialog offers contact creation when the lead does not exist');page.get_by_role('button',name='Cancelar',exact=True).click()
 page.locator('.em-thread').filter(has_text='Nome duplicado').click();page.get_by_role('button',name='Criar lead deste e-mail',exact=True).click();page.locator('#email-create-lead-submit').click();expect(page.locator('.em-create-lead-dialog .em-dialog-feedback')).to_contain_text('mais de um lead');expect(page.locator('#email-create-lead-email')).to_have_value('duplicado@example.test');expect(page.get_by_role('button',name='Vincular a um lead existente',exact=True)).to_be_visible();check('Ambiguous existing contacts retain form values and offer explicit linking')
 page.get_by_role('button',name='Vincular a um lead existente',exact=True).click();expect(page.locator('#email-link-lead')).to_be_visible();page.locator('#email-link-lead').select_option('7');page.get_by_role('button',name='Vincular e-mail',exact=True).click();expect(page.locator('.em-link-dialog')).to_have_count(0);check('Lead editors can link unmatched emails without email.manage',any(path.endswith('/duplicate/link') for path,_,_ in state['writes']))
 page.locator('.em-thread').filter(has_text='Nome novo').click();page.get_by_role('button',name='Criar lead deste e-mail',exact=True).click();page.locator('#email-create-lead-submit').click();expect(page.locator('.em-feedback')).to_contain_text('Contato existente');check('A reused existing lead is reported honestly instead of claiming a new record',state['leads'][0]['name']=='Cliente existente')
 # A lead-creation result must not steal the user from a separate draft composer.
 page.locator('.em-thread').filter(has_text='Contato leitor').click();page.get_by_role('button',name='Criar lead deste e-mail',exact=True).click();page.evaluate('window.crmComposeEmail({leadId:7})');expect(page.locator('#email-compose-text')).to_be_visible();page.locator('#email-compose-text').fill('Rascunho preservado durante a criação do contato');page.evaluate("window.openedLead=null;document.getElementById('email-create-lead-form').requestSubmit()");expect(page.locator('.em-create-lead-dialog')).to_have_count(0);expect(page.locator('#email-compose-text')).to_have_value('Rascunho preservado durante a criação do contato');check('Background lead creation preserves an open email draft and skips automatic navigation',page.evaluate('window.openedLead===null'));page.get_by_role('button',name='Cancelar',exact=True).click()
 # Link-dialog entry also exposes contact creation, and read-only permissions remove all mutation controls.
 page.evaluate("window.PERMS=['email.view','leads.create','leads.view'];document.dispatchEvent(new Event('crm:permissions-changed'))");page.wait_for_timeout(100);page.evaluate('window.openEmailCenter()');page.locator('.em-thread').filter(has_text='Conversa Comercial').click();expect(page.get_by_role('button',name='Criar lead deste e-mail',exact=True)).to_be_visible();expect(page.get_by_role('button',name='Vincular lead',exact=True)).to_have_count(0);check('Creating and linking contacts are controlled by their separate capabilities')
 page.get_by_role('button',name='Criar lead deste e-mail',exact=True).click();page.set_viewport_size({'width':390,'height':844});page.screenshot(path=str(args.screenshots/'create-lead-mobile.png'));check('Contact creation fits a 390px mobile viewport',page.evaluate('document.documentElement.scrollWidth<=innerWidth+1'));page.get_by_role('button',name='Cancelar',exact=True).click()
 page.evaluate("window.PERMS=['email.view'];document.dispatchEvent(new Event('crm:permissions-changed'))");page.wait_for_timeout(100);page.evaluate('window.openEmailCenter()');page.locator('.em-thread').filter(has_text='Conversa Comercial').click();expect(page.get_by_role('button',name='Criar lead deste e-mail',exact=True)).to_have_count(0);expect(page.get_by_role('button',name='Vincular lead',exact=True)).to_have_count(0);check('Readers have no lead-creation or linking controls')
 state['archiveOnly']=True
 for width in (1440,390):
  archive_id='archive-'+str(width)
  address='EXISTENTE@example.test'
  if width==390:
   address='externo@exémplo.test'
   state['leads'][0]['email']='externo@'+'exémplo.test'.encode('idna').decode('ascii')
  archive=message(archive_id,'Arquivo '+str(width),address)
  archive.update(archived=True,canLinkArchived=True)
  create_id='archive-create-'+str(width)
  domain='comércio.test'
  new_address='origem'+str(width)+'@'+domain
  canonical='origem'+str(width)+'@'+domain.encode('idna').decode('ascii')
  from_archive=message(create_id,'Origem '+str(width),new_address,'out')
  from_archive.update(archived=True,canCreateLeadArchived=True)
  state['messages'].extend([archive,from_archive])
  page.set_viewport_size({'width':width,'height':900});page.goto(base);page.wait_for_function('window.emailReady===true');page.evaluate('window.openEmailCenter()')
  page.locator('.em-thread').filter(has_text='Conversa Arquivo '+str(width)).click()
  expect(page.get_by_role('button',name='Responder',exact=True)).to_have_count(0)
  expect(page.get_by_role('button',name='Criar lead deste e-mail',exact=True)).to_have_count(0)
  page.get_by_role('button',name='Vincular lead',exact=True).click()
  expect(page.locator('#email-link-lead option')).to_have_count(2)
  page.locator('#email-link-lead').select_option('7')
  submit=page.get_by_role('button',name='Vincular e-mail',exact=True)
  submit.focus();submit.press('Enter')
  expect(page.locator('.em-link-dialog')).to_have_count(0)
  expect(page.locator('.em-feedback')).to_contain_text('E-mail vinculado')
  check(f'{width}px archive lists only an exact match and submits a link without enabling email sending',
        ('/api/email/messages/'+archive_id+'/link','PATCH',{'leadId':7}) in state['writes'])
  archived_row=page.locator('.em-thread').filter(has_text='Conversa Arquivo '+str(width))
  if width <= 720:
   expect(page.locator('.em-thread-list')).not_to_be_visible()
   page.get_by_role('button',name='Voltar à lista',exact=True).press('Enter')
   expect(archived_row).to_be_focused()
   expect(page.locator('.em-reader')).not_to_be_visible()
   check('Mobile archive returns to the same thread with keyboard focus')
  archived_row.click();expect(page.locator('.em-reader-heading')).to_contain_text('Conversa Arquivo '+str(width))
  state['messages'].remove(archive)
  page.evaluate("document.dispatchEvent(new Event('crm:archived-email-updated'))")
  expect(page.locator('.em-reader-heading')).to_have_count(0);expect(archived_row).to_have_count(0)
  check(f'{width}px archive access invalidation removes the previous detail and list entry')
  page.locator('.em-thread').filter(has_text='Conversa Origem '+str(width)).click()
  page.get_by_role('button',name='Criar lead deste e-mail',exact=True).click()
  expect(page.locator('#email-create-lead-email')).to_have_value(canonical)
  expect(page.locator('#email-create-lead-pipeline')).to_have_count(0)
  expect(page.locator('.em-create-lead-guide')).to_contain_text('funil padrão')
  page.locator('#email-create-lead-submit').press('Enter')
  expect(page.locator('.em-create-lead-dialog')).to_have_count(0)
  check(f'{width}px archive creation uses the exact IDNA recipient and the default funnel',
        ('/api/email/messages/'+create_id+'/create-lead','POST',{'name':'Origem '+str(width),'email':canonical}) in state['writes'])
 check('Archived lead creation never sends email',not any(path.endswith('/send') for path,_,_ in state['writes']))
 check('Browser reports no unhandled JavaScript errors',not errors);browser.close()
server.shutdown();server.server_close();print(json.dumps({'passed':len(checks),'pageErrors':errors,'emailsSent':0}))
