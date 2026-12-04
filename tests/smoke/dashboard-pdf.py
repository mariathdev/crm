#!/usr/bin/env python3
"""Dashboard donut/PDF checks against a fresh isolated local CRM.

Uses only fixture leads and disabled WhatsApp; no email, AI or ads requests.
Run: python tests/smoke/dashboard-pdf.py [--screenshots /tmp/follow-dashboard-qa]
Requires Python Playwright, Chromium and either pdftotext or pypdf.
"""
import argparse,json,os,secrets,shutil,socket,subprocess,tempfile,time
from datetime import date
from pathlib import Path
from urllib.request import urlopen
from urllib.parse import parse_qs, urlparse
from playwright.sync_api import sync_playwright,expect
ROOT=Path(__file__).resolve().parents[2]
OWNER='proprietario@example.test'
parser=argparse.ArgumentParser(description=__doc__);parser.add_argument('--screenshots',type=Path)
parser.add_argument('--chromium',default='/usr/bin/chromium');args=parser.parse_args()
pdftotext=shutil.which('pdftotext')
checks=[]
def check(name,condition=True):
 if not condition:raise AssertionError(name)
 checks.append(name);print(f'{len(checks):02d}. {name}',flush=True)

def expect_visible_lead_range(page, expected_dates):
 dates = [date.fromisoformat(stamp) for stamp in expected_dates]
 visible_range = ' a '.join(day.strftime('%d/%m') for day in dates)
 expect(page.locator('.dash-updated')).to_contain_text(visible_range)
 with page.expect_request(lambda request: '/metrics?' in request.url) as metrics:
  page.locator('.dash-leads-card .dash-row-link').first.click()
 detail = page.locator('.dash-lead-dialog')
 expect(detail.locator('.dash-lead-detail-header')).to_be_visible()
 scope = parse_qs(urlparse(metrics.value.url).query)
 assert [scope[key][0] for key in ('from', 'to')] == expected_dates
 full_range = ' a '.join(day.strftime('%d/%m/%Y') for day in dates)
 expect(detail.locator('.dash-lead-detail p.dash-muted')).to_contain_text(full_range)
 detail.get_by_role('button', name='Fechar').click()

with socket.socket() as sock:sock.bind(('127.0.0.1',0));port=sock.getsockname()[1]
base=f'http://127.0.0.1:{port}'
fixture=r'''
import {createAuth} from './src/auth/index.js';import {openCrm} from './src/crm.js';import {join} from 'node:path';
let raw='';for await(const piece of process.stdin)raw+=piece;const input=JSON.parse(raw),auth=createAuth({directory:input.directory,ownerEmail:input.owner}),req={headers:{},socket:{remoteAddress:'127.0.0.1'}};
const token=new URLSearchParams(new URL(auth.bootstrapUrl).hash.slice(1)).get('setup'),session=auth.setup({email:input.owner,password:input.password,token},req),authorized={headers:{cookie:session.cookies.map(value=>value.split(';')[0]).join('; ')},socket:req.socket};
const personal=auth.createTeamMember({name:'Ana QA',email:'dashboard-personal@example.test',jobRole:'sdr',password:input.password,permissions:['leads.view','dashboard.view','dashboard.export','tracking.view','channels.view']},authorized).member;
const reader=auth.createTeamMember({name:'Read only QA',email:'dashboard-reader@example.test',jobRole:'sdr',password:input.password,permissions:['leads.view','leads.view_all','dashboard.view','dashboard.view_team','tracking.view','channels.view']},authorized).member;
const crm=openCrm(join(input.directory,'inbox.sqlite'),{externalAutomations:true}),stamp=new Date().toISOString();
const leads=[];for(let index=0;index<12;index++){const lead=crm.captureLead({channel:'whatsapp',address:'551190000'+String(index).padStart(4,'0')+'@s.whatsapp.net',name:'Dashboard lead '+index,email:`dashboard${index}@example.test`,traffic:{utm_source:index===11?'Fonte protegida QA':index<6?'Google':index<9?'Meta':'Indicação',utm_campaign:'Campanha de demonstração',occurredAt:stamp}});crm.assignLead(lead.id,{id:index===11?'foreign-user':personal.id,name:index===11?'Pessoa fora do acesso':personal.name});if(index%3===0)crm.setOutcome(lead.id,{status:'won',value:100+index},{userId:personal.id,userName:personal.name});else if(index%3===1)crm.move(lead.id,'qualificacao');leads.push(lead.id);}crm.close();auth.close();process.stdout.write(JSON.stringify({personal:personal.email,reader:reader.email,leads}));
'''
with tempfile.TemporaryDirectory(prefix='follow-dashboard-pdf-qa-') as temporary:
 directory=Path(temporary);os.chmod(directory,0o700);password=secrets.token_urlsafe(28)
 seeded=subprocess.run(['node','--input-type=module','-e',fixture],cwd=ROOT,input=json.dumps({'directory':str(directory/'data'),'owner':OWNER,'password':password}),text=True,capture_output=True)
 if seeded.returncode:raise RuntimeError('Could not seed isolated dashboard QA')
 records=json.loads(seeded.stdout);log=directory/'server.log'
 def api(context,path,method='GET',data=None,status=200):
  response=context.request.fetch(base+path,method=method,data=data,timeout=30000)
  if response.status!=status:raise AssertionError(f'{method} {path}: expected HTTP {status}, got {response.status}')
  return response
 def text_of_pdf(response,name):
  target=directory/name;target.write_bytes(response.body());assert target.read_bytes().startswith(b'%PDF-')
  if pdftotext:
   result=subprocess.run([pdftotext,str(target),'-'],capture_output=True,encoding='utf-8',check=True);return result.stdout
  from pypdf import PdfReader
  return '\n'.join(page.extract_text() for page in PdfReader(target).pages)
 with log.open('w') as output:
  server=subprocess.Popen(['node','src/server.js'],cwd=ROOT,env={**os.environ,'DATA_DIR':str(directory/'data'),'PORT':str(port),'WHATSAPP_ENABLED':'0', 'CRM_LEGACY_SQLITE_CHARACTERIZATION': '1'},stdout=output,stderr=output)
  try:
   for _ in range(150):
    if server.poll() is not None:raise RuntimeError('Isolated dashboard server exited')
    try:
     if urlopen(base+'/api/auth/status',timeout=.5).status==200:break
    except Exception:time.sleep(.1)
   else:raise RuntimeError('Isolated dashboard server did not start')
   with sync_playwright() as p:
    browser=p.chromium.launch(executable_path=args.chromium,headless=True,args=['--no-sandbox']);anonymous=browser.new_context()
    admin=browser.new_context(viewport={'width':1512,'height':1100});personal=browser.new_context();reader=browser.new_context()
    for context,email in [(admin,OWNER),(personal,records['personal']),(reader,records['reader'])]:api(context,'/api/auth/login','POST',{'email':email,'password':password})
    route='/api/dashboard/export.pdf?pipelineId=default&timezone=America%2FSao_Paulo'
    api(anonymous,route,status=401);api(reader,route,status=403);check('PDF export requires an authenticated identity with the export capability')
    own=api(personal,route);check('PDF is returned as an actual downloadable PDF file','application/pdf' in own.headers.get('content-type','') and 'attachment' in own.headers.get('content-disposition',''))
    text=text_of_pdf(own,'personal.pdf');check('PDF applies lead scope before origin distributions and tables','Google' in text and 'Fonte protegida QA' not in text and 'Pessoa fora do acesso' not in text)
    full=text_of_pdf(api(admin,route),'admin.pdf');check('Authorized management export includes the complete selected source cohort','Fonte protegida QA' in full)
    page=admin.new_page();errors=[];page.on('pageerror',lambda error:errors.append(str(error)));page.goto(base);page.locator('#nav-dashboard').click();expect(page.locator('#dashboard-workspace')).to_be_visible();expect(page.locator('.dash-donut-figure')).to_have_count(2)
    check('Dashboard shows two donut charts with readable percentage legends',page.locator('.dash-donut-legend li').count()>=4 and '%' in page.locator('.dash-donut-legend').first.inner_text())
    check('Chart denominators distinguish stock and received leads','estoque atual' in page.locator('.dash-stage-distribution-card').inner_text() and 'leads recebidos no período' in page.locator('.dash-source-distribution-card').inner_text())
    check('Only one navigation item is marked current',page.locator('.nav-item[aria-current="page"]').count()==1)
    for width,height in [(1440,900),(390,844),(320,640)]:
     page.set_viewport_size({'width':width,'height':height});page.evaluate('scrollTo(0,0)')
     rect=page.locator('.dash-kpi').first.bounding_box()
     check(f'First commercial KPI fits at {width}px (y={round(rect["y"])} px)',rect['y']<=360 and rect['y']+rect['height']<=height)
    page.locator('.dash-service > summary').press('Enter')
    expect(page.locator('.dash-service .dash-kpi').first).to_be_visible()
    page.locator('.dash-service > summary').press('Space')
    for days in ['7','90','30']:
     with page.expect_response(lambda response: '/api/dashboard?' in response.url):page.locator(f'[data-period="{days}"]').click()
     expect(page.locator(f'[data-period="{days}"]')).to_have_attribute('aria-pressed','true')
    applied_dates=[page.locator(selector).input_value() for selector in ('#dash-from','#dash-to')]
    page.locator('[data-period="custom"]').click()
    expect(page.locator('#dash-from')).to_be_focused()
    page.locator('#dash-from').fill('2040-01-01')
    page.locator('.dash-filter-apply').click()
    expect(page.locator('.dash-feedback')).to_contain_text('período válido')
    page.locator('#dash-advanced > summary').click()
    page.set_viewport_size({'width':1440,'height':900})
    page.locator('#dash-export > summary').press('Enter')
    with page.expect_download() as pending_csv:page.get_by_role('button',name='Exportar CSV',exact=True).click()
    csv=pending_csv.value;csv_path=directory/'recorte.csv';csv.save_as(csv_path)
    check('CSV keeps the applied ranges while custom dates are edited',
          all(stamp in csv.suggested_filename and stamp in csv_path.read_text(encoding='utf-8-sig') for stamp in applied_dates))
    export_button=page.get_by_role('button',name='Exportar PDF',exact=True)
    export_button.focus()
    page.keyboard.press('Shift+Tab')
    page.keyboard.press('Tab')
    expect(export_button).to_be_focused()
    with page.expect_download() as pending:page.keyboard.press('Enter')
    download=pending.value;check('Keyboard navigation and Enter download a PDF using the applied dashboard filters',
                                 download.suggested_filename.endswith('.pdf') and all(stamp in download.suggested_filename for stamp in applied_dates))
    export_path=directory/'browser.pdf';download.save_as(export_path);check('Browser download contains a real PDF',export_path.read_bytes().startswith(b'%PDF-'))
    if args.screenshots:args.screenshots.mkdir(parents=True,exist_ok=True);page.screenshot(path=str(args.screenshots/'dashboard-desktop.png'),full_page=True)
    page.set_viewport_size({'width':390,'height':844});check('Percentage charts and export controls fit a 390px viewport',page.evaluate('document.documentElement.scrollWidth<=innerWidth+1'))
    if args.screenshots:page.screenshot(path=str(args.screenshots/'dashboard-mobile.png'),full_page=True)
    page.route('**/api/dashboard?*',lambda route:route.fulfill(status=503,json={'error':'Falha temporária de teste'}),times=1)
    page.locator('[data-period="7"]').click()
    expect(page.locator('.dash-feedback')).to_contain_text('Falha temporária de teste')
    expect(page.locator('.dash-feedback')).to_contain_text('último resultado carregado')
    expect(page.locator('.dash-kpi').first).to_be_visible()
    expect(page.locator('#dash-export button').first).to_be_disabled()
    expect_visible_lead_range(page, applied_dates)
    check('Lead detail keeps the date range of the visible table when the next filter request fails')
    retry_dates=[page.locator(selector).input_value() for selector in ('#dash-from','#dash-to')]
    start, end = map(date.fromisoformat, retry_dates)
    assert (end - start).days == 6 and retry_dates != applied_dates
    page.get_by_role('button',name='Atualizar',exact=True).click()
    expect(page.locator('#dash-export button').first).to_be_enabled()
    check('A failed reload retains the last result and export resumes after recovery')
    expect_visible_lead_range(page, retry_dates)
    check('After recovery the visible table and its lead detail use the newly applied seven-day period')
    readonly=reader.new_page();readonly.goto(base);readonly.locator('#nav-dashboard').click();expect(readonly.locator('#dashboard-workspace')).to_be_visible();expect(readonly.get_by_role('button',name='Exportar PDF',exact=True)).not_to_be_visible();check('Readers without export permission cannot use the PDF control')
    expect(readonly.locator('#dash-export')).not_to_be_visible()
    private_page=personal.new_page();private_page.goto(base);private_page.locator('#nav-dashboard').click()
    expect(private_page.locator('.dash-updated')).to_contain_text('Meu atendimento')
    check('Export formats follow the capability and the personal audience is identified on screen')
    check('Dashboard reports no unhandled JavaScript errors',not errors);browser.close()
   print(json.dumps({'passed':len(checks),'externalProviderRequests':False}),flush=True)
  finally:
   server.terminate()
   try:server.wait(timeout=8)
   except subprocess.TimeoutExpired:server.kill();server.wait()
