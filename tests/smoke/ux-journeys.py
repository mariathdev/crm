"""UX-19. Percursos de cinco perfis sintéticos no navegador, com transporte controlado."""
import argparse
import copy
import json
import re
import shutil
import subprocess
from time import perf_counter
from datetime import date, timedelta
from pathlib import Path
from urllib.parse import parse_qs, urlparse

from playwright.sync_api import expect, sync_playwright

ROOT = Path(__file__).resolve().parents[2]
DATA = json.loads((ROOT / 'tests/fixtures/screens-api.json').read_text(encoding='utf-8'))
BASE_PERMISSIONS = {'inbox.view','inbox.reply','leads.view','leads.edit','tasks.view','channels.view'}
MANAGEMENT_PERMISSIONS = {'campaigns.view','campaigns.manage','dashboard.view','dashboard.view_team','dashboard.export','tasks.view_team','tracking.view','team.view'}
# papel, empresa, largura, perfil de gestão
PERSONAS = [('Atendimento A','a',390,False), ('Atendimento B','b',1440,False),
            ('Gestão comercial A','a',1440,True), ('Gestão comercial B','b',390,True),
            ('Coordenação de carteira','b',1024,True)]


def exercise(browser, origin, index, persona):
    role, company, width, manage = persona
    data = copy.deepcopy(DATA)
    actor = f'pessoa-{index}'
    company_id = 'empresa-' + company
    user = data['/api/auth/me']['user']
    permissions = BASE_PERMISSIONS | (MANAGEMENT_PERMISSIONS if manage else set())
    user.update(id=actor,name=role,workspaceId=company_id,jobRole='gestor' if manage else 'atendente',
                workspaceRole='member',role='member',permissions=sorted(permissions))
    user['workspace'].update(id=company_id,name='Empresa sintética '+company.upper())
    lead = data['/api/leads/3']['lead']
    lead_name = 'Oficina · '+company.upper()
    lead.update(name=lead_name,assigned_user_id=actor,assigned_user_name=role)
    board_lead = next(item for item in data['/api/board']['leads'] if item['id']==3)
    board_lead.update(name=lead_name,assigned_user_id=actor,assigned_user_name=role)
    context_data = data['/api/workspace-context']
    next(item for item in context_data['leads'] if item['id']==3)['name'] = lead_name
    context_data.update(taskArchive=False,taskWrite=False)
    data['/api/tasks']['tasks'] = [{'id':'tarefa-1','title':'Confirmar proposta','leadId':3,'assigneeId':actor,
                                   'status':'open','priority':'high','dueAt':'2022-01-01T12:00:00Z'}]
    data.update({'/api/flows':[], '/api/leads/3/scheduled':[]})
    context = browser.new_context(viewport={'width':width,'height':844 if width==390 else 900},
                                  has_touch=width==390, service_workers='block')
    page = context.new_page()
    errors, writes, exports = [], [], []
    page.on('pageerror',lambda error:errors.append(str(error)))
    page.add_init_script("""window.uxInteractions = [];
      for (const event of ['click','change']) document.addEventListener(event, e => {
        const control=e.target.closest?.('button,input,select,summary');
        if(control) window.uxInteractions.push(control.id || control.getAttribute('aria-label') || control.textContent.trim().slice(0,60));
      }, true);""")
    report = {'perfil':role,'empresa':company,'largura':width,'tarefas':[]}
    started = perf_counter()
    def record(result):
        nonlocal started
        now = perf_counter()
        interactions = page.evaluate('window.uxInteractions.splice(0)')
        report['tarefas'].append({'resultado':result,'primeiro_controle':interactions[0] if interactions else None,
                                  'interacoes_registradas':len(interactions),'tempo_automacao_ms':round(1000*(now-started))})
        started = now

    def route_request(route):
        request, url = route.request, urlparse(route.request.url)
        path, query = url.path, parse_qs(url.query)
        if url.hostname != '127.0.0.1':
            errors.append('Rede externa')
            return route.abort()
        if path == '/api/events':
            return route.fulfill(content_type='text/event-stream',body=': ok\n\n')
        if not path.startswith('/api/'):
            return route.continue_()
        if path.startswith(('/api/dashboard','/api/campaigns')) and not manage:
            errors.append('Solicitação fora do perfil: '+path)
            return route.fulfill(status=403,json={'error':'Sem acesso'})
        if request.method != 'GET':
            body = request.post_data_json or {}
            writes.append((request.method,path,body,request.headers.get('idempotency-key')))
            if (request.headers.get('x-user-id'),request.headers.get('x-workspace-id')) != (actor,company_id):
                errors.append('Identidade ou empresa incorreta no comando')
            if path=='/api/leads/3' and request.method=='POST' and lead['channel']=='demo':
                return route.fulfill(json={'ok':True})
            if path=='/api/leads/3' and request.method=='PATCH' and body=={'stage':'qualificacao'}:
                board_lead['stage'] = lead['stage'] = 'qualificacao'
                return route.fulfill(json={'ok':True})
            errors.append('Escrita inesperada: '+path)
            return route.fulfill(status=400,json={'error':'Operação inesperada'})
        if path=='/api/dashboard/export':
            exports.append(query)
            return route.fulfill(content_type='text/csv;charset=utf-8',body='Leads recebidos;3\r\n')
        if path in data:
            return route.fulfill(json=data[path])
        errors.append('Leitura fora do cenário: '+path)
        return route.fulfill(status=404,json={'error':'Fora do cenário'})

    def navigate(selector):
        if page.locator('#nav-toggle').is_visible():
            page.locator('#nav-toggle').click()
        page.locator(selector).click()

    page.route('**/*',route_request)
    try:
        page.goto(origin)
        expect(page.locator('html')).to_have_attribute('data-access-ready','true')
        expect(page.locator('html')).to_have_attribute('data-workspace-id', company_id)
        page.locator('#channel-filter').select_option('demo')
        page.locator('#lead-search').fill(lead_name)
        row=page.locator('#chat-list [data-lead-id="3"]')
        row.press('Enter')
        expect(page.locator('#lead-name')).to_have_text(lead_name)
        expect(page.locator('#lead-channel')).to_have_text('CONVERSA SIMULADA')
        text='Proposta de demonstração para '+role
        page.locator('#reply').fill(text)
        page.locator('#send').press('Enter')
        expect(page.locator('#reply')).to_have_value('')
        assert len(writes)==1 and writes[0][0:2]==('POST','/api/leads/3') and writes[0][2]['body']==text and writes[0][3]
        page.locator('#close-chat').press('Enter')
        expect(row).to_be_focused()
        record('Resposta no canal de demonstração, um efeito e foco devolvido ao contato')

        navigate('#nav-board')
        page.locator('#board [data-lead-id="3"]').press('Enter')
        expect(page.locator('#lead-name')).to_have_text(lead_name)
        expect(page.locator('#lead-channel')).to_have_text('CONVERSA SIMULADA')
        page.locator('#lead-stage').select_option('qualificacao')
        expect(page.locator('#lead-stage')).to_be_enabled()
        expect(page.locator('#lead-stage')).to_have_value('qualificacao')
        assert board_lead['stage']=='qualificacao' and len(writes)==2
        record('Etapa alterada pelo seletor da conversa, sem arraste')

        navigate('#nav-tasks')
        overdue=page.locator('.ops-task-row[data-overdue=true]').filter(has_text='Confirmar proposta')
        overdue.get_by_role('button',name=lead_name,exact=True).click()
        expect(page.locator('#lead-name')).to_have_text(lead_name)
        expect(page.locator('#conversation')).to_be_visible()
        record('Tarefa atrasada localizada e conversa vinculada reaberta')

        if manage:
            navigate('#nav-dashboard')
            with page.expect_response(lambda response:'/api/dashboard?' in response.url):
                page.locator('[data-period="7"]').press('Enter')
            expect(page.locator('.dash-kpi').first.locator('strong')).to_have_text('3')
            page.locator('#dash-export summary').press('Enter')
            with page.expect_download() as download:
                page.get_by_role('button',name='Exportar CSV',exact=True).press('Enter')
            assert download.value.suggested_filename.endswith('.csv') and len(exports)==1
            selected=exports[0]
            assert selected.get('pipelineId')==['default']
            assert date.fromisoformat(selected['to'][0])-date.fromisoformat(selected['from'][0])==timedelta(days=6)
            record('Três leads identificados e CSV exportado para o funil aplicado de sete dias')
            navigate('#open-campaigns')
            page.locator('#campaign-name').fill('Rascunho da coordenação')
            recipients=page.locator('#campaign-contacts input')
            recipients.nth(0).check();recipients.nth(1).check()
            page.locator('#campaign-next').click()
            page.locator('#campaign-text').fill('Conteúdo de demonstração')
            page.locator('#campaign-next').click()
            expect(page.locator('#campaign-review')).to_contain_text('Destinatários (2)')
            expect(page.locator('#campaign-consent')).not_to_be_checked()
            expect(page.locator('#campaign-risk')).not_to_be_checked()
            page.locator('#campaign-submit').click()
            expect(page.locator('#campaign-consent')).to_be_focused()
            assert len(writes)==2
            record('Dois destinatários revisados, consentimento exigido e nenhum disparo')
        else:
            expect(page.locator('#open-campaigns')).to_have_class(re.compile('crm-permission-denied'))
        assert not errors, errors
        print(json.dumps(report,ensure_ascii=False),flush=True)
        return len(report['tarefas'])
    finally:
        context.close()


if __name__=='__main__':
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--chromium',default=shutil.which('chromium'))
    args=parser.parse_args()
    server=subprocess.Popen(['node','tests/smoke/screens-web.mjs'],cwd=ROOT,stdout=subprocess.PIPE,text=True)
    try:
        origin=f"http://127.0.0.1:{int(server.stdout.readline().removeprefix('PORT='))}"
        with sync_playwright() as playwright:
            browser=playwright.chromium.launch(executable_path=args.chromium)
            total=sum(exercise(browser,origin,i,persona) for i,persona in enumerate(PERSONAS))
            browser.close()
        print(f'UX-19 · {total} percursos aprovados em {len(PERSONAS)} perfis simulados.')
    finally:
        server.terminate();server.wait(timeout=10)
