#!/usr/bin/env python3
"""Exercise real canvas pointer/keyboard interactions against isolated in-browser API fixtures.

Run: python tests/smoke/workflow-interactions.py [--screenshots /tmp/follow-workflow-drag-qa]
Requires Python Playwright and Chromium. No real provider, WhatsApp, email or webhook is used.
"""
import argparse
import copy
import json
from pathlib import Path
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
import threading
from playwright.sync_api import sync_playwright, expect

parser=argparse.ArgumentParser(description=__doc__)
parser.add_argument('--screenshots',type=Path)
args=parser.parse_args()
if args.screenshots:args.screenshots.mkdir(parents=True,exist_ok=True)
root=Path(__file__).resolve().parents[2]/'web'
class Static(SimpleHTTPRequestHandler):
    def __init__(self,*a,**kw):super().__init__(*a,directory=str(root),**kw)
    def log_message(self,*a):pass
server=ThreadingHTTPServer(('127.0.0.1',0),Static)
threading.Thread(target=server.serve_forever,daemon=True).start()
base='http://127.0.0.1:'+str(server.server_port)
fixture={'id':'drag-fixture','name':'Jornada de demonstração','enabled':False,'trigger':{'type':'manual'},'graph':{'start':'a','nodes':[
 {'id':'a','type':'message','title':'Boas-vindas','body':'Olá, como podemos ajudar?','x':330,'y':90,'next':'b'},
 {'id':'b','type':'message','title':'Entender a necessidade','body':'Conte um pouco sobre o seu negócio.','x':710,'y':90,'next':''},
 {'id':'c','type':'choice','title':'Escolher um caminho','body':'O que deseja fazer?','x':330,'y':430,'options':[{'id':'c1','label':'Conhecer os planos','value':'1','next':''},{'id':'c2','label':'Falar com a equipe','value':'2','next':''}]},
 {'id':'d','type':'condition','title':'Já é cliente?','x':710,'y':430,'field':'tag','operator':'contains','value':'Cliente','yes':'','no':''},
 {'id':'h','type':'http','title':'Atualizar outra ferramenta','x':1100,'y':90,'method':'POST','url':'https://example.test/webhook','headers':{},'body':'{}','next':'','error':''}
]}}
state={'flow':copy.deepcopy(fixture),'writes':[]}
checks=[]
def check(name,condition=True):
    if not condition:raise AssertionError(name)
    checks.append(name)
    print(f'{len(checks):02d}. {name}',flush=True)
html='''<!doctype html><html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/style.css"><link rel="stylesheet" href="/workflows.css"><style>body{display:block;background:#f4f7fc;margin:0;padding:24px}.workspace{max-width:none;padding:0}.wf-editor{height:790px;max-height:none;min-height:0}#workflows-workspace{display:block}</style><script>window.testCaps=new Set(['automations.manage','automations.view','integrations.manage']);window.crmAccess={can:id=>window.testCaps.has(id)};</script><script type="module" src="/workflows.js"></script></head><body><main class="workspace"></main></body></html>'''

def fixture_route(route):
    request=route.request;path=request.url.split('/api',1)[1].split('?')[0]
    if path=='/workflows':result=[copy.deepcopy(state['flow'])]
    elif path=='/workflows/drag-fixture' and request.method=='PUT':
        result=request.post_data_json;state['flow']=copy.deepcopy(result);state['writes'].append(copy.deepcopy(result))
    elif path=='/workflows/drag-fixture':result=copy.deepcopy(state['flow'])
    elif path=='/ai/agents':result=[{'id':'agent-fixture','name':'Assistente comercial','enabled':True}]
    elif path=='/quick-replies':result=[]
    elif path=='/board':result={'leads':[],'stages':[['novo','Novo lead'],['qualificado','Qualificado']]}
    else:result={}
    route.fulfill(status=200,content_type='application/json',body=json.dumps(result))

with sync_playwright() as p:
    browser=p.chromium.launch(executable_path='/usr/bin/chromium',headless=True,args=['--no-sandbox'])
    page=browser.new_page(viewport={'width':1680,'height':1100},device_scale_factor=1)
    errors=[];page.on('pageerror',lambda e:errors.append(str(e)))
    page.route('**/api/**',fixture_route)
    page.route('**/flow-fixture',lambda route:route.fulfill(status=200,content_type='text/html',body=html))
    def open_fixture():
        state['flow']=copy.deepcopy(fixture);state['writes']=[]
        page.goto(base+'/flow-fixture');page.wait_for_function('()=>typeof window.openWorkflowStudio==="function"')
        page.evaluate('window.openWorkflowStudio()');page.locator('.wf-flow-name').click();expect(page.locator('.wf-node')).to_have_count(5)
    def card(node):return page.locator('.wf-node[data-node-id="'+node+'"]')
    def port(node,key='next'):
        return (page.locator('.wf-trigger') if node=='$start' else card(node)).locator('[data-port="'+key+'"]')
    def knob(node,key='next'):
        item=port(node,key).locator('.wf-port-knob');item.scroll_into_view_if_needed();return item
    def point(locator,dx=.5,dy=.5):
        r=locator.bounding_box();return {'x':r['x']+r['width']*dx,'y':r['y']+r['height']*dy}
    def empty_point():
        return page.locator('.wf-viewport').evaluate('''viewport=>{const b=viewport.getBoundingClientRect();for(let y=b.bottom-80;y>b.top+90;y-=40)for(let x=b.right-65;x>b.left+100;x-=45){const e=document.elementFromPoint(x,y);if(e&&viewport.contains(e)&&!e.closest('.wf-node,.wf-trigger,button,input,textarea,select,.wf-canvas-tools,.wf-zoom,.wf-link-hint,.wf-block-picker'))return{x,y};}throw Error('No empty visible canvas area');}''')
    def drag(start,end,steps=12):
        page.mouse.move(start['x'],start['y']);page.mouse.down();page.mouse.move(end['x'],end['y'],steps=steps);page.mouse.up();page.wait_for_timeout(100)
    def save():
        before=len(state['writes']);page.locator('.wf-editor-actions > .wf-primary').click();page.wait_for_function('()=>document.querySelector(".wf-status").textContent.includes("Rascunho salvo")')
        check('Canvas saves exactly one API update',len(state['writes'])==before+1)
        return state['writes'][-1]
    def node(payload,node_id):return next(n for n in payload['graph']['nodes'] if n['id']==node_id)
    open_fixture()
    check('Editor presents explicit draggable output circles',page.locator('.wf-port-knob').count()==9)
    card('a').locator('.wf-node-title').click();expect(page.locator('.wf-inspector h3')).to_have_text('Mensagem');page.locator('.wf-palette-item').filter(has_text='Temporizador').click();saved=save();added=next(n for n in saved['graph']['nodes'] if n['id'] not in ['a','b','c','d','h']);check('A normal title click selects the block before inserting a connected palette action',node(saved,'a')['next']==added['id'] and added['next']=='b');open_fixture()
    # Whole-card surfaces, zoom scaling and no accidental text editing/select mutation.
    before=point(card('a'));start=point(card('a').locator('.wf-node-preview'))
    drag(start,{'x':start['x']+85,'y':start['y']+51})
    after=point(card('a'));saved=save()
    check('A non-editable message preview drags the entire block',abs(after['x']-before['x']-85)<3 and abs(after['y']-before['y']-51)<3)
    check('Block drag converts screen pixels through canvas zoom',node(saved,'a')['x']==430 and node(saved,'a')['y']==150)
    open_fixture();original=card('a').evaluate('(e)=>({left:e.style.left,top:e.style.top})');start=point(card('a').locator('.wf-node-type'))
    page.mouse.move(start['x'],start['y']);page.mouse.down();page.mouse.move(start['x']+90,start['y']+70,steps=8);page.keyboard.press('Escape');page.mouse.up()
    check('Escape cancels block drag and restores the original position',card('a').evaluate('(e)=>({left:e.style.left,top:e.style.top})')==original)
    # Real connection drag and cycle prevention.
    drag(point(knob('b')),point(card('c').locator('.wf-input')))
    saved=save();check('Dragging an output circle to an existing input links those blocks',node(saved,'b')['next']=='c')
    open_fixture();drag(point(knob('b')),point(card('a').locator('.wf-input')))
    expect(page.locator('.wf-status').first).to_contain_text('ciclo');saved=save()
    check('A connection that creates a cycle is rejected without changing the graph',node(saved,'b')['next']=='')
    open_fixture();port('b').click();card('c').locator('.wf-node-preview').click();saved=save();check('Click-to-connect still links an output to a block surface',node(saved,'b')['next']=='c')
    # Empty canvas release opens a search menu and creation remains one undo action.
    open_fixture();drop=empty_point();expected=page.locator('.wf-scene').evaluate('(e,p)=>{const r=e.getBoundingClientRect();return{x:Math.round((p.x-r.left)/.85),y:Math.round((p.y-r.top)/.85)}}',drop)
    start=point(knob('a'));page.mouse.move(start['x'],start['y']);page.mouse.down();page.mouse.move(drop['x'],drop['y'],steps=12)
    check('Dragging a connection previews its path on the canvas',page.locator('.wf-connection-preview').count()==1)
    page.mouse.up();expect(page.locator('#wf-block-picker')).to_be_visible()
    check('Dropping a circle in empty space opens a contextual block picker',page.locator('.wf-node').count()==5)
    if args.screenshots:page.screenshot(path=str(args.screenshots/'picker-desktop.png'),full_page=True)
    page.get_by_role('searchbox',name='Buscar tipo de bloco').fill('temporizador');page.locator('[data-block-type="delay"]').click();expect(page.locator('#wf-block-picker')).to_have_count(0)
    saved=save();added=next(n for n in saved['graph']['nodes'] if n['id'] not in ['a','b','c','d','h'])
    check('Picker creates the selected block and connects the original output',added['type']=='delay' and node(saved,'a')['next']==added['id'] and added['next']=='b')
    check('New blocks use the release position at the active zoom',added['x']==max(20,expected['x']) and added['y']==max(20,expected['y']))
    page.get_by_role('button',name='Desfazer última alteração',exact=True).click();saved=save()
    check('One undo restores both the previous connection and node count',len(saved['graph']['nodes'])==5 and node(saved,'a')['next']=='b')
    # Every output family uses the same link semantics.
    for source,key,kind,match in [('$start','start','condition','condicao'),('c','option:1','ai','agente'),('d','no','handoff','humano'),('h','error','message','mensagem')]:
        open_fixture();start=point(knob(source,key));drop=empty_point();drag(start,drop);expect(page.locator('#wf-block-picker')).to_be_visible()
        page.get_by_role('searchbox',name='Buscar tipo de bloco').fill(match);page.locator('[data-block-type="'+kind+'"]').click();saved=save();added=next(n for n in saved['graph']['nodes'] if n['id'] not in ['a','b','c','d','h'])
        actual=saved['graph']['start'] if source=='$start' else node(saved,source)['options'][1]['next'] if key=='option:1' else node(saved,source)[key]
        check('Picker preserves the exact '+source+'/'+key+' output',actual==added['id'] and added['type']==kind)
        if kind=='handoff':
            page.get_by_role('textbox',name='Mensagem antes da transferência',exact=True).fill('Vou encaminhar sua conversa para a equipe comercial.')
            saved=save();check('The human-transfer notice can be customized and persists on the node',node(saved,added['id'])['message']=='Vou encaminhar sua conversa para a equipe comercial.')
    # Keyboard path, cancellation and outside drop.
    open_fixture();port('b').scroll_into_view_if_needed();port('b').focus();page.keyboard.press('Enter');expect(page.locator('#wf-block-picker')).to_be_visible();page.get_by_role('searchbox',name='Buscar tipo de bloco').fill('condicao');page.keyboard.press('Enter');check('Keyboard can search and create a connected block',page.locator('.wf-node').count()==6)
    open_fixture();drag(point(knob('b')),empty_point());page.keyboard.press('Escape');check('Escape cancels block picking without creating a node',page.locator('#wf-block-picker').count()==0 and page.locator('.wf-node').count()==5)
    start=point(knob('b'));drag(start,{'x':8,'y':8});check('Releasing outside the canvas never creates a node or picker',page.locator('#wf-block-picker').count()==0 and page.locator('.wf-node').count()==5)
    # Permission checks are local affordances; production server independently enforces them.
    open_fixture();page.evaluate('window.testCaps.delete("integrations.manage")');drag(point(knob('b')),empty_point());expect(page.locator('#wf-block-picker')).to_be_visible();check('The picker omits integration blocks without integration permission',page.locator('[data-block-type="http"]').count()==0);page.keyboard.press('Escape')
    page.evaluate('window.testCaps.delete("automations.manage")');original=card('a').evaluate('(e)=>({left:e.style.left,top:e.style.top})');start=point(card('a').locator('.wf-node-preview'));drag(start,{'x':start['x']+50,'y':start['y']+40});drag(point(knob('b')),empty_point());page.keyboard.press('Delete');page.keyboard.press('Control+s');check('Read-only users cannot move, connect, pick, delete or save blocks',original==card('a').evaluate('(e)=>({left:e.style.left,top:e.style.top})') and page.locator('.wf-node').count()==5 and page.locator('#wf-block-picker').count()==0 and not state['writes'])
    # Real touch events use the same pointer gestures without scrolling the page.
    open_fixture();cdp=page.context.new_cdp_session(page);cdp.send('Emulation.setTouchEmulationEnabled',{'enabled':True,'maxTouchPoints':1})
    start=point(card('a').locator('.wf-node-preview'))
    cdp.send('Input.dispatchTouchEvent',{'type':'touchStart','touchPoints':[start]})
    for i in range(1,11):cdp.send('Input.dispatchTouchEvent',{'type':'touchMove','touchPoints':[{'x':start['x']+68*i/10,'y':start['y']+51*i/10}]})
    cdp.send('Input.dispatchTouchEvent',{'type':'touchEnd','touchPoints':[]});saved=save()
    check('Touch dragging moves non-editable block surfaces at the active zoom',node(saved,'a')['x']==410 and node(saved,'a')['y']==150)
    open_fixture();start=point(knob('b'));drop=empty_point();cdp.send('Input.dispatchTouchEvent',{'type':'touchStart','touchPoints':[start]});cdp.send('Input.dispatchTouchEvent',{'type':'touchMove','touchPoints':[drop]});cdp.send('Input.dispatchTouchEvent',{'type':'touchCancel','touchPoints':[]})
    check('A cancelled touch connection never opens a picker or creates blocks',page.locator('.wf-node').count()==5 and page.locator('#wf-block-picker').count()==0)
    cdp.send('Emulation.setTouchEmulationEnabled',{'enabled':False,'maxTouchPoints':1})
    # Small screens must keep the picker inside the visible canvas.
    page.set_viewport_size({'width':390,'height':844});open_fixture();port('b').scroll_into_view_if_needed();port('b').focus();page.keyboard.press('Enter');expect(page.locator('#wf-block-picker')).to_be_visible();rect=page.locator('#wf-block-picker').bounding_box();check('The picker fits a 390px mobile viewport',rect['x']>=0 and rect['x']+rect['width']<=391)
    if args.screenshots:page.screenshot(path=str(args.screenshots/'picker-mobile.png'),full_page=True)
    page.keyboard.press('Escape')
    block=page.get_by_label('Bloco da jornada',exact=True)
    block.select_option('c')
    page.get_by_role('button',name='Configurar',exact=True).press('Enter')
    expect(page.locator('.wf-inspector')).to_be_focused()
    expect(page.get_by_label('Nome do bloco',exact=True)).to_have_value('Escolher um caminho')
    page.get_by_label('Nome do bloco',exact=True).fill('Escolha de atendimento')
    page.get_by_label('Nome do bloco',exact=True).press('Escape')
    expect(block).to_be_focused()
    expect(page.locator('.wf-inspector')).to_be_hidden()
    saved=save()
    check('Mobile inspector edits a branch without dragging and returns focus',node(saved,'c')['title']=='Escolha de atendimento')
    check('Browser reports no unhandled JavaScript errors',not errors)
    print(json.dumps({'passed':len(checks),'pageErrors':errors,'liveExternalRequests':False}))
    browser.close()
server.shutdown();server.server_close()
