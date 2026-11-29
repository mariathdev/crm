#!/usr/bin/env python3
"""Real HTTP/browser invitation and RBAC checks, using a private STARTTLS SMTP sink.

Run from the project root: python tests/team-invitations-smoke.py
Requires Python Playwright, Chromium and openssl on PATH (development tools only).
Use --chromium to select a binary instead of the system or Playwright default.
Starts an isolated DATA_DIR with WhatsApp disabled. The SMTP sink listens only on
loopback, uses an ephemeral trusted test certificate, and never forwards mail.
No live account, recipient, provider or external integration is contacted.
"""
import argparse
import base64
from contextlib import closing
from email import policy
from email.parser import BytesParser
import html
import json
import os
from pathlib import Path
import re
import secrets
import socketserver
import sqlite3
import ssl
import subprocess
import tempfile
import threading
import time
from urllib.parse import parse_qs, urlparse
from urllib.request import urlopen

from playwright.sync_api import expect, sync_playwright

ROOT = Path(__file__).resolve().parent.parent
parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument('--port', type=int, default=3250)
system_chromium = Path('/usr/bin/chromium')
parser.add_argument('--chromium', type=Path, default=system_chromium if system_chromium.is_file() else None)
parser.add_argument('--api-only', action='store_true')
parser.add_argument('--screenshots', type=Path)
args = parser.parse_args()
BASE = f'http://127.0.0.1:{args.port}'
PUBLIC = 'https://crm.follow.test'
PUBLIC_HOST = urlparse(PUBLIC).netloc
OWNER = 'proprietario@example.test'
checks = []
private = []
page_errors = []


def scrub(value):
    value = str(value)
    for secret in private:
        value = value.replace(secret, '[redacted]')
    return re.sub(r'#(?:setup|token)=[^\s\"<>]+', '#token=[redacted]', value)


def check(name, condition=True):
    if not condition:
        raise AssertionError(name)
    checks.append(name)
    print(f'{len(checks):02d}. {name}', flush=True)


def api(context, path, method='GET', data=None, expected=200, headers=None):
    response = context.request.fetch(BASE + '/api' + path, method=method, data=data,
                                     headers=headers or {})
    statuses = [expected] if isinstance(expected, int) else list(expected)
    if response.status not in statuses:
        raise AssertionError(f'{method} {path}: expected {statuses}, got {response.status}: {scrub(response.text())}')
    result = response.json() if 'application/json' in response.headers.get('content-type', '') else response.text()
    return result


class SmtpSink(socketserver.ThreadingTCPServer):
    allow_reuse_address = True
    daemon_threads = True

    def __init__(self, tls_context):
        self.tls_context = tls_context
        self.messages = []
        self.reject = False
        self.lock = threading.Lock()
        super().__init__(('127.0.0.1', 0), SmtpHandler)


class SmtpHandler(socketserver.BaseRequestHandler):
    def handle(self):
        connection = self.request
        connection.settimeout(12)
        secure = False

        def reply(text):
            connection.sendall((text + '\r\n').encode('ascii'))

        def line():
            data = bytearray()
            while len(data) < 1024 * 1024:
                byte = connection.recv(1)
                if not byte:
                    return b''
                data.extend(byte)
                if data.endswith(b'\r\n'):
                    return bytes(data)
            raise RuntimeError('SMTP test line too long')

        try:
            reply('220 localhost test SMTP sink')
            while True:
                command = line()
                if not command:
                    return
                verb = command.split(b' ', 1)[0].strip().upper()
                if verb in (b'EHLO', b'HELO'):
                    reply('250-localhost')
                    if not secure:
                        reply('250-STARTTLS')
                    reply('250 SIZE 10485760')
                elif verb == b'STARTTLS':
                    reply('220 Begin TLS')
                    connection = self.server.tls_context.wrap_socket(connection, server_side=True)
                    self.request = connection
                    secure = True
                elif verb in (b'MAIL', b'RCPT'):
                    reply('550 Recipient rejected by isolated QA sink' if self.server.reject and verb == b'RCPT' else '250 Accepted')
                elif verb == b'DATA':
                    reply('354 End with a dot')
                    data = bytearray()
                    while True:
                        item = line()
                        if not item or item == b'.\r\n':
                            break
                        data.extend(item[1:] if item.startswith(b'..') else item)
                    with self.server.lock:
                        self.server.messages.append(BytesParser(policy=policy.default).parsebytes(bytes(data)))
                    reply('250 Message accepted by private sink')
                elif verb in (b'NOOP', b'RSET'):
                    reply('250 OK')
                elif verb == b'QUIT':
                    reply('221 Bye')
                    return
                else:
                    reply('502 Unsupported command')
        except (ConnectionError, TimeoutError, ssl.SSLError, OSError):
            return


def invitation_from_mail(sink, recipient, start=0):
    deadline = time.monotonic() + 8
    while time.monotonic() < deadline:
        with sink.lock:
            messages = list(sink.messages[start:])
        for message in reversed(messages):
            if recipient.lower() not in str(message['To']).lower():
                continue
            bodies = [part.get_content() for part in message.walk()
                      if part.get_content_type() in ('text/plain', 'text/html')]
            match = re.search(re.escape(PUBLIC) + r'/invite/[^\s\"<>]+', html.unescape('\n'.join(bodies)))
            if match:
                link = match.group(0)
                parsed = urlparse(link)
                token = parse_qs(parsed.fragment)['token'][0]
                private.extend([token, link])
                return {'workspaceId': parsed.path.split('/')[-1], 'token': token}, BASE + parsed.path + '#' + parsed.fragment
        time.sleep(.05)
    raise AssertionError('The private SMTP sink did not capture an invitation for the expected recipient')


def invite(owner, sink, email, permissions, role='atendente', name='Pessoa QA'):
    start = len(sink.messages)
    result = api(owner, '/team/invitations', 'POST', {
        'name': name, 'email': email, 'jobRole': role, 'permissions': permissions
    }, expected=201)
    check('Invitation responses never expose bearer tokens or acceptance URLs',
          'token' not in result and 'url' not in result and '#token=' not in json.dumps(result))
    return result['invitation'], *invitation_from_mail(sink, email, start)


def accept(context, invitation, password):
    private.append(password)
    return api(context, '/invitations/accept', 'POST', {**invitation, 'password': password}, expected=(200, 201))['user']


with tempfile.TemporaryDirectory(prefix='follow-team-qa-') as temporary:
    directory = Path(temporary)
    os.chmod(directory, 0o700)
    cert = directory / 'smtp-cert.pem'
    key = directory / 'smtp-key.pem'
    subprocess.run(['openssl', 'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
                    '-keyout', str(key), '-out', str(cert), '-subj', '/CN=localhost',
                    '-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1'],
                   check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    os.chmod(key, 0o600)
    tls = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    tls.load_cert_chain(cert, key)
    sink = SmtpSink(tls)
    threading.Thread(target=sink.serve_forever, daemon=True).start()
    environment = dict(os.environ)
    environment.update({'PORT': str(args.port), 'DATA_DIR': str(directory / 'data'),
                        'CRM_BIND_ADDRESS': '127.0.0.1', 'CRM_PUBLIC_ORIGIN': PUBLIC,
                        'CRM_SMTP_LOCAL_TEST_PORT': str(sink.server_address[1]),
                        'CRM_OWNER_EMAIL': OWNER, 'WHATSAPP_ENABLED': '0', 'NODE_EXTRA_CA_CERTS': str(cert)})
    for name in ['OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'GEMINI_API_KEY', 'GOOGLE_API_KEY']:
        environment.pop(name, None)
    log_path = directory / 'server.log'
    log = open(log_path, 'w')
    os.chmod(log_path, 0o600)
    server = subprocess.Popen(['node', 'server.js'], cwd=ROOT, env=environment,
                              stdout=log, stderr=subprocess.STDOUT)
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
            browser_env = {**os.environ, 'XDG_CONFIG_HOME': str(directory / 'browser-config'),
                           'XDG_CACHE_HOME': str(directory / 'browser-cache')}
            browser = playwright.chromium.launch(executable_path=args.chromium, headless=True,
                                                 env=browser_env, args=['--no-sandbox'])
            owner = browser.new_context(viewport={'width': 1512, 'height': 982})
            member = browser.new_context(viewport={'width': 1512, 'height': 982})
            other = browser.new_context()
            anonymous = browser.new_context()
            password = secrets.token_urlsafe(24)
            owner_password = secrets.token_urlsafe(24)
            private.extend([password, owner_password])
            setup_file = directory / 'data' / 'setup-private' / 'first-access.txt'
            setup = re.search(re.escape(PUBLIC) + r'/login#setup=([^\s]+)', setup_file.read_text(encoding='utf-8'))
            if not setup:
                raise AssertionError('Fresh setup token is missing from the private setup file')
            private.append(setup.group(1))
            api(owner, '/auth/setup', 'POST', {'email': OWNER, 'password': owner_password,
                                             'token': setup.group(1)}, expected=201)
            catalog = api(owner, '/permissions')
            check('All seven requested commercial and administrative functions are available',
                  {role['id'] for role in catalog['roles']} == {
                      'atendente', 'sdr', 'comercial', 'closer', 'administrador', 'gerente', 'regional'})
            full = [item['id'] for item in catalog['catalog']]
            check('Owner capabilities come from the current company membership',
                  set(api(owner, '/auth/me')['user']['permissions']) == set(full))
            check('Team and pending invitation APIs require authentication',
                  api(anonymous, '/team/invitations', expected=401).get('error') is not None)
            api(owner, '/team/invitations', 'POST', {'name': 'Pessoa QA', 'email': 'no-config@example.test',
                'jobRole': 'sdr', 'permissions': ['leads.view']}, expected=409)
            check('Missing SMTP configuration is reported before an invitation can be sent')
            forwarded = {'Host': PUBLIC_HOST, 'X-Forwarded-Proto': 'https'}
            api(anonymous, '/auth/status', headers=forwarded)
            settings = api(owner, '/mail/settings', 'PUT', {
                'host': '127.0.0.1', 'port': sink.server_address[1], 'secure': False,
                'fromName': 'Follow Leadz CRM QA', 'fromEmail': 'crm@example.test',
                'publicBaseUrl': PUBLIC, 'clearAuthentication': True})
            check('SMTP settings validate a real STARTTLS connection with certificate verification',
                  settings.get('verified') or settings.get('settings', {}).get('verified'))
            api(anonymous, '/auth/status', headers={**forwarded, 'Host': 'other.example.test'}, expected=403)
            api(anonymous, '/auth/status', headers={'Host': PUBLIC_HOST}, expected=403)
            api(anonymous, '/auth/status', headers={**forwarded, 'Origin': 'https://other.example.test'}, expected=403)
            secure_context = browser.new_context()
            secure_login = secure_context.request.post(BASE + '/api/auth/login',
                headers={**forwarded, 'Origin': PUBLIC},
                data={'email': OWNER, 'password': owner_password})
            check('Only the configured public host is trusted and its session cookies are Secure',
                  secure_login.status == 200 and 'Secure' in secure_login.headers.get('set-cookie', ''))
            secure_context.close()
            for omitted in ['name', 'email', 'jobRole', 'permissions']:
                payload = {'name': 'Obrigatório', 'email': 'required@example.test', 'jobRole': 'sdr', 'permissions': ['leads.view']}
                del payload[omitted]
                api(owner, '/team/invitations', 'POST', payload, expected=400)
            check('Name, email, function and an explicit capability selection are mandatory')
            api(owner, '/team/invitations', 'POST', {'name': 'Inválido', 'email': 'invalid@example.test',
                'jobRole': 'sdr', 'permissions': ['hidden.superadmin']}, expected=400)
            check('Unknown permission identifiers cannot be stored or delegated')

            permissions = ['inbox.view', 'inbox.reply', 'leads.view', 'leads.edit',
                           'channels.view', 'dashboard.view', 'dashboard.export']
            email = 'attendant@example.test'
            invitation, credential, link = invite(owner, sink, email, permissions, 'sdr', 'Amanda QA')
            check('SMTP acceptance is recorded separately from accepting the invitation',
                  invitation['status'] == 'pending' and invitation['deliveryStatus'] == 'sent')
            check('A pending invite does not grant active membership',
                  not any(row['email'] == email and row['active'] for row in api(owner, '/team')['members']))
            api(anonymous, '/auth/login', 'POST', {'email': email, 'password': password}, expected=401)
            inspected = api(anonymous, '/invitations/inspect', 'POST', credential)
            check('The personal link exposes the intended company, function and capability summary',
                  inspected['invitation']['email'] == email and inspected['invitation']['jobRole'] == 'sdr'
                  and set(inspected['invitation']['permissions']) == set(permissions))
            if args.api_only:
                user = accept(member, credential, password)
            else:
                page = member.new_page()
                page.on('pageerror', lambda error: page_errors.append(str(error)))
                page.goto(link, wait_until='networkidle')
                expect(page.locator('#invite-email')).to_have_value(email)
                expect(page.locator('#invitation-role')).to_contain_text('SDR')
                check('The acceptance page removes the bearer token from the visible URL', '#token=' not in page.url)
                page.locator('#invite-password').fill(password)
                page.locator('#invite-password-confirm').fill(password + 'x')
                page.locator('#invite-submit').click()
                expect(page.locator('#form-message')).not_to_be_empty()
                check('The new user must confirm their own password before acceptance')
                page.locator('#invite-password-confirm').fill(password)
                page.locator('#invite-submit').click()
                page.wait_for_url(BASE + '/', timeout=10000)
                user = api(member, '/auth/me')['user']
                check('Invitation acceptance opens the CRM under the invited identity', user['email'] == email)
            member_id = user['id']
            check('Only the selected custom capabilities activate on acceptance',
                  set(user['permissions']) == set(permissions) and user['jobRole'] == 'sdr')
            api(anonymous, '/invitations/accept', 'POST', {**credential, 'password': password}, expected=410)
            check('An accepted invitation token is single-use')

            own = api(owner, '/demo/inbound', 'POST', {'name': 'QA próprio', 'address': 'qa-own', 'body': 'Privado próprio'}, expected=201)
            foreign = api(owner, '/demo/inbound', 'POST', {'name': 'QA outro atendente', 'address': 'qa-other', 'body': 'Conteúdo de outro atendente'}, expected=201)
            free = api(owner, '/demo/inbound', 'POST', {'name': 'QA sem responsável', 'address': 'qa-free', 'body': 'Fila geral'}, expected=201)
            api(owner, '/leads/' + str(own['id']), 'PATCH', {'assignment': {'userId': member_id}})
            api(owner, '/leads/' + str(foreign['id']), 'PATCH', {'assignment': {'userId': 'owner'}})
            api(owner, '/leads/' + str(free['id']), 'PATCH', {'assignment': {'userId': None}})
            api(owner, '/leads/' + str(own['id']), 'PATCH', {'traffic': {
                'utm_source': 'private-utm-qa', 'utm_campaign': 'private-campaign-qa'}})
            api(owner, '/leads/' + str(foreign['id']), 'POST', {'body': 'Documento restrito', 'upload': {
                'name': 'private-qa.txt', 'mime': 'text/plain', 'mode': 'document',
                'data': base64.b64encode(b'private attachment').decode()}}, expected=201)
            foreign_detail = api(owner, '/leads/' + str(foreign['id']))
            media_id = next(row['audio_id'] for row in foreign_detail['messages'] if row.get('audio_id'))
            api(member, '/media/' + str(media_id), expected=(403, 404))
            check('Attachment IDs cannot bypass the assigned-lead visibility scope')
            board = api(member, '/board')
            check('Assigned-only visibility excludes other attendants and unassigned leads',
                  {row['id'] for row in board['leads']} == {own['id']})
            for lead_id in [foreign['id'], free['id']]:
                api(member, '/leads/' + str(lead_id), expected=(403, 404))
                api(member, '/leads/' + str(lead_id) + '/metrics', expected=(403, 404))
                api(member, '/leads/' + str(lead_id), 'POST', {'body': 'Não deve ser enviado'}, expected=(403, 404))
                api(member, '/leads/' + str(lead_id), 'PATCH', {'stage': 'qualificacao'}, expected=(403, 404))
            check('Lead history, metrics, send and mutation APIs enforce the same object scope')
            own_detail = api(member, '/leads/' + str(own['id']))
            own_metrics = api(member, '/leads/' + str(own['id']) + '/metrics?includeDemo=true')
            dashboard = api(member, '/dashboard?includeDemo=true&userId=owner')
            check('UTMs remain hidden across lead cards, details, metrics and dashboards without traffic access',
                  'private-utm-qa' not in json.dumps([board, own_detail, own_metrics, dashboard])
                  and 'attribution' not in own_detail['lead'] and 'attribution' not in own_metrics)
            check('Personal dashboards ignore attempts to query another attendant',
                  {row['id'] for row in dashboard['leads']} == {own['id']}
                  and all(row['id'] == member_id for row in dashboard['attendants']))
            report = api(member, '/dashboard/export?includeDemo=true')
            check('Personal report exports cannot reveal colleagues or the general queue',
                  'QA outro atendente' not in report and 'QA sem responsável' not in report)
            check('CSV exports respect the traffic visibility checkbox', 'private-utm-qa' not in report)
            api(owner, '/team/' + member_id, 'PATCH', {'permissions': permissions + ['leads.view_unassigned']})
            check('The general queue is visible only after its explicit capability is granted',
                  {row['id'] for row in api(member, '/board')['leads']} == {own['id'], free['id']})
            api(owner, '/team/' + member_id, 'PATCH', {'permissions': [item for item in permissions if item != 'inbox.view']})
            lead_only = api(member, '/leads/' + str(own['id']))
            check('Lead-data access alone does not expose message history or snippets',
                  not lead_only['messages'] and 'last_message' not in lead_only['lead'])
            api(owner, '/team/' + member_id, 'PATCH', {'permissions': permissions})
            api(member, '/channels', 'POST', {'name': 'Sem autorização'}, expected=403)
            api(member, '/channel?pairing=1', expected=403)
            api(member, '/team', expected=403)
            api(member, '/ai/agents', 'POST', {'name': 'Sem autorização'}, expected=403)
            check('Operational attendants cannot manage numbers, pairing, team or AI agents')
            flow = api(owner, '/workflows', 'POST', {'name': 'QA credenciais de integração',
                'enabled': False, 'trigger': {'type': 'manual'}, 'graph': {'start': 'http', 'nodes': [
                    {'id': 'http', 'type': 'http', 'url': 'https://example.com/qa-not-executed?key=private-url-qa',
                     'method': 'POST', 'headers': {'Authorization': 'Bearer private-header-qa'},
                     'body': '{"secret":"private-body-qa"}', 'next': 'stop'},
                    {'id': 'stop', 'type': 'stop'}]}}, expected=201)
            api(owner, '/team/' + member_id, 'PATCH', {'permissions': permissions + ['automations.view']})
            reader_flow = api(member, '/workflows/' + flow['id'])
            reader_list = api(member, '/workflows')
            check('Workflow readers cannot expose embedded integration URLs, authorization headers or bodies',
                  not any(secret in json.dumps([reader_flow, reader_list]) for secret in
                          ['private-url-qa', 'private-header-qa', 'private-body-qa']))
            api(member, '/workflows/' + flow['id'] + '/webhook', expected=403)
            api(owner, '/team/' + member_id, 'PATCH', {'permissions': permissions + ['automations.view', 'automations.manage']})
            reader_flow['name'] = 'QA editado sem expor credenciais'
            api(member, '/workflows/' + flow['id'], 'PUT', reader_flow)
            preserved_flow = api(owner, '/workflows/' + flow['id'])
            check('Saving a redacted workflow preserves its protected integration credentials',
                  all(secret in json.dumps(preserved_flow) for secret in
                      ['private-url-qa', 'private-header-qa', 'private-body-qa']))
            altered_flow = json.loads(json.dumps(reader_flow))
            altered_flow['graph']['nodes'][0]['headers'] = {'Authorization': 'Bearer forbidden'}
            api(member, '/workflows/' + flow['id'], 'PUT', altered_flow, expected=403)
            check('Workflow editing cannot overwrite integration credentials without the specific capability')
            api(owner, '/team/' + member_id, 'PATCH', {'permissions': permissions})

            # A label alone must never imply elevated privileges.
            label_invite, label_credential, _ = invite(owner, sink, 'label@example.test', ['leads.view'], 'administrador')
            label_user = accept(other, label_credential, secrets.token_urlsafe(24))
            api(other, '/channels', 'POST', {'name': 'Sem autorização'}, expected=403)
            api(other, '/team', expected=403)
            check('The administrator function label cannot bypass an unchecked capability', label_user['jobRole'] == 'administrador')

            # A delegated manager cannot grant a capability they do not currently possess.
            delegated = ['team.manage', 'team.view', 'leads.view', 'inbox.view']
            api(owner, '/team/' + member_id, 'PATCH', {'permissions': delegated, 'jobRole': 'regional'})
            api(member, '/team/invitations', 'POST', {'name': 'Elevação', 'email': 'elevation@example.test',
                'jobRole': 'administrador', 'permissions': ['team.manage', 'ai.manage']}, expected=403)
            api(member, '/team/' + member_id, 'PATCH', {'permissions': delegated + ['ai.manage']}, expected=403)
            check('Delegated managers cannot elevate their own account or invitation recipients')
            api(member, '/leads/' + str(own['id']), 'POST', {'body': 'Permissão removida'}, expected=403)
            check('Removing reply capability takes effect on an already open authenticated session')
            delegated_token = None
            if not args.api_only:
                member_page = member.pages[0]
                member_page.evaluate("window.dispatchEvent(new Event('focus'))")
                expect(member_page.locator('#nav-ai')).not_to_be_visible()
                expect(member_page.locator('#nav-dashboard')).not_to_be_visible()
                check('An open panel refreshes its current capabilities and hides newly forbidden navigation')
                member_page.locator('#nav-team').click()
                expect(member_page.locator('#team-workspace')).to_be_visible()
                member_page.get_by_role('button', name='Convidar pessoa', exact=True).click()
                delegated_dialog = member_page.locator('dialog.tc-member-dialog[open]')
                delegated_dialog.locator('input[name=name]').fill('Convite do regional')
                delegated_dialog.locator('input[name=email]').fill('regional-invite@example.test')
                delegated_dialog.locator('select[name=jobRole]').select_option('atendente')
                expect(delegated_dialog.locator('input[value="ai.manage"]')).to_be_disabled()
                expect(delegated_dialog.locator('input[value="inbox.reply"]')).to_be_disabled()
                check('Delegated managers see nondelegable permissions locked in the checkbox editor')
                start = len(sink.messages)
                delegated_submit = delegated_dialog.get_by_role('button', name='Enviar convite', exact=True)
                expect(delegated_submit).to_be_enabled()
                delegated_submit.click()
                expect(delegated_dialog).not_to_be_visible()
                delegated_token, _ = invitation_from_mail(sink, 'regional-invite@example.test', start)
                check('A delegated manager can invite without access to SMTP configuration or credentials')
            else:
                _, delegated_token, _ = invite(member, sink, 'regional-invite@example.test', ['leads.view', 'inbox.view'])
            api(owner, '/team/' + member_id, 'PATCH', {'permissions': permissions, 'jobRole': 'sdr'})
            api(anonymous, '/invitations/accept', 'POST', {**delegated_token, 'password': secrets.token_urlsafe(24)}, expected=410)
            check('Acceptance revalidates the inviter after their delegation authority is removed')

            # Existing identities join another company without changing their password.
            workspace = api(owner, '/accounts', 'POST', {'name': 'QA Empresa B'}, expected=201)['workspace']['id']
            api(owner, '/accounts/switch', 'POST', {'workspaceId': workspace})
            check('Invitation lists and mail settings are isolated between companies',
                  not api(owner, '/team/invitations')['invitations'] and not api(owner, '/mail/settings').get('configured'))
            tenant_link = 'https://empresa-b.example.test'
            api(owner, '/workflow-settings', 'PUT', {'webhookBaseUrl': tenant_link})
            api(anonymous, '/auth/status', headers={**forwarded, 'Host': urlparse(tenant_link).netloc}, expected=403)
            api(anonymous, '/auth/status', headers=forwarded)
            check('A second company can set its link without widening the server origin policy')
            api(owner, '/team/invitations/' + invitation['id'], 'DELETE', expected=404)
            api(owner, '/mail/settings', 'PUT', {'host': '127.0.0.1', 'port': sink.server_address[1], 'secure': False,
                'fromName': 'Follow Leadz QA', 'fromEmail': 'crm@example.test', 'publicBaseUrl': PUBLIC, 'clearAuthentication': True})
            _, existing_credential, _ = invite(owner, sink, email, permissions, 'closer')
            existing = api(anonymous, '/invitations/inspect', 'POST', existing_credential)
            check('A known email is recognized as an existing identity', existing['existingUser'])
            api(anonymous, '/invitations/accept', 'POST', {**existing_credential, 'password': secrets.token_urlsafe(24)}, expected=401)
            existing_user = accept(anonymous, existing_credential, password)
            check('Existing users must authenticate with their current password to join another company',
                  existing_user['id'] == member_id and existing_user['workspaceId'] == workspace)
            api(other, '/auth/login', 'POST', {'email': email, 'password': password})
            check('Accepting an invitation preserves the existing identity password')
            api(owner, '/accounts/switch', 'POST', {'workspaceId': 'default'})
            check('Company B membership does not expose company A leads', not api(anonymous, '/board')['leads'])

            # Resending rotates, revoking cancels, and clock expiry is checked on every request.
            retry, old_credential, _ = invite(owner, sink, 'resend@example.test', ['leads.view'])
            start = len(sink.messages)
            api(owner, '/team/invitations/' + retry['id'] + '/resend', 'POST', {})
            new_credential, _ = invitation_from_mail(sink, 'resend@example.test', start)
            api(member, '/invitations/inspect', 'POST', old_credential, expected=410)
            api(member, '/invitations/inspect', 'POST', new_credential)
            check('Resending rotates the personal token and invalidates the old email link')
            api(owner, '/team/invitations/' + retry['id'], 'DELETE')
            api(member, '/invitations/inspect', 'POST', new_credential, expected=410)
            check('Cancelling an invitation immediately invalidates its acceptance link')
            expired, expired_credential, _ = invite(owner, sink, 'expiry@example.test', ['leads.view'])
            with closing(sqlite3.connect(directory / 'data' / 'auth.sqlite')) as database, database:
                database.execute('UPDATE auth_invitations SET expires_at=? WHERE id=?', (1, expired['id']))
            api(member, '/invitations/inspect', 'POST', expired_credential, expected=410)
            check('Expired invitations cannot be inspected or accepted')

            sink.reject = True
            failed = api(owner, '/team/invitations', 'POST', {'name': 'Falha SMTP', 'email': 'failure@example.test',
                'jobRole': 'atendente', 'permissions': ['leads.view']}, expected=(201, 502))
            rows = api(owner, '/team/invitations')['invitations']
            failed_invitation = next(row for row in rows if row['email'] == 'failure@example.test')
            check('SMTP rejection remains an explicit failed delivery without a false sent confirmation',
                  failed_invitation['deliveryStatus'] == 'failed' and failed_invitation.get('deliveryError'))
            sink.reject = False
            start = len(sink.messages)
            api(owner, '/team/invitations/' + failed_invitation['id'] + '/resend', 'POST', {})
            invitation_from_mail(sink, 'failure@example.test', start)
            check('An honest delivery failure can be retried after SMTP recovers')

            api(owner, '/team/' + member_id, 'PATCH', {'active': False})
            api(member, '/board', expected=401)
            api(member, '/auth/me', expected=401)
            check('Removing company access invalidates an existing session immediately')
            api(anonymous, '/board')
            check('Removing access from one company preserves the same identity in another company')
            if not args.api_only:
                page = owner.new_page()
                page.on('pageerror', lambda error: page_errors.append(str(error)))
                page.goto(BASE, wait_until='networkidle')
                page.locator('#nav-team').click()
                expect(page.locator('#team-workspace')).to_be_visible()
                expect(page.locator('#team-workspace')).to_contain_text('Convites')
                check('The dedicated team workspace renders people, pending invitations and access management')
                page.get_by_role('button', name='Convidar pessoa', exact=True).click()
                dialog = page.locator('dialog.tc-member-dialog[open]')
                expect(dialog).to_be_visible()
                check('The invitation form requires name, email and function without assigning a password',
                      dialog.locator('input[name=name]').get_attribute('required') is not None
                      and dialog.locator('input[name=email]').get_attribute('required') is not None
                      and dialog.locator('select[name=jobRole]').get_attribute('required') is not None
                      and dialog.locator('input[type=password]').count() == 0)
                dialog.locator('input[name=name]').fill('Pessoa pelo painel')
                dialog.locator('input[name=email]').fill('uiinvite@example.test')
                dialog.locator('select[name=jobRole]').select_option('sdr')
                expect(dialog.locator('input[type=checkbox][value="inbox.reply"]')).to_be_checked()
                check('Choosing a function applies its suggested capability preset',
                      dialog.locator('input[type=checkbox][value]').count() == len(catalog['catalog']))
                dialog.locator('input[type=checkbox][value="inbox.reply"]').uncheck()
                if args.screenshots:
                    args.screenshots.mkdir(parents=True, exist_ok=True)
                    page.screenshot(path=str(args.screenshots / 'team-invite-desktop.png'), full_page=True)
                page.set_viewport_size({'width': 390, 'height': 844})
                check('Team management has no horizontal document overflow on mobile',
                      page.locator('body').evaluate('(element) => element.scrollWidth <= innerWidth'))
                if args.screenshots:
                    page.screenshot(path=str(args.screenshots / 'team-invite-mobile.png'), full_page=True)
                start = len(sink.messages)
                submit = dialog.get_by_role('button', name='Enviar convite', exact=True)
                expect(submit).to_be_enabled()
                submit.click()
                expect(dialog).not_to_be_visible()
                invitation_from_mail(sink, 'uiinvite@example.test', start)
                ui_invitation = next(row for row in api(owner, '/team/invitations')['invitations']
                                     if row['email'] == 'uiinvite@example.test')
                check('A customized checkbox selection survives the complete UI-to-SMTP invitation flow',
                      ui_invitation['jobRole'] == 'sdr' and 'inbox.reply' not in ui_invitation['permissions']
                      and ui_invitation['deliveryStatus'] == 'sent')
                page.get_by_role('button', name='Convidar pessoa', exact=True).click()
                failed_dialog = page.locator('dialog.tc-member-dialog[open]')
                failed_dialog.locator('input[name=name]').fill('Falha de envio pelo painel')
                failed_dialog.locator('input[name=email]').fill('ui-failure@example.test')
                sink.reject = True
                failed_submit = failed_dialog.get_by_role('button', name='Enviar convite', exact=True)
                expect(failed_submit).to_be_enabled()
                failed_submit.click()
                expect(failed_dialog.get_by_role('button', name='Convite registrado', exact=True)).to_be_disabled()
                expect(failed_dialog.locator('.tc-feedback')).to_be_visible()
                ui_failed = next(row for row in api(owner, '/team/invitations')['invitations']
                                 if row['email'] == 'ui-failure@example.test')
                check('SMTP failure stays visible in the invitation form and is never shown as a sent email',
                      ui_failed['deliveryStatus'] == 'failed')
                sink.reject = False
                team_only = owner.new_page()
                team_only.on('pageerror', lambda error: page_errors.append(str(error)))
                invitation_reads = []

                def team_without_invitations(route):
                    response = route.fetch()
                    route.fulfill(response=response, json={**response.json(), 'invitationsAvailable': False})

                def unexpected_invitation_read(route):
                    invitation_reads.append(route.request.method)
                    route.fulfill(status=409, json={'error': 'Convites indisponíveis.'})

                team_only.route('**/api/team', team_without_invitations)
                team_only.route('**/api/team/invitations', unexpected_invitation_read)
                team_only.goto(BASE, wait_until='networkidle')
                team_only.locator('#nav-team').click()
                expect(team_only.get_by_role('button', name='Editar acesso').first).to_be_visible()
                expect(team_only.get_by_role('button', name='Convidar pessoa', exact=True)).to_have_count(0)
                expect(team_only.get_by_role('tab', name=re.compile('Convites'))).to_have_count(0)
                team_only.get_by_role('button', name='Editar acesso').first.click()
                expect(team_only.locator('dialog.tc-member-dialog[open]')).to_be_visible()
                check('The team editor loads when invitation management is unavailable', not invitation_reads)
                team_only.close()
            check('No browser JavaScript runtime errors occurred', not page_errors)
            print(json.dumps({'passed': len(checks), 'pageErrors': page_errors}, ensure_ascii=False))
            browser.close()
    except Exception as error:
        print('FAILED: ' + scrub(error), flush=True)
        raise SystemExit(1)
    finally:
        server.terminate()
        try:
            server.wait(timeout=8)
        except subprocess.TimeoutExpired:
            server.kill()
            server.wait(timeout=5)
        log.close()
        sink.shutdown()
        sink.server_close()
