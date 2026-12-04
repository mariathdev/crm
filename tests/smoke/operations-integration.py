#!/usr/bin/env python3
"""Isolated real HTTP/browser checks for CRM tasks, calendars, company knowledge and transcripts.

Run: python tests/smoke/operations-integration.py [--api-only] [--screenshots /tmp/follow-ops-qa]
Requires Python Playwright and Chromium. Uses only fake accounts and local calendars.
No external provider, mailbox, meeting, calendar or AI request is made.
"""
import argparse
import base64
from datetime import datetime, timedelta, timezone
import json
import os
from pathlib import Path
import re
import secrets
import subprocess
import tempfile
import time
from urllib.parse import urlparse
from urllib.request import urlopen
from playwright.sync_api import sync_playwright, expect

ROOT=Path(__file__).resolve().parents[2]
parser=argparse.ArgumentParser(description=__doc__)
parser.add_argument('--port',type=int,default=3370)
parser.add_argument('--api-only',action='store_true')
parser.add_argument('--chromium',default='/usr/bin/chromium')
parser.add_argument('--screenshots',type=Path)
args=parser.parse_args();BASE=f'http://127.0.0.1:{args.port}'
checks=[];private=[];errors=[]

def scrub(value):
 value=str(value)
 for secret in private:value=value.replace(secret,'[redacted]')
 return re.sub(r'#(?:setup|token)=[^\s\"<>]+','#token=[redacted]',value)

def check(name,condition=True):
 if not condition:raise AssertionError(name)
 checks.append(name);print(f'{len(checks):02d}. {name}',flush=True)

def api(context,path,method='GET',data=None,expected=200,public=False):
 response=context.request.fetch(BASE+('' if public else '/api')+path,method=method,data=data,timeout=20000)
 statuses=[expected] if isinstance(expected,int) else list(expected)
 if response.status not in statuses:raise AssertionError(f'{method} {scrub(path)}: expected {statuses}, got {response.status}: {scrub(response.text())}')
 return response.json() if 'application/json' in response.headers.get('content-type','') else response.text()

def unbox(value,key):return value.get(key,value) if isinstance(value,dict) else value

def login(browser,email,password):
 context=browser.new_context(viewport={'width':1512,'height':982})
 api(context,'/auth/login','POST',{'email':email,'password':password})
 return context

with tempfile.TemporaryDirectory(prefix='follow-operations-qa-') as temporary:
 directory=Path(temporary);os.chmod(directory,0o700);data_dir=directory/'data';password=secrets.token_urlsafe(28);private.append(password)
 fixture=r'''
 import {createAuth} from './src/auth/index.js';
 import {openCrm} from './src/crm.js';
 import {join} from 'node:path';
 let raw='';for await(const chunk of process.stdin)raw+=chunk;
 const data=JSON.parse(raw),auth=createAuth({directory:data.directory,ownerEmail:data.owner});
 const req={headers:{},socket:{remoteAddress:'127.0.0.1'}};
 const token=new URLSearchParams(new URL(auth.bootstrapUrl).hash.slice(1)).get('setup');
 const owner=auth.setup({email:data.owner,password:data.password,token},req);
 const authorized={headers:{cookie:owner.cookies.map(value=>value.split(';')[0]).join('; ')},socket:req.socket};
 const permissions={
  alice:['leads.view','tasks.view','tasks.create','calendar.view','calendar.manage','meetings.transcribe','company.view'],
  bob:['leads.view','leads.view_all','tasks.view','tasks.create','calendar.view','calendar.manage','meetings.transcribe'],
  reader:['leads.view','leads.view_all','tasks.view','calendar.view','company.view'],
  manager:['leads.view','leads.view_all','tasks.view','tasks.create','tasks.manage','tasks.view_team','calendar.view','calendar.manage','calendar.view_team','meetings.transcribe','company.view','company.manage']
 };
 const users={};for(const [name,caps]of Object.entries(permissions))users[name]=auth.createTeamMember({name:'Operations '+name,email:name+'@example.test',jobRole:'sdr',permissions:caps,password:data.password},authorized).member;
 const crm=openCrm(join(data.directory,'inbox.sqlite'));
 const a=crm.captureLead({channel:'demo',address:'operations-one',name:'Lead de Alice',email:'lead-one@example.test'});
 const b=crm.captureLead({channel:'demo',address:'operations-two',name:'Lead de Bob',email:'lead-two@example.test'});
 crm.assignLead(a.id,{id:users.alice.id,name:users.alice.name});crm.assignLead(b.id,{id:users.bob.id,name:users.bob.name});
 console.log(JSON.stringify({users,leads:{one:a.id,two:b.id}}));crm.close();auth.close();
 '''
 owner_email='proprietario@example.test'
 seeded=subprocess.run(['node','--input-type=module','-e',fixture],input=json.dumps({'directory':str(data_dir),'owner':owner_email,'password':password}),text=True,capture_output=True,cwd=ROOT)
 if seeded.returncode:raise RuntimeError(scrub(seeded.stderr))
 records=json.loads(seeded.stdout.strip().splitlines()[-1]);users=records['users'];lead_one=records['leads']['one'];lead_two=records['leads']['two']
 log=directory/'server.log';environment={**os.environ,'PORT':str(args.port),'DATA_DIR':str(data_dir),'WHATSAPP_ENABLED':'0', 'CRM_LEGACY_SQLITE_CHARACTERIZATION': '1'}
 with log.open('w') as output:
  server=subprocess.Popen(['node','src/server.js'],cwd=ROOT,env=environment,stdout=output,stderr=output)
  try:
   deadline=time.time()+20
   while time.time()<deadline:
    if server.poll() is not None:raise RuntimeError(scrub(log.read_text()))
    try:
     with urlopen(BASE+'/api/auth/status',timeout=1) as response:
      if response.status==200:break
    except Exception:time.sleep(.1)
   else:raise RuntimeError('Isolated test server did not start.')
   with sync_playwright() as playwright:
    browser=playwright.chromium.launch(executable_path=args.chromium,headless=True,args=['--no-sandbox'])
    owner=login(browser,owner_email,password);alice=login(browser,'alice@example.test',password);bob=login(browser,'bob@example.test',password);reader=login(browser,'reader@example.test',password);manager=login(browser,'manager@example.test',password)
    due=(datetime.now(timezone.utc)+timedelta(hours=2)).isoformat()
    task=api(alice,'/tasks','POST',{'title':'Qualificar lead da Alice','leadId':lead_one,'dueAt':due},expected=201)['task']
    check('Named personal task persists with assignee and execution deadline',task['assigneeId']==users['alice']['id'] and task['leadId']==lead_one)
    api(alice,'/tasks','POST',{'title':'Delegar sem acesso','dueAt':due,'assigneeId':users['bob']['id']},expected=403)
    api(reader,'/tasks','POST',{'title':'Sem criação','dueAt':due},expected=403)
    api(alice,'/tasks','POST',{'title':'Lead fora do acesso','dueAt':due,'leadId':lead_two},expected=404)
    check('Task creation respects explicit capability, delegation and lead scope')
    delegated=api(manager,'/tasks','POST',{'title':'Tarefa delegada para Bob','assigneeId':users['bob']['id'],'leadId':lead_two,'dueAt':due},expected=201)['task']
    check('Management sees team tasks while personal views stay scoped',len(api(manager,'/tasks')['tasks'])==2 and len(api(alice,'/tasks')['tasks'])==1 and api(bob,'/tasks')['tasks'][0]['id']==delegated['id'])
    api(bob,'/tasks/'+delegated['id'],'PATCH',{'status':'done'})
    check('Assigned attendant can complete a delegated task',api(manager,'/tasks/'+delegated['id'])['task']['status']=='done')
    overdue=api(alice,'/tasks','POST',{'title':'Prazo vencido QA','leadId':lead_one,'dueAt':(datetime.now(timezone.utc)-timedelta(minutes=2)).isoformat()},expected=201)['task']
    alerts=api(alice,'/task-alerts')['alerts'];alert=next(value for value in alerts if value['taskId']==overdue['id']);check('Expired deadlines produce an in-product alert',alert['type']=='overdue')
    api(bob,'/task-alerts/'+alert['id'],'PATCH',{},expected=404);api(alice,'/task-alerts/'+alert['id'],'PATCH',{})
    check('Alert acknowledgement is recipient scoped',any(value['id']==alert['id'] and value['readAt'] for value in api(alice,'/task-alerts')['alerts']))
    api(alice,'/tasks/'+overdue['id'],'PATCH',{'status':'done'})
    check('Completing a task resolves stale overdue alerts',not any(value['taskId']==overdue['id'] for value in api(alice,'/task-alerts')['alerts']))
    suggestions=api(alice,f'/tasks/suggestions?leadId={lead_one}')['suggestions'];suggestion=suggestions[0]
    accepted=api(alice,'/tasks/suggestions','POST',{'leadId':lead_one,'key':suggestion['key']},expected=201)['task'];replayed=api(alice,'/tasks/suggestions','POST',{'leadId':lead_one,'key':suggestion['key']},expected=201)['task']
    check('Context suggestions create an actual task only after acceptance and do not duplicate',accepted['id']==replayed['id'])
    selected=api(alice,'/calendars','POST',{'name':'Agenda de Alice','shared':True,'timezone':'America/Sao_Paulo'},expected=201)['calendar']
    meeting=api(alice,'/calendar-events','POST',{'calendarId':selected['id'],'title':'Reunião Lead Alice','leadId':lead_one,'start':'2030-01-11T14:00:00-03:00','end':'2030-01-11T14:30:00-03:00','timezone':'America/Sao_Paulo','meetingUrl':'https://meet.example.com/room','attendees':[{'name':'Contato','email':'lead-one@example.test'}],'transcriptionRequested':True,'requestId':'meeting-qa-1'},expected=201)['event']
    check('CRM meeting persists join link, lead, timezone and transcription intent',meeting['leadId']==lead_one and meeting['transcriptionRequested'] and meeting['start']=='2030-01-11T17:00:00.000Z')
    api(alice,'/calendar-events','POST',{'calendarId':selected['id'],'title':'Conflito','start':meeting['start'],'end':meeting['end']},expected=409)
    check('Overlapping calendar slots are rejected before scheduling')
    free=api(alice,f"/calendars/{selected['id']}/availability?start=2030-01-11T17:30:00Z&end=2030-01-11T18:00:00Z")
    check('Back-to-back meetings do not create false conflicts',free['available'])
    api(reader,'/calendar-events','POST',{'calendarId':selected['id'],'title':'Sem acesso','start':'2030-01-12T12:00:00Z','end':'2030-01-12T13:00:00Z'},expected=403)
    check('Calendar readers cannot create meetings')
    ics=api(alice,f"/calendars/{selected['id']}/export")
    check('iCalendar download contains the stored real meeting',isinstance(ics,str) and 'BEGIN:VCALENDAR' in ics and 'Reunião Lead Alice' in ics)
    imported_calendar=api(alice,'/calendars','POST',{'name':'Agenda importada'},expected=201)['calendar'];imported=api(alice,f"/calendars/{imported_calendar['id']}/import",'POST',{'content':ics})
    check('iCalendar imports into a local calendar without external writes',imported['imported']==1)
    foreign_ics=ics.replace('lead-one@example.test','lead-two@example.test').replace('UID:','UID:foreign-').replace('20300111T170000Z','20300113T170000Z').replace('20300111T173000Z','20300113T173000Z')
    hidden_import=api(alice,f"/calendars/{imported_calendar['id']}/import",'POST',{'content':foreign_ics})
    check('Calendar import responses do not reveal automatically matched leads outside the uploader scope',hidden_import['imported']==1 and not hidden_import['events'])
    hidden_sync=api(alice,f"/calendars/{imported_calendar['id']}/sync",'POST',{})
    check('Calendar sync responses apply the same linked-lead visibility rules',all(value.get('leadId')!=lead_two for value in hidden_sync['events']))
    busy=api(alice,f"/calendars/{imported_calendar['id']}/availability?start=2030-01-13T17:00:00Z&end=2030-01-13T17:30:00Z")
    check('Availability discloses only occupied time for a restricted linked meeting',not busy['available'] and busy['conflicts'][0]['title']=='Ocupado' and 'leadId' not in busy['conflicts'][0])

    connector=api(owner,'/calendars','POST',{'name':'Conector privado QA','shared':True,'provider':'connector','syncEnabled':False,'connector':{'listUrl':'https://calendar.example.com/list?token=fixture-calendar-secret','headers':{'Authorization':'Bearer fixture-private-calendar-key'}}},expected=201)['calendar']
    private.extend(['fixture-calendar-secret','fixture-private-calendar-key'])
    reader_calendar=next(value for value in api(reader,'/calendars')['calendars'] if value['id']==connector['id'])
    check('Calendar viewers never receive endpoint or authentication configuration','listUrl' not in json.dumps(reader_calendar) and 'fixture-calendar' not in json.dumps(reader_calendar) and reader_calendar['connector']['configured'])
    api(manager,'/calendars','POST',{'name':'Sem integração','provider':'connector','connector':{'listUrl':'https://calendar.example.com/list'}},expected=403)
    check('Connecting an external calendar requires integration management in addition to calendar access')
    transcript=api(alice,f"/meetings/{meeting['id']}/transcripts",'POST',{'title':'Resumo confirmado','text':'Consultora: Vamos enviar a proposta.\nCliente: Combinado.','provider':'manual','requestId':'manual-note-1'},expected=201)['transcript']
    check('Meeting notes and transcripts are archived on the respective lead',transcript['leadId']==lead_one and transcript['status']=='complete' and api(alice,f'/transcripts?leadId={lead_one}')['transcripts'][0]['id']==transcript['id'])
    session=api(alice,f"/meetings/{meeting['id']}/sessions",'POST',{'requestId':'recording-owner-1'},expected=201)['transcript'];api(bob,f"/transcripts/{session['id']}/finish",'POST',{},expected=[403,404]);api(alice,f"/transcripts/{session['id']}/finish",'POST',{})
    check('A shared-calendar user cannot finish another person recording session')
    settings=api(owner,'/meeting-settings');hook=urlparse(settings['incomingUrl']).path;private.extend([settings['incomingUrl'],hook.split('/')[-1]])
    callback={'eventId':meeting['id'],'leadId':lead_two,'idempotencyKey':'callback-1','transcript':{'text':'Transcrição externa vinculada à reunião correta.','provider':'Meeting connector'}}
    anonymous=browser.new_context();first=api(anonymous,hook,'POST',callback,expected=[200,202],public=True);again=api(anonymous,hook,'POST',callback,expected=[200,202],public=True)
    check('Signed meeting webhook accepts and deduplicates automatic transcript delivery',first.get('accepted') and again.get('replayed'))
    check('Public transcript receipt never returns archived conversation text','text' not in json.dumps(first) and 'Transcrição externa' not in json.dumps(first))
    archives=api(alice,f'/transcripts?leadId={lead_one}')['transcripts'];check('Callback-supplied lead IDs cannot move transcripts to another lead',any('Transcrição externa' in value['text'] for value in archives) and not api(owner,f'/transcripts?leadId={lead_two}')['transcripts'])
    api(anonymous,hook[:-1]+('A' if hook[-1]!='A' else 'B'),'POST',callback,expected=404,public=True)
    profile=api(owner,'/company-profile','PUT',{'name':'Bluevechub QA','description':'Operações B2B e B2C','services':'Plataforma B2B\nServiços B2C','billingModels':'Mensalidade e implantação','prospectingGoals':'Prospectar novas empresas','idealCustomer':'Empresas em expansão','shareWithAgents':True})['profile']
    check('Campaign intelligence stores company offerings, revenue model and prospecting objectives',profile['name']=='Bluevechub QA' and profile['shareWithAgents'])
    document=api(owner,'/company-files','POST',{'name':'briefing.txt','mime':'text/plain','kind':'document','data':base64.b64encode(b'Diferenciais e objetivos comerciais da empresa.').decode()},expected=201)['file']
    check('Additional intelligence files are actually stored and extracted',document['characters']>0 and 'Diferenciais' in api(owner,f"/company-files/{document['id']}/download"))
    logo_data='iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jQd0AAAAASUVORK5CYII='
    logo=api(owner,'/company-files','POST',{'name':'logo.png','kind':'logo','mime':'image/png','data':logo_data},expected=201)['file']
    check('Company logo is linked to its intelligence profile',api(owner,'/company-profile')['profile']['logoId']==logo['id'])
    api(alice,'/company-profile','PUT',{'name':'Não autorizado'},expected=403);api(bob,'/company-profile',expected=403)
    check('Company intelligence has separate view and edit permissions')
    other=api(owner,'/accounts','POST',{'name':'Empresa isolada QA'},expected=201);other_id=other.get('workspace',other).get('id') or other.get('id');api(owner,'/accounts/switch','POST',{'workspaceId':other_id})
    check('Tasks, calendars, profiles and transcript records stay isolated between companies',not api(owner,'/tasks')['tasks'] and not api(owner,'/calendars')['calendars'] and not api(owner,'/company-profile')['profile']['name'])
    api(owner,'/calendar-events/'+meeting['id'],expected=404);api(owner,'/tasks/'+task['id'],expected=404);api(owner,'/transcripts/'+transcript['id'],expected=404)
    api(owner,'/accounts/switch','POST',{'workspaceId':'default'})
    if not args.api_only:
     page=owner.new_page();page.on('pageerror',lambda error:errors.append(str(error)));page.goto(BASE);page.locator('#nav-tasks').click();expect(page.locator('#tasks-workspace')).to_be_visible();page.get_by_role('button',name='Nova tarefa',exact=True).click();expect(page.locator('.ops-task-dialog')).to_be_visible();page.locator('#task-title').fill('Tarefa criada pela interface');page.locator('#task-due').fill((datetime.now()+timedelta(days=2)).strftime('%Y-%m-%dT%H:%M'));page.locator('.ops-task-dialog').get_by_role('button',name='Criar tarefa',exact=True).click();expect(page.locator('#tasks-workspace')).to_contain_text('Tarefa criada pela interface');check('Task form saves through the real backend')
     row=page.locator('.ops-task-row').filter(has_text='Tarefa criada pela interface')
     page.locator('#task-date-summary').press('Enter')
     page.locator('#task-from').fill('2099-01-01')
     page.locator('#task-until').fill('2098-01-01')
     page.get_by_role('button',name='Aplicar filtros').click()
     expect(page.locator('#task-until')).to_be_focused()
     page.locator('#task-until').fill('2099-01-02')
     page.get_by_role('button',name='Aplicar filtros').click()
     expect(row).to_have_count(0);expect(page.locator('#task-result-count')).to_have_text('0 tarefas')
     expect(page.locator('#task-date-summary')).to_contain_text('01/01/2099')
     page.locator('#task-date-summary').press('Enter')
     page.get_by_role('button',name='Limpar prazo').click()
     expect(row).to_be_visible();expect(page.locator('#task-date-summary')).to_be_focused()
     page.locator('#task-search').fill('Tarefa criada pela interface')
     expect(page.locator('#task-result-count')).to_have_text('1 tarefa')
     row.get_by_role('checkbox').check();expect(row).to_have_count(0)
     page.locator('#task-status-filter').select_option('done');expect(row.get_by_role('checkbox')).to_be_checked()
     page.locator('#task-search').fill('');page.locator('#task-status-filter').select_option('open')
     check('Task dates, invalid range, clear and status transitions preserve the filter context and update the visible count')
     if args.screenshots:args.screenshots.mkdir(parents=True,exist_ok=True);page.screenshot(path=str(args.screenshots/'tasks-desktop.png'),full_page=True)
     page.locator('#nav-calendar').click();expect(page.locator('#calendar-workspace')).to_be_visible();page.get_by_role('button',name='Nova reunião',exact=True).click();expect(page.locator('.ops-event-dialog')).to_be_visible();page.locator('#event-title').fill('Reunião pela interface');page.locator('#event-calendar').select_option(selected['id']);page.locator('#event-start').fill('2030-01-15T14:00');page.locator('#event-end').fill('2030-01-15T15:00');page.locator('#event-meeting-url').fill('https://meet.example.com/ui-room');page.locator('.ops-event-dialog').get_by_role('button',name='Agendar reunião',exact=True).click();expect(page.locator('.ops-event-dialog')).not_to_be_visible();check('Calendar meeting form saves a real event without opening or recording an external meeting')
     page.locator('#calendar-view-list').click();expect(page.locator('#calendar-view-list')).to_have_attribute('aria-pressed','true')
     current_period=page.locator('.ops-calendar-period h2').inner_text()
     page.locator('#calendar-next').click();expect(page.locator('.ops-calendar-period h2')).not_to_have_text(current_period)
     expect(page.locator('#calendar-next')).to_be_focused()
     page.locator('#calendar-today').click();expect(page.locator('.ops-calendar-period h2')).to_have_text(current_period)
     check('Calendar list identifies the date range and preserves navigation focus')
     for navigation,workspace,lead_id,lead_name in [('#nav-tasks','#tasks-workspace',lead_one,'Lead de Alice'),('#nav-calendar','#calendar-workspace',lead_two,'Lead de Bob'),('#nav-email','#email-workspace',lead_one,'Lead de Alice')]:
      page.locator(navigation).click();expect(page.locator(workspace)).to_be_visible();page.evaluate('(id)=>window.crmOpenLead(id)',lead_id);expect(page.locator(workspace)).not_to_be_visible();expect(page.locator('#conversation')).to_be_visible();expect(page.locator('#lead-name')).to_have_text(lead_name)
      related=page.locator('#lead-related')
      if related.count() and related.get_attribute('open') is None:
       related.locator('summary').first.press('Enter')
      expect(page.locator('#lead-operations-panel')).to_be_visible()
     check('Opening a linked lead exits tasks, calendar and email workspaces with the correct contact history')
     page.locator('#nav-company').click();expect(page.locator('#company-workspace')).to_be_visible();page.locator('#company-edit').click();page.locator('#company-name').fill('Bluevechub interface QA');
     page.locator('#company-tab-offer').click();expect(page.locator('#company-services')).to_be_editable();page.locator('#company-tab-business').click();expect(page.locator('#company-name')).to_have_value('Bluevechub interface QA')
     page.locator('#company-website').fill('url invalida')
     page.locator('#company-tab-offer').click();page.locator('#company-save').click()
     expect(page.locator('#company-website')).to_be_focused();expect(page.locator('#company-name')).to_have_value('Bluevechub interface QA')
     page.locator('#company-website').fill('https://empresa.example.test')
     check('Invalid company fields in a different section recover focus and preserve unsaved input')
     page.locator('#company-save').click();expect(page.locator('.ops-company-properties')).to_contain_text('Bluevechub interface QA');check('Company intelligence editor retains drafts between sections and persists changes')
     page.set_viewport_size({'width':390,'height':844})
     menu=page.locator('#nav-toggle')
     menu.click()
     expect(menu).to_have_attribute('aria-expanded','true')
     page.locator('#nav-tasks').click()
     expect(menu).to_have_attribute('aria-expanded','false')
     expect(page.locator('#tasks-workspace')).to_be_visible()
     check('Task workspace fits a 390px viewport',page.evaluate('document.documentElement.scrollWidth<=window.innerWidth'))
     if args.screenshots:page.screenshot(path=str(args.screenshots/'tasks-mobile.png'),full_page=True)
     check('Browser reported no unhandled JavaScript errors',not errors)
    browser.close()
   print(json.dumps({'passed':len(checks),'pageErrors':errors,'externalRequests':False}),flush=True)
  except Exception as error:
   print('FAILED: '+scrub(error),flush=True)
   raise
  finally:
   server.terminate()
   try:server.wait(timeout=5)
   except subprocess.TimeoutExpired:server.kill();server.wait()
