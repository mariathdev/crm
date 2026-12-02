#!/usr/bin/env python3
"""Browser and real-backend smoke checks for the CRM upgrade.

Run against a NEW, isolated DATA_DIR with WhatsApp disabled:
  CRM_OWNER_EMAIL=proprietario@example.test WHATSAPP_ENABLED=0 CRM_LEGACY_SQLITE_CHARACTERIZATION=1 DATA_DIR=/tmp/follow-crm-smoke PORT=3100 node src/server.js
  python tests/smoke/upgrade.py --setup-file /tmp/follow-crm-setup-url

The setup file contains only the first-access URL printed by that test server.
Alternatively pass --setup-url, or set CRM_SMOKE_SETUP_URL. The script generates
an ephemeral test password on first setup. --password-file preserves it in a
private local file for repeatable QA (never included in the product ZIP). To
run against an already
initialized TEST installation, provide CRM_SMOKE_PASSWORD in the environment.
Never point this script at a production installation or real customer data.

Actual backend checks use demo conversations and disabled AI agents. Provider
credential checks are explicitly mocked in the browser; no provider API is
called. The script refuses a server whose WhatsApp channel is not disabled.
No password, setup token, session cookie, or incoming webhook token is printed.
Optional --screenshots saves UI review images. --api-only omits new studio UI.
"""

import argparse
import base64
import json
import os
from pathlib import Path
import re
import secrets
import sys
import time
from urllib.parse import parse_qs, urlparse

from playwright.sync_api import expect, sync_playwright


parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument('--url', default='http://127.0.0.1:3100')
parser.add_argument('--setup-url', default=os.environ.get('CRM_SMOKE_SETUP_URL', ''))
parser.add_argument('--setup-file', type=Path)
parser.add_argument('--password-file', type=Path)
parser.add_argument('--owner-email', default='proprietario@example.test')
parser.add_argument('--chromium', default='/usr/bin/chromium')
parser.add_argument('--screenshots', type=Path)
parser.add_argument('--api-only', action='store_true')
args = parser.parse_args()
base = args.url.rstrip('/')
base_parts = urlparse(base)
if base_parts.scheme != 'http' or base_parts.hostname not in ('127.0.0.1', 'localhost'):
    parser.error('Use apenas uma instalação local de teste.')
setup_url = args.setup_file.read_text().strip() if args.setup_file else args.setup_url
if setup_url:
    setup_parts = urlparse(setup_url)
    if (setup_parts.scheme, setup_parts.netloc) != (base_parts.scheme, base_parts.netloc):
        parser.error('O link de primeiro acesso deve pertencer ao mesmo servidor local.')
    if setup_parts.path != '/login' or not parse_qs(setup_parts.fragment).get('setup'):
        parser.error('O link de primeiro acesso deve conter o fragmento de configuração.')

existing_password = os.environ.get('CRM_SMOKE_PASSWORD')
if not existing_password and args.password_file and args.password_file.is_file():
    existing_password = args.password_file.read_text().strip()
password = existing_password or secrets.token_urlsafe(24)
if args.password_file and not args.password_file.exists():
    descriptor = os.open(args.password_file, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
    with os.fdopen(descriptor, 'w') as target:
        target.write(password)

test_prefix = 'QA-' + secrets.token_hex(4)
owner_email = args.owner_email.strip().lower()
passed = []
secret_values = [password]
if setup_url:
    secret_values += [setup_url, parse_qs(urlparse(setup_url).fragment)['setup'][0]]


def scrub(message):
    value = str(message)
    for secret in secret_values:
        if secret:
            value = value.replace(secret, '[redacted]')
    return re.sub(r'/webhooks/[^/\s]+/[^/\s]+', '/webhooks/[redacted]', value)


def check(name, condition=True):
    if not condition:
        raise AssertionError(name)
    passed.append(name)
    print(f'{len(passed):02d}. {name}', flush=True)


def api(context, path, method='GET', data=None, expected=200):
    options = {'method': method, 'timeout': 15000, 'max_redirects': 0}
    if data is not None:
        options.update(data=json.dumps(data), headers={'Content-Type': 'application/json'})
    response = context.request.fetch(base + path, **options)
    acceptable = (expected,) if isinstance(expected, int) else expected
    if response.status not in acceptable:
        safe_path = '/webhooks/[redacted]' if path.startswith('/webhooks/') else path
        raise AssertionError(f'Unexpected HTTP {response.status} for {method} {safe_path}; expected {acceptable}')
    if response.status in (204, 302):
        return response
    return response.json()


def poll(callback, predicate, timeout=9):
    deadline = time.monotonic() + timeout
    last = None
    while time.monotonic() < deadline:
        last = callback()
        if predicate(last):
            return last
        time.sleep(.15)
    raise AssertionError('Timed out waiting for a persisted backend effect')


def node(node_id, node_type, **values):
    return {'id': node_id, 'type': node_type, 'title': node_id, 'x': 200, 'y': 80, **values}


def screenshot(page, filename):
    if args.screenshots:
        args.screenshots.mkdir(parents=True, exist_ok=True)
        page.screenshot(path=str(args.screenshots / filename), full_page=True)


def run():
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(executable_path=args.chromium, headless=True, args=['--no-sandbox'])
        context = browser.new_context(viewport={'width': 1440, 'height': 1000})
        anonymous = browser.new_context()
        page = context.new_page()
        page_errors = []
        page.on('pageerror', lambda error: page_errors.append(scrub(error)))
        page.on('dialog', lambda dialog: dialog.accept())

        # Authentication and transport protections use the real local backend.
        for path in ['/api/board', '/api/workflows', '/api/ai/providers', '/app.js']:
            api(anonymous, path, expected=401)
        redirect = api(anonymous, '/', expected=302)
        check('Unauthenticated CRM routes and scripts are protected', redirect.headers.get('location') == '/login')
        response = anonymous.request.get(base + '/brand/crm-mark.svg')
        check('Login branding is publicly available', response.status == 200)
        status = api(anonymous, '/api/auth/status')
        check('Anonymous login status contains only initialization flags', set(status) == {'initialized', 'setupRequired'})
        if not status.get('initialized'):
            if not setup_url:
                raise AssertionError('A first-access URL is required for this new test installation')
            api(anonymous, '/api/auth/setup', 'POST', {'email': owner_email, 'token': 'invalid-test-token', 'password': password}, expected=403)
            page.goto(setup_url, wait_until='domcontentloaded')
            expect(page.locator('#access-form')).to_be_visible()
            expect(page.locator('#access-email')).to_have_value('')
            expect(page.locator('#access-email')).to_be_editable()
            page.locator('#access-email').fill(owner_email)
            check('First access lets the owner enter their email')
            page.locator('#access-password').fill(password)
            page.locator('#confirm-password').fill(password + '-mismatch')
            page.locator('#access-submit').click()
            expect(page.locator('#access-message')).to_contain_text('coincidem')
            check('First access rejects mismatched passwords')
            page.locator('#confirm-password').fill(password)
            page.locator('#access-submit').click()
            page.wait_for_url(base + '/', timeout=15000)
            check('Owner setup creates a session and opens the CRM')
        else:
            if not existing_password:
                raise AssertionError('Provide --password-file or CRM_SMOKE_PASSWORD for this already initialized test installation')
            page.goto(base + '/login', wait_until='domcontentloaded')
            page.locator('#access-email').fill(owner_email)
            page.locator('#access-password').fill(password)
            page.locator('#access-submit').click()
            page.wait_for_url(base + '/', timeout=15000)
            check('Existing owner can log in')

        expect(page.locator('#nav-inbox')).to_be_visible()
        check('Authenticated session identifies the owner', api(context, '/api/auth/me')['user']['email'] == owner_email)
        session_cookies = context.cookies()
        session = next(cookie for cookie in session_cookies if cookie['name'] == 'follow_leadz_session')
        secret_values.append(session['value'])
        check('Session cookie is HttpOnly and SameSite Strict', session['httpOnly'] and session['sameSite'] == 'Strict')
        channel = api(context, '/api/channel')
        if channel.get('state') != 'demo':
            raise AssertionError('Refusing writes: start this isolated test server with WHATSAPP_ENABLED=0')
        check('Test installation has WhatsApp disabled')
        forbidden = context.request.post(base + '/api/auth/logout', headers={'Origin': 'https://untrusted.example'}, data='{}')
        check('Cross-origin mutation is rejected', forbidden.status == 403)
        screenshot(page, '01-crm.png')

        # Real multiple-agent persistence and knowledge ingestion, without keys.
        agent = api(context, '/api/ai/agents', 'POST', {
            'name': test_prefix + ' Vendas', 'provider': 'openai', 'model': '', 'enabled': False,
            'training': {'identity': 'Assistente comercial de teste.', 'knowledge': '', 'rules': 'Não invente preços.', 'transfer': 'Encaminhe quando necessário.'},
            'instructions': 'Consulte as fontes fornecidas.', 'attachmentIds': []
        }, expected=201)
        agent_id = agent['id']
        second = api(context, '/api/ai/agents', 'POST', {'name': test_prefix + ' Suporte', 'provider': 'gemini', 'enabled': False}, expected=201)
        check('Multiple independent agents are persisted', {agent_id, second['id']}.issubset({item['id'] for item in api(context, '/api/ai/agents')}))
        agent = api(context, f'/api/ai/agents/{agent_id}', 'PATCH', {'description': 'Vendas consultivas', 'training': {'knowledge': 'Planos e políticas comerciais de teste.'}})
        check('Agent partial updates preserve existing training', agent['training']['identity'] == 'Assistente comercial de teste.' and 'políticas' in agent['training']['knowledge'])
        content = 'Política comercial de teste: atendimento de segunda a sexta.\nO plano QA inclui suporte por mensagens.'
        knowledge = api(context, f'/api/ai/agents/{agent_id}/knowledge', 'POST', {
            'name': test_prefix + '-politica.txt', 'mime': 'text/plain', 'data': base64.b64encode(content.encode()).decode()
        }, expected=201)
        check('Uploaded text becomes indexed agent knowledge', knowledge['status'] == 'ready' and knowledge['characters'] >= 80 and knowledge['chunks'] >= 1)
        files = api(context, f'/api/ai/agents/{agent_id}/knowledge')
        check('Knowledge metadata is listed without raw bytes', any(item['id'] == knowledge['id'] for item in files) and not any('data' in item or 'bytes' in item for item in files))
        copy = api(context, f'/api/ai/agents/{agent_id}/duplicate', 'POST', {}, expected=201)
        check('Duplicated agents preserve knowledge and stay paused', not copy['enabled'] and copy['knowledgeCount'] == 1)
        api(context, f"/api/ai/agents/{copy['id']}", 'DELETE')
        api(context, f'/api/ai/agents/{agent_id}/knowledge/{knowledge["id"]}', 'DELETE')
        check('Knowledge sources can be removed', not api(context, f'/api/ai/agents/{agent_id}/knowledge'))

        # Durable workflow actions execute only on a simulated conversation.
        lead = api(context, '/api/demo/inbound', 'POST', {'name': test_prefix + ' Contato', 'address': test_prefix.lower(), 'body': 'Mensagem para validar o CRM.'}, expected=201)
        lead_id = lead['id']
        tag = test_prefix + '-qualificado'
        success_text = test_prefix + ' mensagem do fluxo'
        graph = {'start': 'tag', 'nodes': [
            node('tag', 'tag', action='add', label=tag, next='delay'),
            node('delay', 'delay', seconds=1, next='condition'),
            node('condition', 'condition', field='tag', operator='equals', value=tag, yes='stage', no='fallback'),
            node('stage', 'stage', stageId='qualificacao', next='message'),
            node('message', 'message', body=success_text, next='stop'),
            node('fallback', 'message', body=test_prefix + ' fallback', next='stop'),
            node('stop', 'stop')
        ]}
        flow = api(context, '/api/workflows', 'POST', {'name': test_prefix + ' Jornada', 'enabled': True, 'trigger': {'type': 'manual'}, 'graph': graph}, expected=201)
        flow_id = flow['id']
        check('Workflow CRUD persists typed node graphs', len(api(context, f'/api/workflows/{flow_id}')['graph']['nodes']) == 7)
        simulation = api(context, f'/api/workflows/{flow_id}/test', 'POST', {'message': 'Simular'})
        check('Local simulation includes delay, tag, condition and stage', simulation['finished'] and simulation['lead']['stage'] == 'qualificacao' and any(step['type'] == 'delay' for step in simulation['steps']) and any(step.get('result') is True for step in simulation['steps']))
        execution = api(context, f'/api/workflows/{flow_id}/run', 'POST', {'leadId': lead_id}, expected=201)
        check('Runtime timer persists a waiting execution', execution['status'] == 'waiting_delay')
        detail = poll(lambda: api(context, f'/api/leads/{lead_id}'), lambda value: any(msg['direction'] == 'out' and msg['body'] == success_text for msg in value['messages']))
        check('Runtime resumes timer and applies tag, condition and stage', tag in detail['lead']['labels'] and detail['lead']['stage'] == 'qualificacao')
        time.sleep(1.2)
        detail = api(context, f'/api/leads/{lead_id}')
        check('Completed runtime message is not sent twice', sum(msg['direction'] == 'out' and msg['body'] == success_text for msg in detail['messages']) == 1)
        logs = api(context, f'/api/workflows/{flow_id}/logs')
        check('Workflow execution log records real effects', any(item['status'] == 'sent' for item in logs) and any(item['status'] == 'waiting' for item in logs))
        flow = api(context, f'/api/workflows/{flow_id}', 'PUT', {'name': test_prefix + ' Jornada revisada', 'enabled': False})
        check('Workflow can be renamed and paused', flow['name'].endswith('revisada') and not flow['enabled'])

        # Branches are independently checked, including the negative path.
        branch = api(context, '/api/workflows', 'POST', {'name': test_prefix + ' Condição', 'enabled': False, 'trigger': {'type': 'manual'}, 'graph': {'start': 'check', 'nodes': [
            node('check', 'condition', field='message', operator='contains', value='interesse', yes='yes', no='no'),
            node('yes', 'message', body='Caminho positivo'), node('no', 'message', body='Caminho negativo')
        ]}}, expected=201)
        yes = api(context, f'/api/workflows/{branch["id"]}/test', 'POST', {'message': 'Tenho interesse'})
        no = api(context, f'/api/workflows/{branch["id"]}/test', 'POST', {'message': 'Outra pergunta'})
        check('Conditional simulator follows both positive and negative branches', yes['steps'][1]['nodeId'] == 'yes' and no['steps'][1]['nodeId'] == 'no')

        # Incoming webhook auth is independent from a CRM login session.
        inbound = api(context, '/api/workflows', 'POST', {'name': test_prefix + ' Entrada webhook', 'enabled': True, 'trigger': {'type': 'webhook'}, 'graph': {'start': 'mark', 'nodes': [node('mark', 'tag', label=test_prefix + '-webhook', next='end'), node('end', 'stop')]}}, expected=201)
        info = api(context, f'/api/workflows/{inbound["id"]}/webhook')
        hook_path = urlparse(info['url']).path
        secret_values.extend([info.get('token', ''), hook_path])
        bad_hook = hook_path.rsplit('/', 1)[0] + '/invalid'
        api(anonymous, bad_hook, 'POST', {'channel': 'demo', 'address': 'invalid'}, expected=(403, 404))
        payload = {'channel': 'demo', 'address': test_prefix.lower() + '-hook', 'name': test_prefix + ' Webhook', 'body': 'Contato de teste por webhook', 'eventId': test_prefix + '-event', 'fields': {'origem': 'smoke'}}
        accepted = api(anonymous, hook_path, 'POST', payload, expected=202)
        check('Token-protected incoming webhook accepts an anonymous integration', accepted.get('accepted') is True)
        duplicate = api(anonymous, hook_path, 'POST', payload, expected=202)
        check('Incoming webhook deduplicates a repeated event', duplicate.get('duplicate') is True)
        rotated = api(context, f'/api/workflows/{inbound["id"]}/webhook/rotate', 'POST', {})
        secret_values.append(rotated.get('token', ''))
        api(anonymous, hook_path, 'POST', {**payload, 'eventId': test_prefix + '-new'}, expected=(403, 404))
        check('Rotating incoming webhook token invalidates the previous URL', rotated['url'] != info['url'])

        # Private HTTP targets are rejected before any external request can run.
        api(context, '/api/workflows', 'POST', {'name': test_prefix + ' blocked target', 'enabled': True, 'trigger': {'type': 'manual'}, 'graph': {'start': 'http', 'nodes': [node('http', 'http', url='https://127.0.0.1', method='POST', body='{}')]}}, expected=400)
        check('Outbound webhook validation rejects loopback destinations')

        ui_flow = None
        if not args.api_only:
            check_new_studios(page, context, agent_id, test_prefix)
            screenshot(page, '02-agent-studio.png')
            page.locator('#open-automation').click()
            expect(page.locator('#workflows-workspace')).to_be_visible()
            check('Automation navigation opens the new multi-workflow studio')
            ui_flow = check_workflow_editor(page, context, agent_id, test_prefix)
            screenshot(page, '03-workflow-studio.png')
            page.set_viewport_size({'width': 390, 'height': 844})
            page.wait_for_timeout(100)
            check('New studio layout avoids horizontal mobile overflow', page.locator('body').evaluate('(element)=>element.scrollWidth<=innerWidth+1'))
            screenshot(page, '04-mobile.png')
            page.set_viewport_size({'width': 1440, 'height': 1000})

        # Clean up definitions created by this run; demo history stays isolated.
        for item in (flow_id, branch['id'], inbound['id'], *([ui_flow] if ui_flow else [])):
            api(context, f'/api/workflows/{item}', 'DELETE')
        for item in (agent_id, second['id']):
            api(context, f'/api/ai/agents/{item}', 'DELETE')
        check('Created agent and workflow definitions can be deleted')

        # Session revocation is tested with replay of the original cookie.
        replay = browser.new_context()
        replay.add_cookies(session_cookies)
        page.close()
        api(context, '/api/auth/logout', 'POST', {})
        api(context, '/api/board', expected=401)
        api(replay, '/api/auth/me', expected=401)
        check('Logout revokes the server session, including a replayed cookie')
        page = context.new_page()
        page.on('pageerror', lambda error: page_errors.append(scrub(error)))
        page.goto(base + '/login', wait_until='domcontentloaded')
        page.locator('#access-email').fill(owner_email)
        page.locator('#access-password').fill('clearly-wrong-test-password')
        page.locator('#access-submit').click()
        expect(page.locator('#access-message')).to_contain_text('incorretos')
        check('Incorrect passwords are rejected by the login UI')
        page.locator('#access-password').fill(password)
        page.locator('#access-submit').click()
        page.wait_for_url(base + '/', timeout=15000)
        check('Owner can log back in after logout')
        check('Browser reported no unhandled JavaScript errors', not page_errors)
        print(json.dumps({'passed': len(passed), 'pageErrors': page_errors, 'providerChecks': 'browser route mocks; no live provider requests'}, ensure_ascii=False), flush=True)
        browser.close()


def check_new_studios(page, context, agent_id, prefix):
    # Credential routes are mocked only in this browser context. API backend
    # persistence tests above remain real and never store a provider token.
    records = api(context, '/api/ai/providers')
    calls = []
    fake_token = 'sk-qa-not-a-real-key-' + secrets.token_hex(16)
    secret_values.append(fake_token)
    models = [{'id': 'gpt-4.1-mini', 'name': 'GPT 4.1 Mini', 'tier': 'economy', 'powerLabel': 'Econômico', 'costLabel': 'Menor custo por token'}, {'id': 'gpt-4.1', 'name': 'GPT 4.1', 'tier': 'advanced', 'powerLabel': 'Avançado', 'costLabel': 'Maior custo por token'}]

    def provider_mock(route):
        request = route.request
        path = urlparse(request.url).path
        if path == '/api/ai/providers' and request.method == 'GET':
            route.fulfill(status=200, content_type='application/json', body=json.dumps(records))
            return
        provider_id = path.split('/')[4] if len(path.split('/')) > 4 else 'openai'
        if request.method == 'PUT' or path.endswith('/test'):
            calls.append({'provider': provider_id, 'method': request.method})
            previous = next((record for record in records if record['id'] == provider_id), {'id': provider_id})
            result = {**previous, 'configured': True, 'validationStatus': 'valid', 'validatedAt': '2026-01-01T00:00:00.000Z', 'modelsUpdatedAt': '2026-01-01T00:00:00.000Z', 'models': models, 'lastError': None}
            for index, record in enumerate(records):
                if record['id'] == provider_id:
                    records[index] = result
            route.fulfill(status=200, content_type='application/json', body=json.dumps(result))
        else:
            route.fulfill(status=400, content_type='application/json', body=json.dumps({'error': 'Unsupported mocked operation'}))

    context.route('**/api/ai/providers', provider_mock)
    context.route('**/api/ai/providers/**', provider_mock)
    page.locator('#nav-ai').click()
    expect(page.locator('#agents-workspace')).to_be_visible()
    page.locator('.agent-list-card').filter(has_text=prefix + ' Vendas').click()
    expect(page.locator('#agent-name')).to_have_value(prefix + ' Vendas')
    expect(page.locator('#agent-config-form')).to_be_visible()
    check('AI navigation opens the multi-agent studio')
    page.get_by_role('button', name='Conexões de IA', exact=True).click()
    expect(page.locator('#agent-provider-dialog')).to_be_visible()
    page.locator('#agent-provider-choices button').filter(has_text='OpenAI').click()
    page.locator('#agent-provider-token').fill(fake_token)
    expect(page.locator('.agent-validation-feedback')).to_contain_text('Conexão validada', timeout=6000)
    check('Pasting a token automatically validates it in the UI (mocked provider)', bool(calls) and calls[-1]['method'] == 'PUT')
    check('Validated token is cleared from the UI', page.locator('#agent-provider-token').input_value() == '')
    page.get_by_role('button', name='Fechar conexões', exact=True).click()
    expect(page.locator('#agent-model option')).to_have_count(2)
    check('Model dropdown displays capability and relative token cost', 'custo' in page.locator('#agent-model').inner_text().lower())
    page.locator('#agent-tab-knowledge').click()
    page.locator('#agent-file-input').set_input_files({'name': prefix + '-browser.txt', 'mimeType': 'text/plain', 'buffer': b'Browser uploaded knowledge. This document describes the support process for the QA team.'})
    expect(page.locator('#agent-knowledge-list')).to_contain_text(prefix + '-browser.txt', timeout=6000)
    check('Knowledge file chooser uploads and indexes a real source')
    # Paste plain text creates an additional knowledge source using the same path.
    page.locator('#agent-dropzone').evaluate("element => {const data=new DataTransfer();data.setData('text/plain','Knowledge pasted during the isolated QA run. Contact support for policies.');element.dispatchEvent(new ClipboardEvent('paste',{clipboardData:data,bubbles:true,cancelable:true}));}")
    expect(page.locator('#agent-knowledge-list .agent-knowledge-file')).to_have_count(2, timeout=6000)
    check('Pasted content is ingested as knowledge instead of a sendable attachment')


def check_workflow_editor(page, context, agent_id, prefix):
    page.get_by_role('button', name='Criar automação', exact=True).click()
    dialog = page.locator('.wf-create-dialog')
    expect(dialog).to_be_visible()
    dialog.get_by_label('Nome da jornada').fill(prefix + ' UI construtor')
    dialog.locator('.wf-template').filter(has_text='Receber e qualificar').click()
    dialog.get_by_role('button', name='Criar e abrir construtor', exact=True).click()
    expect(page.locator('.wf-node')).to_have_count(4)
    check('Workflow template opens a connected canvas with four configured blocks')

    page.locator('.wf-node-title').filter(has_text='Dar boas-vindas').click()
    expect(page.locator('.wf-inspector').get_by_label('Nome do bloco', exact=True)).to_have_value('Dar boas-vindas')
    page.locator('.wf-palette-item').filter(has_text='Temporizador').click()
    page.locator('.wf-inspector').get_by_label('Unidade').select_option('1')
    page.locator('.wf-inspector').get_by_label('Aguardar', exact=True).fill('2')
    expect(page.locator('.wf-node')).to_have_count(5)
    check('Node palette inserts a real delay and exposes its timer settings')

    page.locator('.wf-palette-item').filter(has_text='Agente de IA').click()
    page.locator('.wf-inspector').get_by_label('Quem participa desta conversa?').select_option(agent_id)
    expect(page.locator('.wf-node')).to_have_count(6)
    check('Workflow AI node selects an independently configured agent')

    page.locator('.wf-palette-item').filter(has_text='Imagem ou vídeo').click()
    image = base64.b64decode('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jFzQAAAAASUVORK5CYII=')
    page.locator('.wf-upload input[type=file]').set_input_files({'name': prefix + '-image.png', 'mimeType': 'image/png', 'buffer': image})
    expect(page.locator('.wf-inspector').get_by_label('Arquivo do bloco')).not_to_have_value('', timeout=6000)
    check('Workflow media block uploads a real image asset')
    page.get_by_role('button', name='Salvar fluxo', exact=True).click()
    expect(page.locator('.wf-editor-subbar .wf-status')).to_contain_text('Rascunho salvo', timeout=6000)
    flows = api(context, '/api/workflows')
    created = next(item for item in flows if item['name'] == prefix + ' UI construtor')
    graph = created['graph']
    timer = next(item for item in graph['nodes'] if item['type'] == 'delay')
    ai_node = next(item for item in graph['nodes'] if item['type'] == 'ai')
    media = next(item for item in graph['nodes'] if item['type'] == 'media')
    check('Canvas save persists delay, media and AI configuration', timer['seconds'] == 2 and ai_node['agentId'] == agent_id and isinstance(media['quickId'], int))
    welcome = next(item for item in graph['nodes'] if item['title'] == 'Dar boas-vindas')
    question = next(item for item in graph['nodes'] if item['type'] == 'choice')
    if not (welcome['next'] == timer['id'] and timer['next'] == ai_node['id'] and ai_node['next'] == media['id'] and media['next'] == question['id']):
        raise AssertionError('Palette insertion must preserve the connected welcome → delay → AI → media → question path')

    page.get_by_role('button', name='Prévia dos caminhos', exact=True).click()
    preview = page.locator('.wf-preview-dialog')
    preview.get_by_role('button', name='Executar simulação', exact=True).click()
    expect(preview.locator('.wf-test-step[data-type=ai]')).to_contain_text('Não executado', timeout=6000)
    expect(preview.locator('.wf-test-step[data-type=delay]')).to_be_visible()
    expect(preview.locator('.wf-test-step[data-type=media]')).to_be_visible()
    preview.locator('.wf-test-responses').get_by_role('button', name='Conhecer os serviços', exact=True).click()
    expect(preview.locator('.wf-test-finished')).to_contain_text('Fim desta jornada.', timeout=6000)
    check('Canvas simulator follows the selected reply and skips live AI calls')
    preview.get_by_role('button', name='Fechar', exact=True).click()
    page.get_by_role('button', name='Organizar blocos', exact=True).click()
    page.get_by_role('button', name='Salvar fluxo', exact=True).click()
    expect(page.locator('.wf-editor-subbar .wf-status')).to_contain_text('Rascunho salvo', timeout=6000)
    return created['id']


if __name__ == '__main__':
    try:
        run()
    except Exception as error:
        print('FAILED: ' + scrub(error), file=sys.stderr, flush=True)
        raise SystemExit(1)
