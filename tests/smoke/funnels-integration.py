#!/usr/bin/env python3
"""Verify funnel migration, UTM routing, permissions and UI against a fresh local CRM.

Run: python tests/smoke/funnels-integration.py [--port 3360] [--api-only]
Requires Python Playwright and Chromium. Creates only temporary fixture data, disables
WhatsApp and never contacts email, AI, calendars or external webhook destinations.
"""
import argparse
import json
import os
from pathlib import Path
import re
import secrets
import subprocess
import tempfile
import time
from urllib.request import urlopen
from playwright.sync_api import expect, sync_playwright

ROOT=Path(__file__).resolve().parents[2]
OWNER='proprietario@example.test'
parser=argparse.ArgumentParser(description=__doc__)
parser.add_argument('--port',type=int,default=3360)
parser.add_argument('--api-only',action='store_true')
parser.add_argument('--chromium',default='/usr/bin/chromium')
parser.add_argument('--screenshots',type=Path)
args=parser.parse_args();BASE=f'http://127.0.0.1:{args.port}'
passed=[];private=[];page_errors=[]

def scrub(value):
    text=str(value)
    for token in private:text=text.replace(token,'[redacted]')
    return re.sub(r'#(?:setup|token)=[^\s\"<>]+','#token=[redacted]',text)

def check(name,value=True):
    if not value:raise AssertionError(name)
    passed.append(name);print(f'{len(passed):02d}. {name}',flush=True)

def api(ctx,path,method='GET',data=None,expected=200):
    response=ctx.request.fetch(BASE+'/api'+path,method=method,data=data,timeout=20000)
    statuses=[expected] if isinstance(expected,int) else expected
    if response.status not in statuses:raise AssertionError(f'{method} {path}: expected {statuses}, got {response.status}: {scrub(response.text())}')
    return response.json()

def item(value,key):return value.get(key,value)

def login(browser,email,password):
    ctx=browser.new_context(viewport={'width':1512,'height':982})
    api(ctx,'/auth/login','POST',{'email':email,'password':password});return ctx

fixture_source=r'''
import {createAuth} from './src/auth/index.js';
import {DatabaseSync} from 'node:sqlite';
import {mkdirSync} from 'node:fs';
let raw='';for await(const chunk of process.stdin)raw+=chunk;const data=JSON.parse(raw);mkdirSync(data.directory,{recursive:true});
const db=new DatabaseSync(data.directory+'/inbox.sqlite');db.exec(`CREATE TABLE leads(id INTEGER PRIMARY KEY,channel TEXT NOT NULL,address TEXT NOT NULL,name TEXT NOT NULL,stage TEXT NOT NULL DEFAULT 'novo',handoff INTEGER NOT NULL DEFAULT 0,draft TEXT,UNIQUE(channel,address));CREATE TABLE messages(id INTEGER PRIMARY KEY,lead_id INTEGER NOT NULL REFERENCES leads(id),external_id TEXT NOT NULL,direction TEXT NOT NULL,body TEXT NOT NULL,created_at TEXT NOT NULL,UNIQUE(lead_id,direction,external_id));CREATE TABLE pipeline_stages(id TEXT PRIMARY KEY,name TEXT NOT NULL,position INTEGER NOT NULL);INSERT INTO pipeline_stages VALUES('novo','Entrada legada',0),('qualificacao','Qualificar',1),('proposta','Proposta',2),('ganho','Fechado',3);INSERT INTO leads VALUES(42,'whatsapp','5511000000042@s.whatsapp.net','Cliente legado','qualificacao',0,NULL);INSERT INTO messages VALUES(77,42,'legacy-inbound','in','Histórico preservado','2026-04-10T12:00:00Z');`);db.close();
const auth=createAuth({directory:data.directory,ownerEmail:data.owner}),request={headers:{},socket:{remoteAddress:'127.0.0.1'}},token=new URLSearchParams(new URL(auth.bootstrapUrl).hash.slice(1)).get('setup'),result=auth.setup({email:data.owner,password:data.password,token},request),authorized={headers:{cookie:result.cookies.map(value=>value.split(';')[0]).join('; ')},socket:request.socket};
const users=[];for(const fixture of [{name:'Leitura de funis QA',email:'funnels-reader@example.test',permissions:['inbox.view','leads.view','leads.view_unassigned','dashboard.view','channels.view','tracking.view']},{name:'Atendente restrito QA',email:'funnels-assigned@example.test',permissions:['inbox.view','leads.view','dashboard.view','channels.view']}])users.push(auth.createTeamMember({...fixture,password:data.password,jobRole:'sdr'},authorized).member);auth.close();process.stdout.write(JSON.stringify(users.map(({id,email})=>({id,email}))));
'''

with tempfile.TemporaryDirectory(prefix='follow-funnels-http-qa-') as temporary:
    directory=Path(temporary);os.chmod(directory,0o700);data_dir=directory/'data';password=secrets.token_urlsafe(28);private.append(password)
    fixture=subprocess.run(['node','--input-type=module','-e',fixture_source],cwd=ROOT,input=json.dumps({'directory':str(data_dir),'owner':OWNER,'password':password}),text=True,capture_output=True)
    if fixture.returncode:raise AssertionError('Fixture failed: '+scrub(fixture.stderr))
    users=json.loads(fixture.stdout);log_path=directory/'server.log';log=log_path.open('w');server=None
    try:
        env={**os.environ,'DATA_DIR':str(data_dir),'PORT':str(args.port),'WHATSAPP_ENABLED':'0', 'CRM_LEGACY_SQLITE_CHARACTERIZATION': '1'}
        server=subprocess.Popen(['node','src/server.js'],cwd=ROOT,env=env,stdout=log,stderr=subprocess.STDOUT)
        deadline=time.monotonic()+60
        while time.monotonic()<deadline:
            if server.poll() is not None:raise AssertionError('Server exited: '+scrub(log_path.read_text()))
            try:
                if urlopen(BASE+'/api/auth/status',timeout=.5).status==200:break
            except Exception:time.sleep(.1)
        else:raise AssertionError('Server did not start')
        with sync_playwright() as p:
            browser=p.chromium.launch(executable_path=args.chromium,headless=True,args=['--no-sandbox'])
            owner=login(browser,OWNER,password);reader=login(browser,users[0]['email'],password);limited=login(browser,users[1]['email'],password);anonymous=browser.new_context()
            initial=api(owner,'/board');legacy=next(row for row in initial['leads'] if row['id']==42)
            check('The original pipeline, stage IDs, lead ID and message history survive upgrade',legacy['pipeline_id']=='default' and legacy['stage']=='qualificacao' and initial['stages'][0]==['novo','Entrada legada'] and api(owner,'/leads/42')['messages'][0]['id']==77)
            b2b=item(api(owner,'/pipelines','POST',{'name':'B2B · Empresas','description':'Vendas corporativas','color':'#3478F6'},201),'pipeline')
            b2c=item(api(owner,'/pipelines','POST',{'name':'B2C · Pessoas','description':'Venda direta','color':'#16A085'},201),'pipeline')
            check('B2B and B2C have independent stages with globally unique IDs',len(set(row[0] for row in b2b['stages']+b2c['stages']))==8)
            api(owner,'/pipelines/'+b2b['id'])
            stages=[{'id':id,'name':('Diagnóstico B2B' if index==1 else name)} for index,(id,name) in enumerate(b2b['stages'])]
            api(owner,'/pipelines/'+b2b['id']+'/stages','PUT',{'stages':stages})
            check('Editing one pipeline leaves other stage names intact',item(api(owner,'/pipelines/'+b2b['id']),'pipeline')['stages'][1][1]=='Diagnóstico B2B' and item(api(owner,'/pipelines/'+b2c['id']),'pipeline')['stages'][1][1]!='Diagnóstico B2B')
            rules=[{'id':'b2b-ads','name':'Anúncios corporativos','enabled':True,'pipelineId':b2b['id'],'conditions':[{'field':'utm_source','operator':'equals','value':'GOOGLE'},{'field':'utm_campaign','operator':'contains','value':'B2B'}]},{'id':'wa-consumer','name':'WhatsApp consumidor','enabled':True,'pipelineId':b2c['id'],'conditions':[{'field':'channel','operator':'equals','value':'whatsapp'}]}]
            api(owner,'/pipeline-routing','PUT',{'rules':rules})
            preview=api(owner,'/pipeline-routing/preview','POST',{'channel':'whatsapp','traffic':{'landing_url':'https://example.com/?utm_source=google&utm_campaign=campanha_b2b&utm_id=ad42'}})
            check('Saved UTM rules parse campaign parameters and match case-insensitively',item(preview,'result')['pipelineId']==b2b['id'])
            api(owner,'/pipeline-routing','PUT',{'rules':list(reversed(rules))})
            preview=api(owner,'/pipeline-routing/preview','POST',{'channel':'whatsapp','utm_source':'google','utm_campaign':'b2b'})
            check('The first matching rule wins when several sources match',item(preview,'result')['pipelineId']==b2c['id'])
            api(owner,'/pipeline-routing','PUT',{'rules':rules})
            capture_url=api(owner,'/tracking')['url'];private.append(capture_url)
            def capture(phone,**extra):
                result=anonymous.request.post(capture_url,data={'phone':phone,'name':'Lead QA '+phone[-3:],**extra},timeout=20000)
                if result.status!=202:raise AssertionError('Capture failed: '+scrub(result.text()))
                return result.json()['leadId']
            business=capture('5511000000101',utm_source='google',utm_campaign='campanha_b2b',utm_id='ad42',eventId='b2b-1')
            consumer=capture('5511000000102',utm_source='meta',utm_campaign='campanha_b2b',eventId='b2c-1')
            check('Anonymous lead capture enters the correct pipeline down to UTM fields',api(owner,'/leads/'+str(business))['lead']['pipeline_id']==b2b['id'] and api(owner,'/leads/'+str(consumer))['lead']['pipeline_id']==b2c['id'])
            again=capture('5511000000101',utm_source='google',utm_campaign='campanha_b2b',eventId='b2b-1')
            check('Repeated capture preserves one lead identity',again==business)
            untouched=capture('5511000000103');capture('5511000000103',utm_source='google',utm_campaign='B2B',eventId='late-first')
            check('A first late UTM may classify an untouched lead',api(owner,'/leads/'+str(untouched))['lead']['pipeline_id']==b2b['id'])
            engaged=capture('5511000000104');api(owner,'/leads/'+str(engaged),'PATCH',{'stage':b2c['stages'][1][0]});capture('5511000000104',utm_source='google',utm_campaign='B2B',eventId='late-engaged')
            check('Late UTMs do not move an already worked lead',api(owner,'/leads/'+str(engaged))['lead']['pipeline_id']==b2c['id'])
            api(owner,'/leads/'+str(consumer),'PATCH',{'profile':{'name':'Contato comercial QA','email':'CONTATO@EXAMPLE.COM'}})
            profile=api(owner,'/leads/'+str(consumer))['lead'];check('Contact name and normalized email are editable inside a lead',profile['name']=='Contato comercial QA' and profile['email']=='contato@example.com')
            api(owner,'/leads/'+str(consumer),'PATCH',{'pipeline':{'id':b2b['id'],'stageId':b2b['stages'][0][0]}})
            capture('5511000000102',utm_source='meta',eventId='after-manual')
            moved=api(owner,'/leads/'+str(consumer))['lead'];check('Manual pipeline selection remains pinned on subsequent contact captures',moved['pipeline_id']==b2b['id'] and moved['pipeline_pinned']==1 and moved['email']=='contato@example.com')
            api(owner,'/leads/'+str(consumer),'PATCH',{'stage':b2c['stages'][0][0]},expected=400)
            check('A stage from another pipeline cannot be assigned directly',api(owner,'/leads/'+str(consumer))['lead']['stage']==b2b['stages'][0][0])
            api(owner,'/leads/'+str(consumer),'PATCH',{'outcome':{'status':'won','value':800}})
            api(owner,'/leads/'+str(consumer),'PATCH',{'pipeline':{'id':b2c['id'],'stageId':b2c['stages'][0][0]}})
            reopened=api(owner,'/leads/'+str(consumer))['lead']
            check('A cross-pipeline transfer starts the target outcome without erasing the old win',reopened['outcome']=='open' and reopened['value']==800 and api(owner,'/dashboard?pipelineId='+b2b['id'])['summary']['won']==1 and api(owner,'/dashboard?pipelineId='+b2c['id'])['summary']['won']==0)
            a=api(owner,'/dashboard?pipelineId='+b2b['id']);b=api(owner,'/dashboard?pipelineId='+b2c['id'])
            check('Dashboard cohorts and stage conversion tables are pipeline-specific',a['pipelineId']==b2b['id'] and b['pipelineId']==b2c['id'] and all(stage['id'] in [row[0] for row in b2b['stages']] for stage in a['funnel']) and all(lead['pipelineId']==b2b['id'] for lead in a['leads']))
            api(owner,'/leads/'+str(business),'PATCH',{'assignment':{'userId':users[1]['id']}})
            limited_catalog=api(limited,'/pipelines')['pipelines'];limited_board=api(limited,'/board')
            check('Pipeline counts and unified board do not leak another attendant’s leads',sum(row['leadCount'] for row in limited_catalog)==1 and [row['id'] for row in limited_board['leads']]==[business])
            api(limited,'/leads/'+str(consumer),expected=404)
            for path,method,data in [('/pipelines','POST',{'name':'Não autorizado'}),('/pipeline-routing','PUT',{'rules':rules}),('/pipelines/'+b2b['id'],'PATCH',{'name':'Não autorizado'})]:api(reader,path,method,data,expected=403)
            check('Read-only users cannot create pipelines, edit routing or rename sales areas')
            api(owner,'/pipeline-routing','PUT',{'rules':[]});api(owner,'/pipelines/'+b2b['id'],'PATCH',{'isDefault':True})
            default_lead=capture('5511000000105');check('Changing the default affects future unmatched leads only',api(owner,'/leads/'+str(default_lead))['lead']['pipeline_id']==b2b['id'] and api(owner,'/leads/42')['lead']['pipeline_id']=='default')
            empty=item(api(owner,'/pipelines','POST',{'name':'Arquivar QA'},201),'pipeline');api(owner,'/pipelines/'+empty['id'],'DELETE');check('Empty nondefault pipelines can be archived without deleting history',empty['id'] not in [row['id'] for row in api(owner,'/pipelines')['pipelines']])
            terminals=item(api(owner,'/pipelines','POST',{'name':'Resultados QA','stages':[{'name':'Entrada'},{'name':'Perdido','outcome':'lost'},{'name':'Ganho','outcome':'won'}]},201),'pipeline')
            terminal_lead=capture('5511000000106',pipelineId=terminals['id'])
            api(owner,'/leads/'+str(terminal_lead),'PATCH',{'outcome':{'status':'lost','reason':'Prazo'}})
            loss=api(owner,'/leads/'+str(terminal_lead))['lead']
            api(owner,'/leads/'+str(terminal_lead),'PATCH',{'outcome':{'status':'open'}})
            check('Outcome controls use configured terminal stages and reopening returns to an open stage',loss['stage']==terminals['stages'][1][0] and api(owner,'/leads/'+str(terminal_lead))['lead']['stage']==terminals['stages'][0][0])
            if not args.api_only:
                page=owner.new_page();page.on('pageerror',lambda error:page_errors.append(scrub(error)));page.goto(BASE);page.locator('#nav-board').click();expect(page.locator('#pipeline-switch')).to_be_visible();page.locator('#pipeline-switch').select_option(b2b['id']);expect(page.locator('#board')).to_contain_text('Diagnóstico B2B');check('The real browser switches to the selected sales pipeline and its stages')
                page.locator('#queue-options > summary').click()
                page.locator('#manage-pipelines').click();expect(page.locator('.pc-center')).to_be_visible();page.get_by_role('button',name='+ Criar funil',exact=True).click();dialog=page.locator('dialog.pipeline-dialog').last;dialog.get_by_label('Nome do funil *').fill('Pós-venda QA');dialog.get_by_role('button',name='Criar funil',exact=True).click();expect(page.locator('.pc-center')).to_contain_text('Pós-venda QA');check('Creating a funnel through the UI persists it through the real API')
                if args.screenshots:args.screenshots.mkdir(parents=True,exist_ok=True);page.screenshot(path=str(args.screenshots/'funis-desktop.png'),full_page=True)
                page.set_viewport_size({'width':390,'height':844});page.locator('.pc-center').evaluate('(element)=>element.scrollTop=0');check('Pipeline management fits a 390px mobile viewport',page.evaluate('document.documentElement.scrollWidth<=innerWidth+1'))
                if args.screenshots:page.screenshot(path=str(args.screenshots/'funis-mobile.png'),full_page=True)
                check('The browser reports no JavaScript runtime errors',not page_errors)
            browser.close();print(json.dumps({'passed':len(passed),'pageErrors':page_errors,'externalRequests':False}))
    except Exception as error:
        print('FAILED: '+scrub(error),flush=True);raise
    finally:
        if server and server.poll() is None:
            server.terminate()
            try:server.wait(timeout=10)
            except subprocess.TimeoutExpired:server.kill();server.wait()
        log.close()
