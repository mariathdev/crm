#!/usr/bin/env python3
"""Verify workflow destination pipelines and pipeline conditions in a real browser.
Run from the project root: python tests/workflow-pipelines-ui-smoke.py
All API calls are in-browser fixtures; no WhatsApp, AI or external service is used.
"""
import copy
import json
from http.server import SimpleHTTPRequestHandler,ThreadingHTTPServer
from pathlib import Path
import threading
from playwright.sync_api import sync_playwright,expect

root=Path(__file__).resolve().parents[1]/'public'
class Static(SimpleHTTPRequestHandler):
 def __init__(self,*a,**kw):super().__init__(*a,directory=str(root),**kw)
 def log_message(self,*a):pass
server=ThreadingHTTPServer(('127.0.0.1',0),Static)
threading.Thread(target=server.serve_forever,daemon=True).start()
base='http://127.0.0.1:'+str(server.server_port)
b2b='01111111-1111-4111-8111-111111111111'
pipelines=[{'id':'default','name':'Comercial B2C','isDefault':True,'stages':[['novo','Novo lead'],['proposta','Proposta B2C']]},{'id':b2b,'name':'Comercial B2B','stages':[['b2b-qual','Qualificar empresa'],['b2b-prop','Proposta B2B']]}]
fixture={'id':'pipeline-fixture','name':'Qualificação B2B','enabled':False,'trigger':{'type':'manual'},'graph':{'start':'move','nodes':[
 {'id':'move','type':'stage','title':'Mover contato','stageId':'novo','x':330,'y':100,'next':'condition'},
 {'id':'condition','type':'condition','title':'Qual é o funil?','field':'tag','operator':'equals','value':'Cliente','x':650,'y':100,'yes':'yes','no':'no'},
 {'id':'yes','type':'message','title':'Empresa','body':'Vamos preparar sua proposta comercial.','x':980,'y':50,'next':''},
 {'id':'no','type':'message','title':'Pessoa','body':'Vamos atender sua necessidade.','x':980,'y':350,'next':''}
]}}
state={'flow':copy.deepcopy(fixture),'writes':[],'previews':[]}
checks=[]
def check(name,value=True):
 assert value,name
 checks.append(name);print(f'{len(checks):02d}. {name}',flush=True)
html='''<!doctype html><html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/style.css"><link rel="stylesheet" href="/workflows.css"><style>body{display:block;background:#f4f7fc;margin:0;padding:20px}.workspace{max-width:none;padding:0}</style><script>window.crmAccess={can:id=>['automations.manage','automations.view','integrations.manage'].includes(id)};</script><script type="module" src="/workflows.js"></script></head><body><main class="workspace"></main></body></html>'''
def route_api(route):
 req=route.request;path=req.url.split('/api',1)[1].split('?')[0]
 if path=='/workflows':result=[copy.deepcopy(state['flow'])]
 elif path=='/workflows/pipeline-fixture/test':
  state['previews'].append(req.post_data_json);result={'steps':[],'finished':True}
 elif path=='/workflows/pipeline-fixture' and req.method=='PUT':
  state['flow']=copy.deepcopy(req.post_data_json);state['writes'].append(copy.deepcopy(state['flow']));result=copy.deepcopy(state['flow'])
 elif path=='/workflows/pipeline-fixture':result=copy.deepcopy(state['flow'])
 elif path=='/pipelines':result={'pipelines':pipelines,'defaultPipelineId':'default'}
 elif path=='/board':
  route.fulfill(status=403,content_type='application/json',body=json.dumps({'error':'Sem acesso ao painel de leads.'}));return
 elif path in ['/ai/agents','/quick-replies']:result=[]
 else:result={}
 route.fulfill(status=200,content_type='application/json',body=json.dumps(result))
try:
 with sync_playwright() as p:
  browser=p.chromium.launch(executable_path='/usr/bin/chromium',headless=True,args=['--no-sandbox'])
  page=browser.new_page(viewport={'width':1600,'height':1050});errors=[];page.on('pageerror',lambda error:errors.append(str(error)))
  page.route('**/api/**',route_api);page.route(base+'/pipeline-fixture',lambda route:route.fulfill(status=200,content_type='text/html',body=html))
  page.goto(base+'/pipeline-fixture');page.wait_for_function('()=>typeof window.openWorkflowStudio==="function"');page.evaluate('window.openWorkflowStudio()');page.locator('.wf-flow-name').click()
  page.locator('[data-node-id=move] .wf-node-title').click();expect(page.locator('#wf-stage-pipeline')).to_have_value('')
  check('Legacy destination remains the current lead pipeline, even without CRM board access')
  page.locator('#wf-stage-pipeline').select_option(b2b);expect(page.locator('#wf-stage-target')).to_have_value('b2b-qual')
  check('Choosing B2B shows only its own stages',page.locator('#wf-stage-target option').count()==2 and page.locator('#wf-stage-target option[value=novo]').count()==0)
  page.locator('#wf-stage-target').select_option('b2b-prop');page.get_by_role('button',name='Salvar fluxo',exact=True).click();expect(page.locator('.wf-status').first).to_contain_text('Rascunho salvo')
  check('Saved stage keeps an explicit destination and the selected stage',state['flow']['graph']['nodes'][0]['pipelineId']==b2b and state['flow']['graph']['nodes'][0]['stageId']=='b2b-prop')
  expect(page.locator('[data-node-id=move] .wf-node-preview')).to_contain_text('Comercial B2B');check('The block preview identifies the destination by name')
  page.locator('[data-node-id=condition] .wf-node-title').click();page.get_by_label('Verificar',exact=True).select_option('pipeline_id');page.get_by_label('Valor',exact=True).select_option(b2b);page.get_by_role('button',name='Salvar fluxo',exact=True).click();expect(page.locator('.wf-status').first).to_contain_text('Rascunho salvo')
  saved=state['flow']['graph']['nodes'][1];check('Pipeline conditions persist the real lead field and pipeline ID',saved['field']=='pipeline_id' and saved['value']==b2b)
  expect(page.locator('[data-node-id=condition] .wf-node-preview')).to_contain_text('Comercial B2B');check('Condition previews use names instead of opaque IDs')
  page.locator('[data-node-id=move] .wf-node-title').click();page.locator('#wf-stage-pipeline').select_option('');page.locator('#wf-stage-target').select_option('novo');page.get_by_role('button',name='Salvar fluxo',exact=True).click();expect(page.locator('.wf-status').first).to_contain_text('Rascunho salvo')
  check('Returning to the current pipeline removes the explicit cross-pipeline instruction','pipelineId' not in state['flow']['graph']['nodes'][0])
  page.get_by_role('button',name='Prévia dos caminhos',exact=True).click();page.get_by_label('Funil atual',exact=True).select_option(b2b);expect(page.get_by_label('Etapa atual',exact=True)).to_have_value('b2b-qual');page.get_by_role('button',name='Executar simulação',exact=True).click()
  expect(page.locator('.wf-test-finished')).to_be_visible();check('The simulator sends the selected pipeline with its matching stage',state['previews'][-1]['lead']['pipeline_id']==b2b and state['previews'][-1]['lead']['stage']=='b2b-qual')
  page.locator('.wf-preview-dialog .wf-dialog-close').click() if page.locator('.wf-preview-dialog .wf-dialog-close').count() else page.keyboard.press('Escape')
  state['flow']['graph']['nodes'][0].update({'pipelineId':'archived-pipeline','stageId':'archived-stage'})
  page.goto(base+'/pipeline-fixture');page.wait_for_function('()=>typeof window.openWorkflowStudio==="function"');page.evaluate('window.openWorkflowStudio()');page.locator('.wf-flow-name').click();page.locator('[data-node-id=move] .wf-node-title').click();expect(page.locator('#wf-stage-pipeline')).to_have_value('archived-pipeline');expect(page.locator('#wf-stage-target')).to_have_value('archived-stage')
  check('Unavailable historical pipeline and stage IDs are preserved for an operator to fix')
  check('No JavaScript errors occurred',not errors)
  browser.close()
finally:server.shutdown();server.server_close()
print(json.dumps({'passed':len(checks),'pageErrors':errors,'liveExternalRequests':False}))
