#!/usr/bin/env python3
"""Isolated HTTP/browser checks for agent timing, handoff messages and API actions.

Run from the project root: python tests/smoke/ai-behavior-upgrade.py
Requires Python Playwright and Chromium (development dependencies only).
This creates a fresh temporary DATA_DIR, disables WhatsApp, and preloads a mock
OpenAI transport. No real AI provider, calendar, webhook or recipient is contacted.
Credentials are deliberately fake fixtures and private files are cleaned on exit.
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

ROOT = Path(__file__).resolve().parents[2]
OWNER = 'proprietario@example.test'
parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument('--port', type=int, default=3280)
parser.add_argument('--api-only', action='store_true')
parser.add_argument('--screenshots', type=Path)
args = parser.parse_args()
BASE = f'http://127.0.0.1:{args.port}'
checks = []
private = []
page_errors = []


def scrub(value):
    result = str(value)
    for secret in private:
        result = result.replace(secret, '[redacted]')
    return re.sub(r'#(?:setup|token)=[^\s\"<>]+', '#token=[redacted]', result)


def check(name, condition=True):
    if not condition:
        raise AssertionError(name)
    checks.append(name)
    print(f'{len(checks):02d}. {name}', flush=True)


def api(context, path, method='GET', data=None, expected=200):
    response = context.request.fetch(BASE + '/api' + path, method=method, data=data,
                                     timeout=20000)
    acceptable = [expected] if isinstance(expected, int) else list(expected)
    if response.status not in acceptable:
        raise AssertionError(f'{method} {path}: expected {acceptable}, got {response.status}: {scrub(response.text())}')
    return response.json()


def payload(value, key=None):
    return value.get(key, value) if key and isinstance(value, dict) else value


def rows(value):
    return value if isinstance(value, list) else value.get('actions', [])


def login(browser, email, password, viewport=None):
    context = browser.new_context(viewport=viewport or {'width': 1512, 'height': 982})
    api(context, '/auth/login', 'POST', {'email': email, 'password': password})
    return context


def write_private(path, contents):
    with os.fdopen(os.open(path, os.O_CREAT | os.O_WRONLY | os.O_TRUNC, 0o600), 'w') as target:
        target.write(contents)


with tempfile.TemporaryDirectory(prefix='follow-ai-upgrade-qa-') as temporary:
    directory = Path(temporary)
    os.chmod(directory, 0o700)
    data_dir = directory / 'data'
    password = secrets.token_urlsafe(28)
    private.append(password)
    fake_token = 'fixture-ai-key-not-a-real-provider-secret'
    endpoint = 'https://calendar.invalid/api/book?token=fixture-query-secret'
    header_secret = 'Bearer fixture-calendar-private-secret'
    private.extend([fake_token, endpoint, header_secret])
    fixture_source = r'''
      import {createAuth} from './src/auth/index.js';
      let raw='';for await(const chunk of process.stdin)raw+=chunk;
      const data=JSON.parse(raw), auth=createAuth({directory:data.directory,ownerEmail:data.owner});
      const req={headers:{},socket:{remoteAddress:'127.0.0.1'}};
      const token=new URLSearchParams(new URL(auth.bootstrapUrl).hash.slice(1)).get('setup');
      const owner=auth.setup({email:data.owner,password:data.password,token},req);
      const jar=owner.cookies.map(value=>value.split(';')[0]).join('; ');
      const authorized={headers:{cookie:jar},socket:req.socket};
      const users=[];
      for(const fixture of [
        {email:'reader@example.test',name:'Leitura QA',permissions:['ai.view']},
        {email:'editor@example.test',name:'Editor QA',permissions:['ai.view','ai.manage','automations.view','automations.manage']},
        {email:'integrator@example.test',name:'Integração QA',permissions:['ai.view','integrations.manage']}
      ])users.push(auth.createTeamMember({...fixture,password:data.password,jobRole:'sdr'},authorized).member);
      auth.close();process.stdout.write(JSON.stringify(users.map(({id,email})=>({id,email}))));
    '''
    fixture = subprocess.run(['node', '--input-type=module', '-e', fixture_source], cwd=ROOT,
                             input=json.dumps({'directory': str(data_dir), 'owner': OWNER,
                                               'password': password}), text=True, capture_output=True)
    if fixture.returncode:
        raise AssertionError('Could not create private fixture identities: ' + scrub(fixture.stderr))
    fixture_users = json.loads(fixture.stdout)
    mock_log = directory / 'provider-mock.jsonl'
    preload = directory / 'provider-mock.mjs'
    write_private(preload, r'''
      import {appendFileSync} from 'node:fs';
      const record=value=>appendFileSync(process.env.QA_MOCK_LOG,JSON.stringify(value)+'\n',{mode:0o600});
      const answer=text=>new Response(JSON.stringify({id:'resp_fixture',output:[{type:'message',role:'assistant',content:[{type:'output_text',text}]}]}),{status:200,headers:{'Content-Type':'application/json'}});
      globalThis.fetch=async(url,options={})=>{
        const address=String(url), body=options.body?JSON.parse(options.body):{};
        if(address==='https://api.openai.com/v1/models')return new Response(JSON.stringify({data:[{id:'gpt-4.1-mini'}]}),{status:200,headers:{'Content-Type':'application/json'}});
        if(address!=='https://api.openai.com/v1/responses'){
          record({kind:'blocked_external'});throw new Error('External request blocked by isolated QA transport');
        }
        const serialized=JSON.stringify(body);
        record({kind:'provider',secretsLeaked:/fixture-query-secret|fixture-calendar-private-secret|calendar\.invalid/.test(serialized),hasTools:Boolean(body.tools?.length),hasPreview:/preview|dryRun|simula/i.test(serialized)});
        const tool=body.tools?.find(item=>item.type==='function');
        const input=Array.isArray(body.input)?body.input:[];
        if(tool&&!input.some(item=>item.type==='function_call_output')){
          const values={};for(const [key,property] of Object.entries(tool.parameters?.properties||{}))values[key]=property.type==='number'?1:property.type==='boolean'?true:({name:'Cliente de teste',email:'fixture@example.test',start:'2026-12-01T10:00:00-03:00',end:'2026-12-01T10:30:00-03:00',timezone:'America/Sao_Paulo',date:'2026-12-01'}[key]||'fixture');
          return new Response(JSON.stringify({id:'resp_tool_fixture',output:[{type:'function_call',id:'fc_fixture',call_id:'call_fixture',name:tool.name,arguments:JSON.stringify(values)}]}),{status:200,headers:{'Content-Type':'application/json'}});
        }
        if(input.some(item=>item.type==='function_call_output'))return answer(JSON.stringify({reply:'Simulação concluída. Nenhuma reserva real foi realizada.',attachmentId:null,handoff:false}));
        return answer(body.input==='Responda somente OK.'?'OK':JSON.stringify({reply:'Resposta simulada do agente de teste.',attachmentId:null,handoff:false}));
      };
    ''')
    environment = dict(os.environ)
    environment.update({'PORT': str(args.port), 'DATA_DIR': str(data_dir), 'WHATSAPP_ENABLED': '0', 'CRM_LEGACY_SQLITE_CHARACTERIZATION': '1',
                        'QA_MOCK_LOG': str(mock_log)})
    for name in ['OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'GEMINI_API_KEY', 'GOOGLE_API_KEY']:
        environment.pop(name, None)
    log_path = directory / 'server.log'
    log = open(log_path, 'w')
    os.chmod(log_path, 0o600)
    server = subprocess.Popen(['node', '--import', str(preload), 'src/server.js'], cwd=ROOT,
                              env=environment, stdout=log, stderr=subprocess.STDOUT)
    try:
        deadline = time.monotonic() + 30
        while time.monotonic() < deadline:
            if server.poll() is not None:
                raise AssertionError('Isolated server exited: ' + scrub(log_path.read_text()))
            try:
                with urlopen(BASE + '/api/auth/status', timeout=.5) as response:
                    if response.status == 200:
                        break
            except OSError:
                time.sleep(.1)
        else:
            raise AssertionError('Isolated server did not become ready')

        with sync_playwright() as playwright:
            browser = playwright.chromium.launch(executable_path='/usr/bin/chromium', headless=True,
                                                 args=['--no-sandbox'])
            owner = login(browser, OWNER, password)
            reader = login(browser, 'reader@example.test', password)
            editor = login(browser, 'editor@example.test', password)
            integrator = login(browser, 'integrator@example.test', password)
            check('WhatsApp is disabled in the isolated test instance', api(owner, '/channel')['state'] == 'demo')

            agent = api(owner, '/ai/agents', 'POST', {'name': 'Assistente de agenda QA', 'enabled': False,
                                                     'responseDelaySeconds': 8}, expected=201)
            agent = payload(agent, 'agent')
            agent_id = agent['id']
            check('New agents expose a quiet-window delay and a nonempty transfer notice',
                  agent.get('responseDelaySeconds') == 8 and bool(agent.get('handoffMessage', '').strip()))
            notice = 'Vou encaminhar sua conversa à nossa equipe de atendimento.'
            agent = api(owner, '/ai/agents/' + agent_id, 'PATCH', {'responseDelaySeconds': 17,
                                                                'handoffMessage': notice})
            agent = payload(agent, 'agent')
            check('Agent behavior changes persist through the real API', agent['responseDelaySeconds'] == 17 and agent['handoffMessage'] == notice)
            for value in [-1, 121, 1.5, '8', None]:
                api(owner, '/ai/agents/' + agent_id, 'PATCH', {'responseDelaySeconds': value}, expected=400)
            check('Response wait accepts only whole seconds from 0 to 120')
            for value in [0, 120, 17]:
                changed = payload(api(owner, '/ai/agents/' + agent_id, 'PATCH', {'responseDelaySeconds': value}), 'agent')
                if changed['responseDelaySeconds'] != value:
                    raise AssertionError('Valid response delay boundary did not persist')
            check('Immediate response and the maximum quiet-window boundary remain configurable')
            for value in ['', '   ', 'x' * 1001, None]:
                api(owner, '/ai/agents/' + agent_id, 'PATCH', {'handoffMessage': value}, expected=400)
            check('Automatic handoff notices cannot be empty or exceed their length limit')

            action = api(owner, '/ai/actions', 'POST', {
                'name': 'book_meeting_qa', 'title': 'Agendar reunião QA',
                'description': 'Agendar uma reunião após confirmar os dados do cliente.',
                'url': endpoint, 'method': 'POST', 'enabled': True, 'effect': 'write',
                'requireConfirmation': True, 'headers': {'Authorization': header_secret},
                'fields': [{'name': 'name', 'label': 'Nome', 'type': 'string', 'required': True},
                           {'name': 'email', 'label': 'E-mail', 'type': 'string', 'required': True},
                           {'name': 'start', 'label': 'Início', 'type': 'string', 'required': True},
                           {'name': 'end', 'label': 'Fim', 'type': 'string', 'required': True},
                           {'name': 'timezone', 'label': 'Fuso', 'type': 'string', 'required': True}],
            }, expected=201)
            action = payload(action, 'action')
            action_id = action['id']
            check('A provider-neutral scheduling action can be configured without contacting the endpoint', bool(action_id))
            check('Action HTTP credentials are masked even for managers', header_secret not in json.dumps(action))
            metadata = rows(api(reader, '/ai/actions'))
            one = next(item for item in metadata if item['id'] == action_id)
            forbidden = {'url', 'headers', 'bodyTemplate', 'headersConfigured', 'headerCount', 'removeHeaders'}
            check('AI readers receive callable metadata without integration configuration', not forbidden.intersection(one) and endpoint not in json.dumps(one) and header_secret not in json.dumps(one))
            one = payload(api(reader, '/ai/actions/' + action_id), 'action')
            check('Direct action IDs do not bypass configuration redaction', not forbidden.intersection(one))
            full = payload(api(integrator, '/ai/actions/' + action_id), 'action')
            check('Integration readers can inspect masked configuration', full.get('url') == endpoint and header_secret not in json.dumps(full))
            for user in [reader, editor, integrator]:
                api(user, '/ai/actions', 'POST', {'name': 'forbidden', 'title': 'Forbidden', 'url': endpoint}, expected=403)
                api(user, '/ai/actions/' + action_id, 'PATCH', {'title': 'Forbidden'}, expected=403)
                api(user, '/ai/actions/' + action_id, 'DELETE', expected=403)
            check('Action mutation requires both AI management and integration management')
            api(editor, '/ai/agents/' + agent_id, 'PATCH', {'actionIds': [action_id]}, expected=403)
            check('AI editors cannot grant a privileged tool without integration management')
            api(owner, '/ai/agents/' + agent_id, 'PATCH', {'actionIds': [action_id]})
            api(editor, '/ai/agents/' + agent_id, 'PATCH', {'enabled': True}, expected=403)
            check('Copying or inheriting an action assignment does not allow unprivileged activation')
            api(editor, '/ai/agents/' + agent_id, 'PATCH', {'responseDelaySeconds': 13})
            stored = payload(api(owner, '/ai/agents/' + agent_id), 'agent')
            check('Ordinary agent edits preserve existing action assignments', stored['actionIds'] == [action_id] and stored['responseDelaySeconds'] == 13)
            api(reader, '/ai/agents/' + agent_id, 'PATCH', {'responseDelaySeconds': 9}, expected=403)
            check('Read-only AI access cannot change behavior')
            for invalid in [None, 'not-an-array']:
                api(owner, '/ai/agents/' + agent_id, 'PATCH', {'actionIds': invalid}, expected=400)
            missing = api(owner, '/ai/agents/' + agent_id, 'PATCH', {'actionIds':['not-a-uuid']}, expected=404)
            check('Malformed or unknown action authorizations preserve the existing assignments',
                  missing['code']=='action_not_found' and payload(api(owner,'/ai/agents/'+agent_id),'agent')['actionIds']==[action_id])
            preview_arguments = {'name': 'Cliente de teste', 'email': 'fixture@example.test',
                                 'start': '2026-12-01T10:00:00-03:00',
                                 'end': '2026-12-01T10:30:00-03:00', 'timezone': 'America/Sao_Paulo'}
            preview = api(owner, '/ai/actions/' + action_id + '/preview', 'POST', {
                'arguments': preview_arguments, 'dryRun': False,
                'executionContext': {'leadId': 123, 'account': 'forged', 'turnId': 'forged'}
            })
            check('The direct action preview cannot be converted into a live execution',
                  preview.get('status') == 'preview' and endpoint not in json.dumps(preview)
                  and header_secret not in json.dumps(preview))
            removable = payload(api(owner, '/ai/actions', 'POST', {
                'name': 'removed_action_qa', 'title': 'Ação removida QA', 'url': endpoint,
                'method': 'GET', 'effect': 'read', 'fields': []
            }, expected=201), 'action')
            second_agent = payload(api(owner, '/ai/agents', 'POST', {
                'name': 'Outro agente QA', 'enabled': False, 'actionIds': [removable['id']]
            }, expected=201), 'agent')
            api(owner, '/ai/agents/' + agent_id, 'PATCH', {'actionIds': [action_id, removable['id']]})
            api(owner, '/ai/actions/' + removable['id'], 'DELETE')
            first_after = payload(api(owner, '/ai/agents/' + agent_id), 'agent')
            second_after = payload(api(owner, '/ai/agents/' + second_agent['id']), 'agent')
            api(editor, '/ai/agents/' + agent_id, 'PATCH', {'responseDelaySeconds': 13})
            check('Deleting an action removes every agent binding and keeps ordinary edits usable',
                  first_after['actionIds'] == [action_id] and second_after['actionIds'] == [])

            workspace = api(owner, '/accounts', 'POST', {'name': 'Empresa isolada QA'}, expected=201)['workspace']
            api(owner, '/accounts/switch', 'POST', {'workspaceId': workspace['id']})
            check('Another company does not list the first company integration actions', not rows(api(owner, '/ai/actions')))
            api(owner, '/ai/actions/' + action_id, expected=404)
            api(owner, '/ai/agents', 'POST', {'name': 'Wrong company', 'actionIds': [action_id]}, expected=(400, 404))
            check('Foreign action IDs cannot be read or bound across companies')
            api(owner, '/accounts/switch', 'POST', {'workspaceId': 'default'})
            api(owner, '/ai/providers/openai', 'PUT', {'token': fake_token})
            test_result = api(owner, '/ai/agents/' + agent_id + '/test', 'POST', {
                'message': 'Confirmo o agendamento de uma reunião de teste.',
                'dryRun': False, 'executionContext': {'leadId': 123, 'account': 'forged', 'turnId': 'forged'}
            })
            serialized = json.dumps(test_result, ensure_ascii=False)
            check('The server playground remains a simulation despite client overrides',
                  bool(re.search(r'preview|dryRun|simula', serialized, re.I)))
            provider_events = [json.loads(line) for line in mock_log.read_text().splitlines()]
            check('Agent action tools actually traverse the native provider protocol', any(item.get('hasTools') for item in provider_events))
            check('Neither action secrets nor endpoint addresses reach provider payloads', not any(item.get('secretsLeaked') for item in provider_events))
            check('No external provider or calendar request is made in the test', not any(item['kind'] == 'blocked_external' for item in provider_events))

            if not args.api_only:
                page = owner.new_page()
                page.on('pageerror', lambda error: page_errors.append(scrub(error.message)))
                page.goto(BASE, wait_until='networkidle')
                page.locator('#nav-ai').click()
                page.get_by_text('Assistente de agenda QA', exact=True).first.click()
                page.locator('#agent-tab-behavior').click()
                expect(page.locator('#agent-response-delay')).to_have_value('13')
                expect(page.locator('#agent-handoff-message')).to_have_value(notice)
                page.locator('#agent-response-delay').fill('21')
                page.locator('#agent-handoff-message').fill('Vou transferir seu atendimento para a equipe responsável.')
                page.get_by_role('button', name='Salvar agente', exact=True).click()
                expect(page.get_by_text('Todas as alterações salvas', exact=True)).to_be_visible()
                persisted = payload(api(owner, '/ai/agents/' + agent_id), 'agent')
                check('The behavior UI saves seconds and the mandatory handoff text to the server', persisted['responseDelaySeconds'] == 21 and persisted['handoffMessage'].startswith('Vou transferir'))
                page.locator('#agent-tab-actions').click()
                expect(page.locator('[data-agent-action][value="' + action_id + '"]')).to_be_checked()
                check('Configured API actions remain selected after behavior edits')
                page.locator('[data-action-edit="' + action_id + '"]').click()
                expect(page.locator('#agent-action-dialog')).to_be_visible()
                expect(page.locator('[data-header-value]').first).to_have_value('')
                page.locator('#action-title').fill('Agendar reunião da equipe QA')
                page.locator('#action-save').click()
                expect(page.locator('#agent-action-dialog')).to_have_count(0)
                edited = payload(api(owner, '/ai/actions/' + action_id), 'action')
                check('The action editor keeps protected credentials blank and saves configuration',
                      edited['title'] == 'Agendar reunião da equipe QA' and bool(edited.get('headers')))
                page.locator('#agent-new-action').click()
                page.locator('#action-template').select_option('availability')
                page.locator('#action-name').fill('consultar_disponibilidade_qa')
                page.locator('#action-title').fill('Consultar disponibilidade QA')
                page.locator('#action-url').fill('https://calendar.invalid/api/availability')
                page.locator('#action-save').click()
                expect(page.locator('#agent-action-dialog')).to_have_count(0)
                availability = next(item for item in rows(api(owner, '/ai/actions'))
                                    if item['name'] == 'consultar_disponibilidade_qa')
                page.get_by_role('button', name='Salvar agente', exact=True).click()
                expect(page.get_by_text('Todas as alterações salvas', exact=True)).to_be_visible()
                updated = payload(api(owner, '/ai/agents/' + agent_id), 'agent')
                check('The availability template creates a provider-neutral action and binds it only on agent save',
                      availability['method'] == 'GET' and availability['effect'] == 'read'
                      and availability['id'] in updated['actionIds'])
                page.locator('#agent-tab-test').click()
                expect(page.locator('#agent-panel-test').get_by_text(re.compile('simula', re.I)).first).to_be_visible()
                check('The playground explains that integration actions are simulated')
                page.locator('#agent-tab-behavior').click()
                active=page.locator('#agent-enabled')
                originally_active=active.is_checked()
                active.set_checked(not originally_active)
                page.locator('#agent-tab-test').click()
                page.locator('#agent-test-input').fill('Teste sintético da disponibilidade')
                page.locator('#agent-test-send').click()
                expect(page.locator('#agents-feedback')).to_contain_text('Confirme a disponibilidade')
                check('A playground test cannot publish a pending change of availability',
                      payload(api(owner,'/ai/agents/'+agent_id),'agent')['enabled']==originally_active)
                active.set_checked(originally_active)
                restricted_page = editor.new_page()
                restricted_page.on('pageerror', lambda error: page_errors.append(scrub(error.message)))
                restricted_page.goto(BASE, wait_until='networkidle')
                restricted_page.locator('#nav-ai').click()
                restricted_page.get_by_text('Assistente de agenda QA', exact=True).first.click()
                restricted_page.locator('#agent-tab-actions').click()
                expect(restricted_page.locator('[data-agent-action]').first).to_be_disabled()
                expect(restricted_page.locator('#agent-new-action')).not_to_be_visible()
                check('AI editors without integration permission see actions without configuration or authorization controls')
                if args.screenshots:
                    args.screenshots.mkdir(parents=True, exist_ok=True)
                    page.locator('#agent-tab-behavior').click()
                    page.screenshot(path=str(args.screenshots / 'agent-behavior-desktop.png'), full_page=True)
                    page.locator('#agent-tab-actions').click()
                    page.screenshot(path=str(args.screenshots / 'agent-actions-desktop.png'), full_page=True)
                    page.set_viewport_size({'width': 390, 'height': 844})
                    page.locator('#agent-tab-behavior').click()
                    page.screenshot(path=str(args.screenshots / 'agent-behavior-mobile.png'), full_page=True)
                    check('Agent behavior settings avoid mobile horizontal overflow', page.evaluate('document.documentElement.scrollWidth <= innerWidth + 1'))
                check('The integrated browser reports no unhandled JavaScript errors', not page_errors)
            browser.close()
        print(json.dumps({'passed': len(checks), 'pageErrors': page_errors,
                          'providers': 'isolated native protocol mock; no live APIs'}, ensure_ascii=False))
    except Exception as error:
        if 'page' in locals() and not page.is_closed():
            try:
                detail = page.locator('#action-editor-feedback').inner_text(timeout=500) if page.locator('#action-editor-feedback').count() else ''
                invalid = page.locator('#agent-action-dialog :invalid').evaluate_all('(nodes)=>nodes.map(node=>({id:node.id,name:node.name,message:node.validationMessage}))')
                print('UI diagnostic: ' + scrub(json.dumps({'feedback': detail, 'invalid': invalid})), flush=True)
                if args.screenshots:
                    args.screenshots.mkdir(parents=True, exist_ok=True)
                    page.screenshot(path=str(args.screenshots / 'failure.png'), full_page=True)
            except Exception:
                pass
        raise AssertionError(scrub(error)) from None
    finally:
        server.terminate()
        try:
            server.wait(timeout=8)
        except subprocess.TimeoutExpired:
            server.kill()
            server.wait(timeout=3)
        log.close()
