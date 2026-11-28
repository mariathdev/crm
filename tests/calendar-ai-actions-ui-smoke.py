#!/usr/bin/env python3
"""Browser checks for native calendar action setup using local fixtures only.

Run: python tests/calendar-ai-actions-ui-smoke.py
No real calendar, OAuth provider, mailbox, WhatsApp or AI request is made.
"""
import json
from http.server import SimpleHTTPRequestHandler,ThreadingHTTPServer
from pathlib import Path
import threading
from playwright.sync_api import sync_playwright,expect

ROOT=Path(__file__).resolve().parent.parent
OWNER='calendar-owner-qa'
CALENDAR='00000000-0000-4000-a000-000000000001'
ACTION='00000000-0000-4000-a000-000000000010'
checks=[];errors=[];mutations=[]
def check(name,condition=True):
 if not condition:raise AssertionError(name)
 checks.append(name);print(f'{len(checks):02d}. {name}',flush=True)
class Handler(SimpleHTTPRequestHandler):
 def __init__(self,*args,**kwargs):super().__init__(*args,directory=str(ROOT/'public'),**kwargs)
 def log_message(self,*args):pass
 def do_GET(self):
  if self.path=='/__fixture':
   content=b'''<!doctype html><html lang="pt-BR"><head><meta charset="utf-8"><link rel="stylesheet" href="/calendar-ai-actions.css"><script type="module" src="/calendar-ai-actions.js"></script></head><body><section id="agents-workspace"><div class="agent-actions-toolbar"></div></section></body></html>'''
   self.send_response(200);self.send_header('Content-Type','text/html; charset=utf-8');self.end_headers();self.wfile.write(content)
  else:super().do_GET()

server=ThreadingHTTPServer(('127.0.0.1',0),Handler);thread=threading.Thread(target=server.serve_forever,daemon=True);thread.start();base=f'http://127.0.0.1:{server.server_port}'
try:
 with sync_playwright() as p:
  browser=p.chromium.launch(executable_path='/usr/bin/chromium',headless=True,args=['--no-sandbox']);context=browser.new_context(viewport={'width':1440,'height':1000});page=context.new_page();page.on('pageerror',lambda error:errors.append(str(error)))
  page.add_init_script('''window.qaPermissions=new Set(['ai.manage','integrations.manage','calendar.manage','calendar.view']);window.qaUser={id:'calendar-owner-qa',permissions:[...window.qaPermissions]};window.crmAccess={can:p=>window.qaPermissions.has(p),user:()=>window.qaUser};window.crmSessionUser=()=>window.qaUser;window.crmSessionReady=Promise.resolve(window.qaUser);''')
  calendars=[{'id':CALENDAR,'name':'Google Agenda QA','provider':'google','native':True,'ownerUserId':OWNER,'active':True,'writable':True},{'id':'00000000-0000-4000-a000-000000000002','name':'Agenda de outra pessoa','provider':'local','ownerUserId':'other','active':True}]
  saved={'id':ACTION,'nativeKind':'calendar_book','calendarId':CALENDAR,'nativeOwnerUserId':OWNER,'title':'Agendar reunião QA','name':'agendar_reuniao_qa','enabled':True}
  def api(route):
   request=route.request;path=request.url.split(base)[-1]
   if path=='/api/calendars':value={'calendars':calendars}
   elif path=='/api/ai/calendar-actions':
    body=request.post_data_json;mutations.append((path,body));value={'actions':[{**saved,'title':'Consultar horários QA','nativeKind':'calendar_availability'},saved]}
   elif path=='/api/ai/actions/'+ACTION:
    if request.method=='PATCH':mutations.append((path,request.post_data_json));saved.update(request.post_data_json)
    value={'action':saved}
   else:raise AssertionError('Unexpected fixture API '+path)
   route.fulfill(status=200,content_type='application/json',body=json.dumps(value))
  page.route(base+'/api/**',api);page.goto(base+'/__fixture');page.wait_for_function('typeof window.openCalendarAiActions==="function"');expect(page.get_by_role('button',name='Usar agenda conectada')).to_be_visible();check('The agent toolbar exposes native calendar setup without replacing its existing controls')
  page.get_by_role('button',name='Usar agenda conectada').click();dialog=page.locator('.cai-dialog');expect(dialog).to_be_visible();expect(dialog.get_by_label('Agenda autorizada')).to_have_value(CALENDAR);check('Only authorized active calendars are offered',dialog.locator('#cai-calendar option').count()==1)
  check('Native setup does not ask for an endpoint, credential or HTTP method',dialog.locator('input[type=password]').count()==0 and 'URL HTTPS' not in dialog.inner_text())
  expect(dialog).to_contain_text('No teste do agente e da automação');page.evaluate('window.qaEvents=[];document.addEventListener("crm:calendar-ai-actions-created",e=>window.qaEvents.push(e.detail))');dialog.get_by_role('button',name='Criar ações para a IA').click();expect(dialog).to_contain_text('Suas ações estão prontas.');check('Creating tools submits the selected resource and fixed action kind',mutations[-1]==('/api/ai/calendar-actions',{'calendarId':CALENDAR,'kind':'both'}));check('The wizard refreshes action choices without silently authorizing an agent',page.evaluate('window.qaEvents[0].actions.length')==2 and not any('/agents/' in path for path,_ in mutations));dialog.get_by_role('button',name='Concluir').click();expect(dialog).not_to_be_visible()
  page.evaluate('(id)=>window.openCalendarAiActions({actionId:id})',ACTION);dialog=page.locator('.cai-dialog');expect(dialog.get_by_label('O que o agente pode fazer')).to_be_disabled();dialog.get_by_label('Nome da ação').fill('Nova descrição da reunião');dialog.get_by_role('button',name='Salvar ação').click();expect(dialog).to_contain_text('Ação atualizada.');check('Editing a native action preserves its type and uses the standard guarded action endpoint',mutations[-1][1]['nativeKind']=='calendar_book' and mutations[-1][1]['calendarId']==CALENDAR and mutations[-1][1]['title']=='Nova descrição da reunião');dialog.get_by_role('button',name='Concluir').click()
  page.set_viewport_size({'width':390,'height':844});page.evaluate('(id)=>window.openCalendarAiActions({calendarId:id})',CALENDAR);dialog=page.locator('.cai-dialog');expect(dialog).to_be_visible();check('The calendar action wizard fits a 390px viewport',page.evaluate('document.documentElement.scrollWidth<=innerWidth') and dialog.bounding_box()['width']<=390);dialog.get_by_role('button',name='Cancelar',exact=True).click()
  page.evaluate('window.qaPermissions.delete("calendar.manage");window.qaUser={...window.qaUser,permissions:[...window.qaPermissions]};document.dispatchEvent(new CustomEvent("crm:permissions-changed",{detail:{user:window.qaUser}}))');check('Revoking calendar management removes the setup affordance',page.locator('[data-calendar-ai-launch]').count()==0);page.evaluate('window.openCalendarAiActions()');expect(page.locator('.cai-dialog')).to_have_count(0);check('Revoked access cannot reopen the wizard or send a setup mutation',len(mutations)==2);check('No unhandled browser errors occurred',not errors);browser.close()
 print(json.dumps({'passed':len(checks),'pageErrors':errors,'externalRequests':False}),flush=True)
finally:server.shutdown();server.server_close();thread.join(timeout=2)
