#!/usr/bin/env python3
"""Exercise privileged access through the real HTTPS server with a Chromium CTAP2 fixture."""

import argparse
import base64
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing, contextmanager
from hashlib import sha256
from hmac import digest as hmac_digest
from http.client import HTTPConnection, HTTPSConnection, RemoteDisconnected
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import os
import json
from pathlib import Path
import re
import secrets
import shutil
import socket
import sqlite3
import ssl
import subprocess
from tempfile import TemporaryDirectory
import threading
import time
from traceback import extract_tb
from urllib.parse import parse_qs, urlencode, urlsplit, urlunsplit
from uuid import UUID, uuid4

from playwright.sync_api import Error as BrowserError, expect, sync_playwright
from ad_conversion_relay_fixture import conversion_relay
from smtp_fixture import SmtpSink
from publication_validation_fixture import calendar_validation_receiver, workflow_validation_receiver
from oauth_validation_fixture import oauth_validation_provider


ROOT = Path(__file__).resolve().parents[2]
OWNER = 'mfa-owner@example.test'
MEMBER = 'mfa-member@example.test'
SESSION = 'follow_leadz_session'
PENDING = 'follow_leadz_mfa'


def spare_port():
    with socket.socket() as server:
        server.bind(('127.0.0.1', 0))
        return server.getsockname()[1]


@contextmanager
def tls_fixture(directory, backend, hostname='localhost'):
    openssl = shutil.which('openssl')
    if not openssl and os.name == 'nt' and (git := shutil.which('git')):
        candidate = Path(git).parent.parent / 'usr/bin/openssl.exe'
        if candidate.is_file():
            openssl = str(candidate)
    if not openssl:
        raise RuntimeError('Instale OpenSSL para gerar o certificado descartável do teste.')
    key, cert = directory / 'test-key.pem', directory / 'test-cert.pem'
    subprocess.run([openssl, 'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-subj', '/CN=' + hostname,
                    '-addext', 'subjectAltName=DNS:' + hostname, '-days', '1', '-keyout', str(key), '-out', str(cert)],
                   stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=True)
    public = subprocess.check_output([openssl, 'x509', '-in', str(cert), '-pubkey', '-noout'])
    spki = subprocess.run([openssl, 'pkey', '-pubin', '-outform', 'DER'], input=public, stdout=subprocess.PIPE, check=True).stdout
    pin = base64.b64encode(sha256(spki).digest()).decode()
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    context.load_cert_chain(cert, key)

    class Proxy(BaseHTTPRequestHandler):
        def log_message(self, *_):
            pass

        def do_GET(self):
            if self.path == '/fixture-origin':
                self.send_response(200)
                self.send_header('Content-Type', 'text/html')
                self.end_headers()
                self.wfile.write(b'<!doctype html><title>Origem de teste</title>')
                return
            self.forward()

        def do_POST(self):
            self.forward()

        def do_PUT(self):
            self.forward()

        def do_PATCH(self):
            self.forward()

        def do_DELETE(self):
            self.forward()

        def forward(self):
            body = self.rfile.read(int(self.headers.get('Content-Length', '0')))
            allowed = ('Host', 'Cookie', 'Origin', 'Content-Type', 'Idempotency-Key', 'X-User-Id', 'X-Workspace-Id',
                       'X-Crm-Event-Timestamp', 'X-Crm-Event-Signature')
            headers = {key: self.headers[key] for key in allowed if key in self.headers}
            headers['X-Forwarded-Proto'] = 'https'
            conn = HTTPConnection('127.0.0.1', backend, timeout=20)
            try:
                conn.request(self.command, self.path, body=body, headers=headers)
                response = conn.getresponse()
                self.send_response(response.status)
                for name, value in response.getheaders():
                    if name.lower() not in ('connection', 'transfer-encoding', 'keep-alive'):
                        self.send_header(name, value)
                self.end_headers()
                if response.getheader('Content-Type', '').startswith('text/event-stream'):
                    while line := response.readline():
                        self.wfile.write(line)
                        self.wfile.flush()
                else:
                    self.wfile.write(response.read())
            except (ConnectionError, TimeoutError, ssl.SSLEOFError):
                pass
            finally:
                conn.close()

    proxy = ThreadingHTTPServer(('127.0.0.1', 0), Proxy)
    proxy.socket = context.wrap_socket(proxy.socket, server_side=True)
    thread = threading.Thread(target=proxy.serve_forever, daemon=True)
    thread.start()
    try:
        yield f'https://{hostname}:{proxy.server_port}', pin, cert.read_text(encoding='ascii')
    finally:
        proxy.shutdown()
        proxy.server_close()
        thread.join()


@contextmanager
def crm(directory, backend, origin, *, setup=False, postgres=False, relay=None, outbound=False, ads_currency=None,
        ads_relay=None, imap_profile=None, oauth_provider=None, whatsapp_fixture=None, calendar_profile=None, workflow_profile=None, mailbox_smtp=None, workflow_input_profile=None, workflow_inbox_profile=None, owner_totp=None):
    system_keys = ('PATH', 'SYSTEMROOT', 'WINDIR', 'TEMP', 'TMP', 'TMPDIR', 'LANG', 'LC_ALL', 'TZ')
    env = {key: os.environ[key] for key in system_keys if key in os.environ}
    env.update({'CRM_OWNER_EMAIL': OWNER, 'PORT': str(backend), 'DATA_DIR': str(directory),
           'CRM_BIND_ADDRESS': '127.0.0.1', 'CRM_PUBLIC_ORIGIN': origin, 'CRM_REQUIRE_PRIVILEGED_MFA': '1',
           'WHATSAPP_ENABLED': '0'})
    if postgres:
        env.update({'CRM_REQUIRE_POSTGRES': '1', 'CRM_DEMO_POSTGRES': '1'})
    else:
        env['CRM_LEGACY_SQLITE_CHARACTERIZATION'] = '1'
    if owner_totp:
        env['CRM_OWNER_TOTP_FILE'] = str(owner_totp)
    if ads_currency:
        env['CRM_DEMO_AD_CONVERSION_CURRENCY'] = ads_currency
    if ads_relay:
        ads_port, ads_ca = ads_relay
        env.update({'CRM_DEMO_AD_CONVERSION_RELAY_PORT': str(ads_port), 'CRM_DEMO_AD_CONVERSION_RELAY_CERT': str(ads_ca)})
    if imap_profile:
        env['CRM_DEMO_IMAP_VALIDATION_FILE'] = str(imap_profile)
    if mailbox_smtp:
        env['CRM_DEMO_MAILBOX_SMTP_VALIDATION_FILE'] = str(mailbox_smtp)
    if oauth_provider:
        oauth_port, oauth_ca = oauth_provider
        env.update({'CRM_DEMO_OAUTH_VALIDATION_PORT': str(oauth_port), 'CRM_DEMO_OAUTH_VALIDATION_CERT': str(oauth_ca)})
    if relay:
        port, certificate = relay
        env.update({'CRM_DEMO_INVITATION_CAPTURE': '1', 'CRM_DEMO_INVITATION_SMTP_PORT': str(port),
                    'NODE_EXTRA_CA_CERTS': str(certificate)})
        if outbound:
            env['CRM_DEMO_OUTBOUND_SMTP_PORT'] = str(port)
    if calendar_profile:
        env['CRM_DEMO_CALENDAR_VALIDATION_FILE'] = str(calendar_profile)
    if workflow_profile:
        env['CRM_DEMO_WORKFLOW_VALIDATION_FILE'] = str(workflow_profile)
    if workflow_input_profile:
        env['CRM_DEMO_WORKFLOW_INPUT_FILE'] = str(workflow_input_profile)
    if workflow_inbox_profile:
        env['CRM_DEMO_WORKFLOW_INBOX_FILE'] = str(workflow_inbox_profile)
    if whatsapp_fixture:
        env['CRM_TEST_WHATSAPP_WORKSPACE'] = whatsapp_fixture
    with TemporaryDirectory(prefix='crm-mfa-log-') as temp:
        log = Path(temp) / 'startup.log'
        with log.open('wb') as output:
            preload = ['--import', './tests/fixtures/postgres-whatsapp-browser-port.mjs'] if whatsapp_fixture else []
            process = subprocess.Popen(['node', *preload, 'src/server.js'], cwd=ROOT, env=env, stdout=output, stderr=output)
        try:
            for _ in range(150):
                lines = log.read_text(encoding='utf-8', errors='replace')
                link_file = directory / 'setup-private' / 'first-access.txt'
                link = link_file.read_text(encoding='utf-8').strip() if link_file.is_file() else ''
                if not link:
                    match = re.search(r'^https://localhost:\d+/login#setup=[A-Za-z0-9_-]+$', lines, re.MULTILINE)
                    if match:
                        link = match.group()
                if process.poll() is not None:
                    raise RuntimeError('O servidor do teste MFA não iniciou.')
                if 'Follow Leadz CRM em ' in lines and (not setup or link.startswith(origin + '/login#setup=')):
                    break
                time.sleep(.1)
            else:
                raise RuntimeError('O servidor do teste MFA demorou para iniciar.')
            yield link, env
        finally:
            if process.poll() is None:
                process.terminate()
                try:
                    process.wait(timeout=10)
                except subprocess.TimeoutExpired:
                    process.kill()
                    process.wait()


def virtual_device(cdp):
    result = cdp.send('WebAuthn.addVirtualAuthenticator', {'options': {
        'protocol': 'ctap2', 'transport': 'internal', 'hasResidentKey': True, 'hasUserVerification': True,
        'isUserVerified': True, 'automaticPresenceSimulation': True
    }})
    return result['authenticatorId']


def browser_session(browser, origins):
    ctx = browser.new_context(viewport={'width': 1440, 'height': 900}, service_workers='block')
    ctx.route('**/*', lambda route: route.continue_() if any(route.request.url.startswith(origin + '/') for origin in origins) else route.abort())
    page = ctx.new_page()
    page.set_default_timeout(15000)
    cdp = ctx.new_cdp_session(page)
    cdp.send('WebAuthn.enable')
    return ctx, page, cdp, virtual_device(cdp)


def wait_for_browser_export(page, name):
    ready = page.evaluate("""async name => {
        const deadline = performance.now() + 8000;
        while (typeof window[name] !== 'function' && performance.now() < deadline) {
            await new Promise(resolve => setTimeout(resolve, 50));
        }
        return typeof window[name] === 'function';
    }""", name)
    assert ready, f'O contrato do navegador {name} ficou indisponivel.'


def api(context, origin, path, expected=200, *, data=None, method=None, request_origin=None, command_id=None):
    headers = {'Origin': request_origin or origin}
    if command_id:
        headers['Idempotency-Key'] = command_id
    response = context.request.fetch(origin + '/api' + path, method=method or ('POST' if data is not None else 'GET'),
                                     data=data, headers=headers, max_redirects=0,
                                     ignore_https_errors=True, timeout=15000)
    assert response.status == expected, (path, response.status, expected)
    return response.json()


def login_form(page, email, password, *, setup=False):
    page.locator('#access-email').fill(email)
    page.locator('#access-password').fill(password)
    if setup:
        page.locator('#confirm-password').fill(password)
    page.locator('#access-submit').press('Enter')


def native_assertion(page, challenge, *, user_verification='required'):
    return page.evaluate('''async ({ challenge, userVerification }) => {
      const publicKey = PublicKeyCredential.parseRequestOptionsFromJSON({ ...challenge.publicKey, userVerification });
      return (await navigator.credentials.get({ publicKey })).toJSON();
    }''', {'challenge': challenge, 'userVerification': user_verification})


def cookie_names(ctx, origin):
    return {cookie['name'] for cookie in ctx.cookies(origin)}


@contextmanager
def invitation_relay(directory):
    certificate = directory / 'smtp-certificate.pem'
    key = directory / 'smtp-key.pem'
    subprocess.run(['openssl', 'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
                    '-keyout', str(key), '-out', str(certificate), '-subj', '/CN=localhost',
                    '-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1'],
                   check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    key.chmod(0o600)
    certificate.chmod(0o600)
    tls = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    tls.load_cert_chain(certificate, key)
    with SmtpSink(tls) as sink:
        worker = threading.Thread(target=sink.serve_forever, daemon=True)
        worker.start()
        try:
            yield sink, certificate
        finally:
            sink.shutdown()
            worker.join()


def smtp_message(sink, address, expected_from='noreply@crm.example.test'):
    deadline = time.monotonic() + 5
    while time.monotonic() < deadline:
        with sink.lock:
            message = next((item for item in reversed(sink.messages) if str(item['To']) == address), None)
        if message is not None:
            assert message['From'].addresses[0].addr_spec == expected_from
            assert len(message.get_all('To')) == 1 and message['Bcc'] is None
            return message
        time.sleep(.025)
    raise AssertionError('O relay privado não capturou o e-mail esperado.')


def smtp_invitation_payload(sink, origin, address):
    message = smtp_message(sink, address)
    assert str(message['Subject']).startswith('[CRM] Seu convite')
    logo = next(part for part in message.walk() if part.get_content_type() == 'image/png')
    assert logo['Content-ID'] == '<followleadz-crm-invitation@followleadz.com.br>'
    assert logo.get_content_disposition() == 'inline'
    assert logo.get_payload(decode=True) == (ROOT / 'web/brand/crm-logo-preview.png').read_bytes()
    html = message.get_body(preferencelist=('html',)).get_content()
    assert 'cid:followleadz-crm-invitation@followleadz.com.br' in html
    assert 'Aceitar convite e criar senha' in html
    link = re.search(re.escape(origin) + r'/invite/(default|[a-f0-9-]{36})#token=([a-zA-Z0-9_-]{43})',
                     message.get_body(preferencelist=('plain',)).get_content())
    assert link is not None, 'O MIME sintético deve conter a origem e o token limitado ao fragmento.'
    return link.group(), {'workspaceId': link.group(1), 'token': link.group(2)}


def check_postgres_outbound_email(origin, directory, backend, owner, page):
    address = 'lead-saida@example.test'
    send_path = '/email/messages/send'

    def wait_for_delivery(sink, subject):
        deadline = time.monotonic() + 5
        while time.monotonic() < deadline:
            with sink.lock:
                item = next((item for item in sink.messages if str(item['Subject']) == '[CRM] ' + subject), None)
            if item is not None:
                return item
            time.sleep(.025)
        raise AssertionError('O relay privado não capturou a tentativa de saída.')

    def status(message, expected):
        deadline = time.monotonic() + 8
        while time.monotonic() < deadline:
            latest = api(owner, origin, '/email/messages/' + message['id'] + criteria)['message']
            if latest['status'] == expected:
                return latest
            time.sleep(.05)
        raise AssertionError(('Estado de saída divergente', latest['status'], expected))

    with TemporaryDirectory(prefix='crm-outbound-') as temp, invitation_relay(Path(temp)) as (sink, ca):
        settings = dict(postgres=True, relay=(sink.server_address[1], ca), outbound=True)
        with crm(directory, backend, origin, **settings):
            workspace = api(owner, origin, '/accounts', 201, data={'name': 'Validação de saída SMTP'})['workspace']['id']
            api(owner, origin, '/accounts/switch', data={'workspaceId': workspace})
            record = api(owner, origin, '/contact-tools', data={'rows': [{'nome': 'Lead SMTP de saída', 'email': address}]})['results'][0]
            assert record.get('status') == 'criado', record.get('erro')
            lead = next(item for item in api(owner, origin, '/workspace-context')['leads'] if item['email'] == address)
            mailbox = next(item for item in api(owner, origin, '/email/accounts')['accounts'] if item.get('syntheticOutbound'))
            criteria = '?accountId=' + mailbox['id']
            data = {'accountId': mailbox['id'], 'leadId': lead['id'], 'to': address, 'text': 'email_outbound_prova_cifrada'}
            payload = {**data, 'subject': 'Saída com confirmação simultânea'}
            command_id = str(uuid4())
            api(owner, origin, send_path, 400, data=payload)
            api(owner, origin, send_path, 400, data={**payload, 'to': 'fora@example.com'}, command_id=command_id)
            api(owner, origin, send_path, 404, data={**payload, 'to': 'outro@example.test'}, command_id=command_id)
            blocked = api(owner, origin, '/demo/inbound', 201, data={
                'address': 'lead-saida-bloqueada', 'name': 'Lead com opt-out de validação', 'body': 'SAIR'})['id']
            blocked_address = 'lead-saida-bloqueada@example.test'
            api(owner, origin, '/leads/' + str(blocked), data={'profile': {'email': blocked_address}}, method='PATCH')
            api(owner, origin, send_path, 409, data={**payload, 'leadId': blocked, 'to': blocked_address}, command_id=str(uuid4()))
            assert not sink.messages
            gate = threading.Event()
            sink.ack_gate = gate
            try:
                queued = api(owner, origin, send_path, 202, data=payload, command_id=command_id)['message']
                assert queued['status'] == 'queued'
                mime = wait_for_delivery(sink, payload['subject'])
                replay = api(owner, origin, send_path, data=payload, command_id=command_id)['message']
                assert replay['status'] == 'sending' and replay['id'] == queued['id'] and mime['Message-ID'] == replay['messageId']
                assert str(mime['To']) == address and mime['From'].addresses[0].addr_spec == 'crm@crm.example.test'
                assert mime['Bcc'] is None
                api(owner, origin, send_path, 409, data={**payload, 'text': 'Outro comando'}, command_id=command_id)
                changed = {**data, 'subject': 'Saída bloqueada antes da reserva'}
                stopped = api(owner, origin, send_path, 202, data=changed, command_id=str(uuid4()))['message']
                assert stopped['status'] == 'queued'
                api(owner, origin, '/leads/' + str(lead['id']), method='PATCH', data={'profile': {'email': blocked_address}})
                assert len(sink.messages) == 1
            finally:
                sink.ack_gate = None
                gate.set()
            accepted = status(queued, 'accepted')
            status(stopped, 'blocked')
            api(owner, origin, '/leads/' + str(lead['id']), method='PATCH', data={'profile': {'email': address}})

            sink.drop_ack = True
            lost = {**data, 'subject': 'Saída com confirmação perdida'}
            lost_command = str(uuid4())
            result = api(owner, origin, send_path, 202, data=lost, command_id=lost_command)['message']
            status(result, 'uncertain')
            assert api(owner, origin, send_path, data=lost, command_id=lost_command)['message']['id'] == result['id']
            sink.drop_ack = False

            page.set_viewport_size({'width': 1440, 'height': 900})
            page.goto(origin + '/')
            page.evaluate('async () => { await window.crmAccessReady; return window.openEmailCenter(); }')
            page.get_by_role('button', name='Novo e-mail', exact=True).press('Enter')
            page.locator('#email-compose-lead').select_option(str(lead['id']))
            expect(page.locator('#email-compose-to')).to_have_value(address)
            expect(page.get_by_role('button', name='Anexar arquivos')).to_be_hidden()
            page.locator('#email-compose-subject').fill('Saída pelo Chromium')
            page.locator('#email-compose-text').fill(data['text'])
            page.locator('#email-send').press('Enter')
            expect(page.get_by_text('O envio entrou na fila.', exact=True)).to_be_visible()
            expect(page.get_by_role('heading', name='[CRM] Saída pelo Chromium')).to_be_visible()
            expect(page.locator('.em-message-state').get_by_text('Aceito pelo servidor', exact=True)).to_be_visible()
            page.set_viewport_size({'width': 390, 'height': 820})
            page.get_by_role('button', name='Voltar à lista', exact=True).press('Enter')
            page.get_by_role('button', name=re.compile('Saída com confirmação perdida')).press('Enter')
            expect(page.get_by_role('heading', name='[CRM] Saída com confirmação perdida')).to_be_visible()
            expect(page.locator('.em-message-state').get_by_text('Sem confirmação', exact=True)).to_be_visible()

        interrupted = {**data, 'subject': 'Saída interrompida antes da confirmação'}
        interrupted_id = str(uuid4())
        gate = threading.Event()
        sink.ack_gate = gate
        try:
            with crm(directory, backend, origin, **settings) as (_, source_environment):
                in_flight = api(owner, origin, send_path, 202, data=interrupted, command_id=interrupted_id)['message']
                wait_for_delivery(sink, interrupted['subject'])
                status(in_flight, 'sending')
                waiting = {**data, 'subject': 'Saída retomada após reinício'}
                still_queued = api(owner, origin, send_path, 202, data=waiting, command_id=str(uuid4()))['message']
                assert still_queued['status'] == 'queued'
        finally:
            sink.ack_gate = None
            gate.set()
        with TemporaryDirectory(prefix='crm-outbound-restored-') as folder:
            restored = Path(folder)
            config = write_fixture_database_configuration(directory, restored, 'crm_outbound_before_ack')
            print('PostgreSQL: fila de saída pronta para cópia antes da confirmação.', flush=True)
            wait_for_fixture_database(config)
            for count in (2, 0):
                result = subprocess.run(['node', 'src/server.js', '--prepare-restored-auth'], cwd=ROOT,
                                        env={**source_environment, 'DATA_DIR': str(restored)}, capture_output=True, check=True)
                assert json.loads(result.stdout)['outboundHeld'] == count
            with crm(restored, backend, origin, **settings):
                api(owner, origin, '/auth/me', 401)
                time.sleep(2.1)
                assert len(sink.messages) == 4
        with TemporaryDirectory(prefix='crm-outbound-quarantine-') as folder, TemporaryDirectory(prefix='crm-outbound-relay-') as relay_folder:
            isolated = Path(folder)
            config = write_fixture_database_configuration(directory, isolated, 'crm_outbound_corrupt_queue')
            wait_for_fixture_database(config)
            with invitation_relay(Path(relay_folder)) as (isolated_sink, isolated_ca):
                with crm(isolated, backend, origin, postgres=True, relay=(isolated_sink.server_address[1], isolated_ca), outbound=True):
                    assert status(still_queued, 'invalid')['text'] == ''
                    assert not isolated_sink.messages
                    next_item = api(owner, origin, send_path, 202,
                                    data={**data, 'subject': 'Saída depois da quarentena'}, command_id=str(uuid4()))['message']
                    status(next_item, 'accepted')
                    assert len(isolated_sink.messages) == 1
        with crm(directory, backend, origin, postgres=True):
            status(in_flight, 'uncertain')
            status(still_queued, 'queued')
            assert len(sink.messages) == 4
        with crm(directory, backend, origin, **settings):
            status(still_queued, 'accepted')
            assert len(sink.messages) == 5
            summary = api(owner, origin, '/email/messages' + criteria)
            assert summary['total'] == 6
            all_history = api(owner, origin, '/email/messages?leadId=' + str(lead['id']))
            assert all_history['total'] == 6 and [item['id'] for item in all_history['messages']] == [
                item['id'] for item in summary['messages']]
            assert api(owner, origin, '/email/messages/' + accepted['id'] + criteria)['message']['text'] == data['text']
            assert not any(directory.rglob('*.sqlite*'))
            api(owner, origin, '/accounts/switch', data={'workspaceId': 'default'})
            api(owner, origin, '/email/messages/' + accepted['id'] + criteria, 404)
        print('SMTP de saída PostgreSQL: aceite assíncrono, destinatário revalidado e reinício sem repetir tentativa reservada.')


def check_postgres_ad_conversion_intents(origin, directory, backend, owner, page):
    lead_path = '/leads/'
    delivery_path = '/ads-conversions/deliveries?leadId='
    meta_click = 'CTWA_PROVA_INTENCAO_CIFRADA'
    google_click = 'GCLID_PROVA_INTENCAO_CIFRADA'

    def register(label, traffic, value):
        contact = api(owner, origin, '/demo/inbound', 201, data={
            'address': 'conversao-test-' + label, 'name': 'Conversão de validação ' + label, 'body': 'Entrada sintética'})['id']
        path = lead_path + str(contact)
        api(owner, origin, path, data={'traffic': traffic}, method='PATCH', command_id=str(uuid4()))
        api(owner, origin, path, data={'outcome': {'status': 'won', 'value': value}}, method='PATCH')
        history = api(owner, origin, delivery_path + str(contact))
        assert history['dispatchPaused'] is True and len(history['intents']) == 1
        assert meta_click not in json.dumps(history) and google_click not in json.dumps(history)
        return contact, history['intents'][0]

    def wait_state(contact, state):
        deadline = time.monotonic() + 10
        while time.monotonic() < deadline:
            current = api(owner, origin, delivery_path + str(contact))['intents'][0]
            if current['state'] == state:
                return current
            time.sleep(.1)
        raise AssertionError(('Estado da conversão divergiu.', current['state'], state))

    with crm(directory, backend, origin, postgres=True, ads_currency='BRL'):
        workspace = api(owner, origin, '/accounts', 201, data={'name': 'Validação de conversões'})['workspace']['id']
        api(owner, origin, '/accounts/switch', data={'workspaceId': workspace})
        meta, intent = register('meta', {'ctwa_clid': meta_click}, 120.25)
        assert (intent['provider'], intent['state'], intent['currency'], intent['value']) == ('meta', 'queued', 'BRL', 120.25)
        google_id, google = register('google', {'gclid': google_click}, 85)
        assert google['provider'] == 'google' and google['state'] == 'queued'
        _, blocked = register('confusa', {'ctwa_clid': meta_click, 'gclid': google_click}, 99)
        assert blocked['provider'] is None and blocked['state'] == 'blocked' and blocked['reason'] == 'ambiguous-click'
        _, malformed = register('invalida', {'gclid': 'identificador sintético com espaços'}, 10)
        assert malformed['provider'] is None and malformed['state'] == 'blocked' and malformed['reason'] == 'invalid-click'

        meta_path = lead_path + str(meta)
        api(owner, origin, meta_path, data={'traffic': {'gclid': google_click}}, method='PATCH', command_id=str(uuid4()))
        api(owner, origin, meta_path, data={'outcome': {'status': 'open'}}, method='PATCH')
        api(owner, origin, meta_path, data={'outcome': {'status': 'won', 'value': 999}}, method='PATCH')
        assert api(owner, origin, delivery_path + str(meta))['intents'] == [intent]

        page.goto(origin + '/')
        page.evaluate('async id => { await window.crmAccessReady; return window.crmOpenLead(id); }', meta)
        panel = page.locator('#lead-ads-conversions-panel')
        panel.locator('summary').press('Enter')
        expect(panel.get_by_text('Intenções de conversão', exact=True)).to_be_visible()
        expect(panel.get_by_text('Meta Ads', exact=True)).to_be_visible()
        changed, _ = register('reaberta', {'gclid': google_click}, 251)
        api(owner, origin, lead_path + str(changed), data={'outcome': {'status': 'open'}}, method='PATCH')
    print('Conversões PostgreSQL: intenção atômica, Meta CTWA, Google, bloqueio de origem ambígua e escopo da carteira.')

    with TemporaryDirectory(prefix='crm-ads-https-') as temp, invitation_relay(Path(temp)) as (_, certificate):
        key = Path(temp) / 'smtp-key.pem'
        with conversion_relay(certificate, key) as (relay_port, messages, wrong_receipt, allow_receipt):
            settings = dict(postgres=True, ads_currency='BRL', ads_relay=(relay_port, certificate))
            try:
                with crm(directory, backend, origin, **settings):
                    wait_state(meta, 'accepted')
                    wait_state(google_id, 'accepted')
                    assert wait_state(changed, 'blocked')['reason'] == 'authorization-changed'
                    assert len(messages) == 2
                    by_route = {path: (key, body) for path, key, body in messages}
                    meta_key, meta_payload = by_route['/validation/meta/purchase']
                    meta_event = meta_payload['data'][0]
                    assert meta_event['event_id'] == meta_key and meta_event['event_name'] == 'Purchase'
                    assert meta_event['action_source'] == 'business_messaging' and meta_event['messaging_channel'] == 'whatsapp'
                    assert meta_event['user_data'] == {'ctwa_clid': meta_click}
                    assert meta_event['custom_data'] == {'currency': 'BRL', 'value': 120.25, 'order_id': meta_key}
                    google_key, google_payload = by_route['/validation/google/conversions']
                    google_event = google_payload['events'][0]
                    assert google_event['transactionId'] == google_key and google_event['adIdentifiers'] == {'gclid': google_click}
                    assert google_event['conversionValue'] == 85 and google_event['currency'] == 'BRL'
                    wrong_receipt.set()
                    wrong, _ = register('recibo-incorreto', {'ctwa_clid': meta_click}, 78)
                    wait_state(wrong, 'uncertain')
                    wrong_receipt.clear()
                    allow_receipt.clear()
                    interrupted, _ = register('recibo-interrompido', {'gclid': google_click}, 45)
                    deadline = time.monotonic() + 4
                    while len(messages) < 4 and time.monotonic() < deadline:
                        time.sleep(.05)
                    assert len(messages) == 4
                    wait_state(interrupted, 'started')
            finally:
                allow_receipt.set()
            with crm(directory, backend, origin, **settings):
                wait_state(interrupted, 'uncertain')
                wait_state(wrong, 'uncertain')
                wait_state(meta, 'accepted')
                assert len(messages) == 4 and len({event_id for _, event_id, _ in messages}) == 4
                api(owner, origin, '/accounts/switch', data={'workspaceId': 'default'})
                api(owner, origin, delivery_path + str(meta), 404)
    with crm(directory, backend, origin, postgres=True, ads_currency='BRL'):
        api(owner, origin, '/accounts/switch', data={'workspaceId': workspace})
        _, pending = register('copia-pendente', {'gclid': google_click}, 51)
        assert pending['state'] == 'queued'
        api(owner, origin, '/accounts/switch', data={'workspaceId': 'default'})
    print('Conversões PostgreSQL: HTTPS, payloads originais, recibo divergente e reinício sem repetição verificados.')


def check_provisioned_mailbox_send(directory, backend, origin, owner, workspace, imap_profile, sink, ca):
    settings_file = imap_profile.parent / 'private-smtp.json'
    settings_file.write_text(json.dumps({'certificateFile':str(ca),'port':sink.server_address[1]}),encoding='utf-8')
    settings_file.chmod(0o600)
    settings = dict(postgres=True,imap_profile=imap_profile,mailbox_smtp=settings_file)
    subject = 'Envio pela caixa provisionada'
    address = 'provisioned-browser-recipient@example.test'
    recipient_path = '/email/messages/send'
    baseline = len(sink.messages)
    envelope_baseline = sink.mail_from_count

    def wait_status(id, state):
        until = time.monotonic() + 8
        while True:
            observed = api(owner, origin, '/email/messages/' + id + criteria)['message']
            if observed['status'] == state:
                return observed
            assert time.monotonic() < until and observed['status'] in ('queued','sending'), (observed['status'],state)
            time.sleep(.05)

    with crm(directory,backend,origin,**settings), closing(owner.new_page()) as page:
        api(owner,origin,'/accounts/switch',data={'workspaceId':workspace})
        accounts = api(owner,origin,'/email/accounts')['accounts']
        mailbox = next(item for item in accounts if item.get('syntheticInbound'))
        assert mailbox['syntheticOutbound'] and mailbox['syncEnabled']
        criteria = '?accountId=' + mailbox['id']
        contact = api(owner,origin,'/contact-tools',data={'rows':[{'nome':'Contato do SMTP provisionado','email':address}]})['results'][0]
        assert contact['status'] == 'criado'
        lead = contact['id']
        page.set_viewport_size({'width':390,'height':844})
        page.goto(origin+'/',wait_until='commit')
        wait_for_browser_export(page,'openEmailCenter')
        page.evaluate('async () => { await window.crmAccessReady; return window.openEmailCenter(); }')
        page.get_by_role('button',name='Novo e-mail',exact=True).press('Enter')
        page.locator('#email-compose-lead').select_option(str(lead))
        expect(page.locator('#email-compose-to')).to_have_value(address)
        page.locator('#email-compose-subject').fill(subject)
        page.locator('#email-compose-text').fill('PROVISIONED_BROWSER_SYNTHETIC')
        with page.expect_response(lambda r:r.url.endswith('/api'+recipient_path) and r.request.method=='POST') as delivered:
            page.locator('#email-send').press('Enter')
        assert delivered.value.status == 202
        first = delivered.value.json()['message']
        assert first['accountId'] == mailbox['id']
        verified = wait_status(first['id'],'accepted')
        command = delivered.value.request.headers['idempotency-key']
        sent_body = delivered.value.request.post_data_json
        replay = api(owner,origin,recipient_path,data=sent_body,command_id=command)['message']
        assert replay['id'] == verified['id']
        mime = smtp_message(sink,address,expected_from=mailbox['email'])
        assert mime['Subject'] == '[CRM] ' + subject and mime['Message-ID'] == verified['messageId']
        assert mime['From'].addresses[0].addr_spec == mailbox['email'] and mime['Bcc'] is None
        assert api(owner,origin,'/email/messages'+criteria+'&direction=out')['total'] == 1
        assert api(owner,origin,'/email/messages'+criteria)['total'] > 1

        gate = threading.Event()
        sink.starttls_gate = gate
        try:
            blocked = api(owner,origin,recipient_path,202,data={**sent_body,'subject':'Alterado durante STARTTLS'},
                          command_id=str(uuid4()))['message']
            assert sink.starttls_started.wait(5)
            api(owner,origin,'/leads/'+str(lead),data={'profile':{'email':'provisioned-changed@example.test'}},method='PATCH')
        finally:
            sink.starttls_gate = None
            gate.set()
        assert sink.starttls_complete.wait(5)
        wait_status(blocked['id'],'blocked')
        with sink.lock:
            assert len(sink.messages) == baseline+1 and sink.mail_from_count == envelope_baseline+1
        api(owner,origin,'/leads/'+str(lead),data={'profile':{'email':address}},method='PATCH')
        sink.drop_ack = True
        lost_command = str(uuid4())
        lost_body = {**sent_body,'subject':'Confirmação perdida na caixa provisionada'}
        try:
            lost = api(owner,origin,recipient_path,202,data=lost_body,command_id=lost_command)['message']
            wait_status(lost['id'],'uncertain')
        finally:
            sink.drop_ack = False
        old_company = 'default'
        api(owner,origin,'/accounts/switch',data={'workspaceId':old_company})
        api(owner,origin,'/email/messages/'+lost['id']+criteria,404)
        api(owner,origin,recipient_path,404,data=lost_body,command_id=lost_command)
        api(owner,origin,'/accounts/switch',data={'workspaceId':workspace})

    with crm(directory,backend,origin,**settings):
        wait_status(lost['id'],'uncertain')
        assert api(owner,origin,recipient_path,data=lost_body,command_id=lost_command)['message']['id'] == lost['id']
        with sink.lock:
            assert len(sink.messages) == baseline+2 and sink.mail_from_count == envelope_baseline+2
    with crm(directory,backend,origin,**settings), closing(owner.new_page()) as page:
        incoming = api(owner,origin,'/email/messages'+criteria+'&direction=in')['messages']
        original = next(item for item in incoming if item['subject']=='Recepcao de validacao 1')
        contact_address = original['from'][0]['address']
        assert original['leadId'] and original['messageId'] and original['inReplyTo']=='<imap-conversa-anterior@example.test>'
        source = api(owner,origin,'/email/messages/'+original['id']+criteria)['message']
        assert source['canReply'] is True

        forged = {**sent_body,'inReplyTo':original['id'],'subject':'Resposta com contato incompatível'}
        api(owner,origin,recipient_path,404,data=forged,command_id=str(uuid4()))
        page.set_viewport_size({'width':390,'height':844})
        page.goto(origin+'/',wait_until='commit')
        wait_for_browser_export(page,'openEmailCenter')
        page.evaluate('async () => { await window.crmAccessReady; return window.openEmailCenter(); }')
        page.locator('#email-account-filter').select_option(mailbox['id'])
        page.get_by_role('button',name=re.compile('Recepcao de validacao 1')).press('Enter')
        page.get_by_role('button',name='Responder',exact=True).press('Enter')
        expect(page.locator('#email-compose-account')).to_have_value(mailbox['id'])
        expect(page.locator('#email-compose-account')).to_be_disabled()
        expect(page.locator('#email-compose-lead')).to_have_value(str(original['leadId']))
        expect(page.locator('#email-compose-lead')).to_be_disabled()
        expect(page.locator('#email-compose-to')).to_have_value(contact_address)
        page.locator('#email-compose-text').fill('PROVISIONED_BROWSER_SYNTHETIC_REPLY')
        with page.expect_response(lambda r:r.url.endswith('/api'+recipient_path) and r.request.method=='POST') as replied:
            page.locator('#email-send').press('Enter')
        assert replied.value.status == 202
        reply = replied.value.json()['message']
        completed = wait_status(reply['id'],'accepted')
        outgoing = smtp_message(sink,contact_address,expected_from=mailbox['email'])
        assert outgoing['To'].addresses[0].addr_spec == contact_address
        assert outgoing['In-Reply-To'] == original['messageId'] and outgoing['References'] == original['messageId']
        assert completed['inReplyTo'] == original['messageId'] == reply['inReplyTo']
        expect(page.get_by_role('heading',name=original['subject'],exact=True)).to_be_visible()
        assert outgoing['Message-ID'] == completed['messageId']
        assert str(outgoing['Subject']).startswith('[CRM] Re:')
        expect(page.locator('.em-reader').get_by_text('PROVISIONED_BROWSER_SYNTHETIC_REPLY',exact=True)).to_be_visible()
        expect(page.locator('.em-reader').get_by_text('Corpo verificado da mensagem',exact=True)).to_be_visible()
        reply_key = replied.value.request.headers['idempotency-key']
        reply_body = replied.value.request.post_data_json
        assert api(owner,origin,recipient_path,data=reply_body,command_id=reply_key)['message']['id'] == reply['id']
        gate=threading.Event()
        sink.starttls_started.clear()
        sink.starttls_complete.clear()
        sink.starttls_gate=gate
        try:
            revoked=api(owner,origin,recipient_path,202,data={**reply_body,'subject':'Resposta revogada'},command_id=str(uuid4()))['message']
            assert sink.starttls_started.wait(5)
            linked='/leads/'+str(original['leadId'])
            api(owner,origin,linked,data={'profile':{'email':'reply-revoked@example.test'}},method='PATCH')
            withdrawn=api(owner,origin,'/email/messages/'+original['id']+criteria)['message']
            assert 'canReply' not in withdrawn
        finally:
            sink.starttls_gate=None
            gate.set()
        assert sink.starttls_complete.wait(5)
        wait_status(revoked['id'],'blocked')
        page.get_by_role('button',name='Voltar à lista',exact=True).press('Enter')
        page.get_by_role('button',name='Atualizar',exact=True).press('Enter')
        thread = page.get_by_role('button',name=re.compile(re.escape(original['subject'])+'.*Envio bloqueado'))
        expect(thread).to_be_visible()
        thread.press('Enter')
        expect(page.get_by_role('heading',name=original['subject'],exact=True)).to_be_focused()
        expect(page.get_by_role('heading',name='[CRM] Resposta revogada',exact=True)).to_be_visible()
        assert page.evaluate('document.documentElement.scrollWidth <= window.innerWidth')
        api(owner,origin,linked,data={'profile':{'email':contact_address}},method='PATCH')
        api(owner,origin,'/accounts/switch',data={'workspaceId':'default'})
        api(owner,origin,recipient_path,404,data=reply_body,command_id=reply_key)
        target='/leads/'+str(lead)
        api(owner,origin,target,404,method='PATCH',data={'opposition':True})
        api(owner,origin,'/accounts/switch',data={'workspaceId':workspace})
        api(owner,origin,target,400,method='PATCH',data={'opposition':False})
        # The API switch updates browser cookies without waiting for the current page to reload.
        page.goto(origin+'/',wait_until='domcontentloaded')
        expect(page.locator('html[data-access-ready=true]')).to_have_attribute('data-workspace-id',workspace)
        wait_for_browser_export(page,'crmOpenLead')
        page.evaluate('(id) => window.crmOpenLead(id)',lead)
        page.locator('#lead-profile > summary').press('Enter')
        oppose = page.get_by_role('button',name='Registrar oposição',exact=True)
        dialog = page.get_by_role('dialog',name='Registrar oposição')
        oppose.press('Enter')
        expect(dialog.get_by_role('button',name='Cancelar')).to_be_focused()
        page.keyboard.press('Escape')
        expect(dialog).to_be_hidden()
        expect(oppose).to_be_focused()
        assert not api(owner,origin,target)['lead']['optedOut']

        held = []
        patch_url = origin+'/api'+target
        def hold_opposition(route):
            if route.request.method == 'PATCH':
                held.append(route)
            else:
                route.continue_()
        page.route(patch_url,hold_opposition)
        oppose.press('Enter')
        dialog.get_by_role('button',name='Confirmar oposição').press('Enter')
        page.wait_for_function("document.querySelector('#contact-opposition-dialog [type=submit]').disabled")
        deadline = time.monotonic()+5
        while not held and time.monotonic()<deadline:
            page.wait_for_timeout(10)
        assert len(held)==1
        page.evaluate('(id) => window.crmOpenLead(id)',original['leadId'])
        expect(dialog).to_be_hidden()
        with page.expect_response(lambda response: response.url==patch_url and response.request.method=='PATCH'):
            held[0].fulfill(status=200,json={'optedOut':True})
        page.unroute(patch_url)
        page.evaluate('(id) => window.crmOpenLead(id)',lead)
        if not page.locator('#lead-profile').evaluate('(details) => details.open'):
            page.locator('#lead-profile > summary').press('Enter')
        assert not api(owner,origin,target)['lead']['optedOut']
        expect(oppose).to_be_visible()
        page.get_by_text('Registrar origem de uma interação',exact=True).press('Enter')
        source_draft = page.locator('.lead-traffic-form [name=utm_source]')
        source_draft.fill('rascunho-preservado')

        gate = threading.Event()
        sink.starttls_started.clear()
        sink.starttls_complete.clear()
        sink.starttls_gate = gate
        try:
            pending_body = {**sent_body,'subject':'Oposicao durante STARTTLS'}
            pending = api(owner,origin,recipient_path,202,data=pending_body,command_id=str(uuid4()))['message']
            assert sink.starttls_started.wait(5)
            oppose.press('Enter')
            page.keyboard.press('Tab')
            confirm = dialog.get_by_role('button',name='Confirmar oposição')
            expect(confirm).to_be_focused()
            with page.expect_response(lambda r:r.url.endswith('/api'+target) and r.request.method=='PATCH') as opposed:
                page.keyboard.press('Enter')
            assert opposed.value.status == 200 and opposed.value.json()['optedOut']
            expect(dialog).to_be_hidden()
            expect(page.locator('#lead-opposition-status')).to_be_focused()
            expect(source_draft).to_have_value('rascunho-preservado')
            assert api(owner,origin,target,method='PATCH',data={'opposition':True})['optedOut']
        finally:
            sink.starttls_gate = None
            gate.set()
        assert sink.starttls_complete.wait(5)
        wait_status(pending['id'],'blocked')
        assert api(owner,origin,target)['lead']['optedOut']
        api(owner,origin,recipient_path,409,data=sent_body,command_id=str(uuid4()))
        with sink.lock:
            assert len(sink.messages) == baseline+3 and sink.mail_from_count == envelope_baseline+3
        portability_path='/contact-tools?leadId='+str(original['leadId'])
        exported=api(owner,origin,portability_path)['rows'][0]
        items={message['id']:message for message in exported['historico']}
        assert items[original['id']]['direcao']=='in'
        assert items[reply['id']]['direcao']=='out'
        assert items[reply['id']]['assunto'].startswith('[CRM] Re:')
        assert items[reply['id']]['texto']=='PROVISIONED_BROWSER_SYNTHETIC_REPLY'
        assert revoked['id'] not in items
        other_selection=api(owner,origin,'/contact-tools?leadId='+str(lead))['rows'][0]
        assert [item['id'] for item in other_selection['historico'] if item['direcao']=='out']==[first['id']]
        assert reply['id'] not in {item['id'] for item in other_selection['historico']}
    print('Resposta SMTP PostgreSQL: mesma caixa, remetente original, conversa, repetição e isolamento verificados.')
    print('Caixa provisionada PostgreSQL: IMAP, SMTP pinado, revogação após STARTTLS e ACK perdido verificados.')
    return portability_path,exported,lead


def check_postgres_imap_inbox(origin, directory, backend, owner):
    with crm(directory, backend, origin, postgres=True):
        workspace = api(owner, origin, '/accounts', 201, data={'name': 'Validação de recepção IMAP'})['workspace']['id']
        api(owner, origin, '/accounts/switch', data={'workspaceId': workspace})
    with TemporaryDirectory(prefix='crm-imap-browser-') as temporary, invitation_relay(Path(temporary)) as (sink, ca):
        profile = Path(temporary) / 'private-imap.json'
        with subprocess.Popen(['node', 'tests/fixtures/imap-fixture.mjs', '--browser', str(profile), workspace],
                              cwd=ROOT, stdin=subprocess.PIPE, stdout=subprocess.DEVNULL, text=True) as server:
            def wait_for_file(path):
                deadline = time.monotonic() + 4
                while time.monotonic() < deadline:
                    if path.is_file() and server.poll() is None:
                        return
                    time.sleep(.02)
                raise AssertionError('O servidor IMAP de teste não sinalizou o ponto de sincronização.')

            def command(text):
                server.stdin.write(text + '\n')
                server.stdin.flush()

            try:
                wait_for_file(profile)
                with crm(directory, backend, origin, postgres=True, imap_profile=profile,
                         relay=(sink.server_address[1], ca), outbound=True), closing(owner.new_page()) as page:
                    mailbox = next(item for item in api(owner, origin, '/email/accounts')['accounts'] if item.get('syntheticInbound'))
                    assert mailbox['syncEnabled'] and not mailbox['shared']
                    criteria = '?accountId=' + mailbox['id']
                    route = '/email/accounts/' + mailbox['id'] + '/sync'
                    assert api(owner, origin, '/email/messages' + criteria)['total'] == 0
                    page.set_viewport_size({'width': 1440, 'height': 900})
                    page.goto(origin + '/',wait_until='commit')
                    wait_for_browser_export(page,'openEmailCenter')
                    page.evaluate('async () => { await window.crmAccessReady; return window.openEmailCenter(); }')
                    page.locator('#email-account-filter').select_option(mailbox['id'])
                    sync_button = page.get_by_role('button', name='Sincronizar IMAP', exact=True)
                    expect(sync_button).to_be_visible()
                    page.route(origin + '/api' + route,
                               lambda sample: sample.fulfill(status=200, json={'imported': 0, 'remainingBackfill': 1}), times=1)
                    sync_button.press('Enter')
                    expect(page.get_by_text('Ainda há registros a conferir. Use Sincronizar IMAP para continuar.', exact=True)).to_be_visible()
                    expect(sync_button).to_be_enabled()
                    sync_button.press('Enter')
                    expect(page.get_by_text('1 e-mail recebido.', exact=True)).to_be_visible()
                    message = page.get_by_role('button', name=re.compile('Recepcao de validacao 1'))
                    expect(message).to_be_visible()
                    detail_route = re.compile(r'/api/email/messages/[a-f0-9-]{36}(?:[?]|$)')
                    delayed = []
                    page.route(detail_route, lambda route: delayed.append(route))
                    with page.expect_request(detail_route):
                        message.press('Enter')
                    search_box = page.locator('#email-search')
                    search_box.focus()
                    assert len(delayed) == 1
                    delayed[0].continue_()
                    heading = page.get_by_role('heading', name='Recepcao de validacao 1', exact=True)
                    expect(heading).to_be_visible()
                    expect(search_box).to_be_focused()
                    page.unroute(detail_route)
                    message.press('Enter')
                    expect(heading).to_be_focused()
                    expect(page.locator('.em-reader').get_by_text('Corpo verificado da mensagem', exact=True)).to_be_visible()
                    assert page.evaluate('window.crmImapHtmlExecuted !== true')
                    page.keyboard.press('Tab')
                    back = page.get_by_role('button', name='Voltar à lista', exact=True)
                    expect(back).to_be_focused()
                    page.keyboard.press('Tab')
                    expect(page.get_by_role('button', name='Criar lead deste e-mail', exact=True)).to_be_focused()
                    page.keyboard.press('Tab')
                    expect(page.get_by_role('button', name='Vincular lead', exact=True)).to_be_focused()
                    page.keyboard.press('Tab')
                    attachment_link = page.get_by_role('link', name=re.compile('nota.html'))
                    expect(attachment_link).to_be_focused()
                    with page.expect_download() as waiting:
                        page.keyboard.press('Enter')
                    assert waiting.value.path().read_bytes() == b'<h1>Arquivo de validacao</h1>'
                    page.evaluate("document.dispatchEvent(new Event('crm:archived-email-updated'))")
                    expect(attachment_link).to_be_focused()
                    page.route(re.compile(r'/api/email/messages[?]'),
                               lambda route: route.fulfill(status=503, json={'error': 'Consulta temporariamente indisponível.'}), times=1)
                    page.evaluate("document.dispatchEvent(new Event('crm:archived-email-updated'))")
                    retry = page.get_by_role('button', name='Tentar novamente', exact=True)
                    expect(retry).to_be_focused()
                    page.keyboard.press('Enter')
                    expect(message).to_be_visible()
                    message.press('Enter')
                    expect(heading).to_be_focused()
                    page.keyboard.press('Tab')
                    expect(back).to_be_focused()
                    page.keyboard.press('Enter')
                    expect(message).to_be_focused()
                    page.get_by_role('button', name='Novo e-mail', exact=True).press('Enter')
                    send_box = page.locator('#email-compose-account option')
                    expect(send_box).to_have_count(1)
                    expect(send_box).to_contain_text('Caixa de validação')
                    expect(page.get_by_role('button', name='Anexar arquivos')).to_be_hidden()
                    page.get_by_role('button', name='Cancelar', exact=True).press('Enter')
                    listing = api(owner, origin, '/email/messages' + criteria + '&search=recepcao')
                    assert listing['total'] == 1
                    assert api(owner, origin, '/email/messages' + criteria + '&search=outro')['total'] == 0
                    assert api(owner, origin, '/email/messages?unmatched=1&direction=in')['total'] == 1
                    assert api(owner, origin, '/email/messages?direction=out')['total'] == 0
                    message_id = listing['messages'][0]['id']
                    detail_path = '/email/messages/' + message_id + criteria
                    api(owner, origin, '/email/messages' + criteria + '&leadId=incorreto', 400)
                    api(owner, origin, detail_path + '&direction=out', 404)
                    detail = api(owner, origin, detail_path)['message']
                    attachment_path = '/email/attachments/' + detail['attachments'][0]['id']
                    attachment = owner.request.get(origin + '/api' + attachment_path, ignore_https_errors=True)
                    assert attachment.ok and attachment.headers['content-type'] == 'application/octet-stream'
                    assert attachment.headers['content-disposition'].startswith('attachment;')
                    assert attachment.body() == b'<h1>Arquivo de validacao</h1>'
                    assert attachment.headers['cache-control'] == 'no-store'

                    cookie = '; '.join(item['name'] + '=' + item['value'] for item in owner.cookies(origin))
                    parsed = urlsplit(origin)

                    def pending_sync():
                        with closing(HTTPSConnection('127.0.0.1', parsed.port, timeout=10, context=ssl._create_unverified_context())) as conn:
                            conn.request('POST', '/api' + route, '{}',
                                         {'Host': parsed.netloc, 'Origin': origin, 'Content-Type': 'application/json', 'Cookie': cookie})
                            result = conn.getresponse()
                            result.read()
                            return result.status

                    command('stage')
                    with ThreadPoolExecutor(max_workers=1) as runner:
                        pending = runner.submit(pending_sync)
                        try:
                            wait_for_file(Path(str(profile) + '.waiting'))
                            api(owner, origin, '/accounts/switch', data={'workspaceId': 'default'})
                            assert all(not item.get('syntheticInbound') for item in api(owner, origin, '/email/accounts')['accounts'])
                            api(owner, origin, detail_path, 404)
                            api(owner, origin, attachment_path, 404)
                            api(owner, origin, route, 404, data={})
                        finally:
                            command('release')
                        assert pending.result(timeout=12) in (401, 403, 409)
                    api(owner, origin, '/accounts/switch', data={'workspaceId': workspace})
                    assert api(owner, origin, '/email/messages' + criteria)['total'] == 1
                    assert api(owner, origin, route, data={})['imported'] == 3
                    listing = api(owner, origin, '/email/messages' + criteria)
                    assert listing['total'] == 4
                    paginated_ids = []
                    for number in range(1, 5):
                        part = api(owner, origin, '/email/messages' + criteria + f'&page={number}&limit=1')
                        assert (part['total'], part['page'], part['limit'], part['hasMore']) == (4, number, 1, number < 4)
                        assert len(part['messages']) == 1
                        paginated_ids.append(part['messages'][0]['id'])
                    assert paginated_ids == [item['id'] for item in listing['messages']]
                    oversized = next(item for item in listing['messages'] if item.get('importStatus') == 'oversized')
                    oversized_detail = api(owner, origin, '/email/messages/' + oversized['id'] + criteria)['message']
                    assert oversized_detail['remoteSize'] == 1100000 and oversized_detail['attachments'] == []
                    api(owner, origin, '/contact-tools', data={'rows': [
                        {'nome': 'Contato da recepção', 'email': 'cliente@example.test'},
                        {'nome': 'Contato de outro endereço', 'email': 'outro-imap@example.test'}
                    ]})
                    leads = api(owner, origin, '/workspace-context')['leads']
                    contact = next(lead for lead in leads if lead['email'] == 'cliente@example.test')
                    other = next(lead for lead in leads if lead['email'] == 'outro-imap@example.test')
                    link_path = '/email/messages/' + message_id + '/link'
                    message.press('Enter')
                    link_button = page.get_by_role('button', name='Vincular lead', exact=True)
                    expect(link_button).to_be_visible()
                    link_button.press('Enter')
                    link_dialog = page.get_by_role('dialog', name='Vincular ao lead')
                    expect(link_dialog.get_by_role('button', name='Criar lead deste e-mail')).to_be_visible()
                    options = link_dialog.locator('#email-link-lead option')
                    expect(options).to_have_count(2)
                    expect(options.nth(1)).to_have_attribute('value', str(contact['id']))
                    page.keyboard.press('Escape')
                    expect(link_dialog).to_be_hidden()
                    api(owner, origin, link_path, 409, data={'leadId': other['id']}, method='PATCH')
                    cookie = '; '.join(item['name'] + '=' + item['value'] for item in owner.cookies(origin))

                    def link_same_message():
                        with closing(HTTPSConnection('127.0.0.1', parsed.port, timeout=10, context=ssl._create_unverified_context())) as conn:
                            conn.request('PATCH', '/api' + link_path, json.dumps({'leadId': contact['id']}),
                                         {'Host': parsed.netloc, 'Origin': origin, 'Content-Type': 'application/json', 'Cookie': cookie})
                            result = conn.getresponse()
                            return result.status, json.loads(result.read())

                    with ThreadPoolExecutor(max_workers=2) as runner:
                        links = list(runner.map(lambda _: link_same_message(), range(2)))
                    assert links == [(200, {'message': {'id': message_id, 'leadId': contact['id']}})] * 2
                    api(owner, origin, link_path, 409, data={'leadId': other['id']}, method='PATCH')
                    assert api(owner, origin, detail_path)['message']['leadId'] == contact['id']
                    assert api(owner, origin, '/email/messages' + criteria + '&unmatched=1')['total'] == 3
                    lead_filter = '?leadId=' + str(contact['id'])
                    history = api(owner, origin, '/email/messages' + lead_filter)
                    assert [item['id'] for item in history['messages']] == [message_id]
                    portability_path='/contact-tools'+lead_filter
                    due=time.strftime('%Y-%m-%dT%H:%M:%SZ',time.gmtime(time.time()+86400))
                    own_task=api(owner,origin,'/tasks',201,command_id=str(uuid4()),data={
                        'title':'Rever retorno solicitado','description':'Acompanhamento fictício','leadId':contact['id'],'dueAt':due})['task']
                    other_task=api(owner,origin,'/tasks',201,command_id=str(uuid4()),data={
                        'title':'Tarefa de outro contato','leadId':other['id'],'dueAt':due})['task']
                    shared_calendar=api(owner,origin,'/calendars',201,command_id=str(uuid4()),data={
                        'name':'Agenda compartilhada da solicitação','shared':True})['calendar']
                    private_calendar=api(owner,origin,'/calendars',201,command_id=str(uuid4()),data={
                        'name':'Agenda privada da solicitação','shared':False})['calendar']

                    def schedule(calendar,lead,hour,title):
                        return api(owner,origin,'/calendar-events',201,command_id=str(uuid4()),data={
                            'calendarId':calendar['id'],'leadId':lead['id'],'title':title,
                            'start':f'2031-02-01T{hour:02}:00:00Z','end':f'2031-02-01T{hour:02}:30:00Z',
                            'description':'Compromisso fictício','meetingUrl':'https://meet.example.test/private-appointment'
                        })['event']

                    shared_event=schedule(shared_calendar,contact,12,'Compromisso compartilhado')
                    private_event=schedule(private_calendar,contact,13,'Compromisso privado')
                    other_event=schedule(shared_calendar,other,14,'Compromisso de outro contato')
                    portable=api(owner,origin,portability_path)
                    assert portable['includesHistory'] and [row['lead_id'] for row in portable['rows']]==[contact['id']]
                    assert [row['id'] for row in portable['rows'][0]['historico']]==[message_id]
                    portable_message=portable['rows'][0]['historico'][0]
                    assert 'Corpo verificado da mensagem' in portable_message['texto']
                    assert any(part['nome']=='nota.html' for part in portable_message['anexos'])
                    assert portable['rows'][0]['tarefas']==[{
                        'id':own_task['id'],'titulo':own_task['title'],'descricao':own_task['description'],
                        'estado':own_task['status'],'prazo':own_task['dueAt'],'criada_em':own_task['createdAt'],'concluida_em':None}]
                    other_export=api(owner,origin,'/contact-tools?leadId='+str(other['id']))['rows'][0]
                    assert [task['id'] for task in other_export['tarefas']]==[other_task['id']]
                    assert portable['rows'][0]['transcricoes']==[]
                    appointments=portable['rows'][0]['compromissos']
                    assert [event['id'] for event in appointments]==[shared_event['id'],private_event['id']]
                    assert appointments[0]['inicio']==shared_event['start'] and appointments[0]['titulo']==shared_event['title']
                    assert 'private-appointment' not in json.dumps(appointments)
                    assert [event['id'] for event in other_export['compromissos']]==[other_event['id']]
                    general=api(owner,origin,'/contact-tools')['rows']
                    assert all('tarefas' not in row and 'compromissos' not in row for row in general)
                    assert {contact['id'],other['id']}<={row['lead_id'] for row in general}
                    api(owner,origin,portability_path+'&leadId='+str(other['id']),400)
                    api(owner,origin,'/contact-tools?leadId=9007199254740992',400)
                    operator_email='portabilidade@example.test'
                    permissions=['leads.view','dashboard.export','email.view']
                    api(owner,origin,'/team/invitations',201,data={
                        'name':'Operador de portabilidade','email':operator_email,'jobRole':'atendente','permissions':permissions})
                    _,invitation=smtp_invitation_payload(sink,origin,operator_email)
                    password=secrets.token_urlsafe(24)
                    with closing(owner.browser.new_context()) as operator:
                        api(operator,origin,'/invitations/accept',data={**invitation,'password':password})
                        api(operator,origin,portability_path,404)
                        member=next(item for item in api(owner,origin,'/team')['members'] if item['email']==operator_email)
                        api(owner,origin,'/team/'+member['id'],method='PATCH',data={'permissions':permissions+['leads.view_all']})
                        api(operator,origin,'/auth/login',data={'email':operator_email,'password':password,'workspaceId':workspace})
                        private_mailbox=api(operator,origin,portability_path)
                        api(operator,origin,'/leads/'+str(contact['id']),403,method='PATCH',data={'opposition':True})
                        assert [row['lead_id'] for row in private_mailbox['rows']]==[contact['id']]
                        assert private_mailbox['rows'][0]['historico']==[]
                        for number in (1, 2):
                            pagination = f'page={number}&limit=1'
                            api(operator, origin, '/email/messages' + criteria + '&' + pagination, 404)
                            permitted = api(operator, origin, '/email/messages?' + pagination)
                            assert permitted['messages'] == [] and permitted['total'] == 0 and not permitted['hasMore']
                        assert 'tarefas' not in private_mailbox['rows'][0]
                        api(owner,origin,'/team/'+member['id'],method='PATCH',
                            data={'permissions':permissions+['leads.view_all','tasks.view']})
                        api(operator,origin,'/auth/login',data={'email':operator_email,'password':password,'workspaceId':workspace})
                        assert api(operator,origin,portability_path)['rows'][0]['tarefas']==[]
                        assigned=api(owner,origin,'/tasks',201,command_id=str(uuid4()),data={
                            'title':'Tarefa delegada para acompanhamento','leadId':contact['id'],'dueAt':due,'assigneeId':member['id']})['task']
                        assert [task['id'] for task in api(operator,origin,portability_path)['rows'][0]['tarefas']]==[assigned['id']]
                        restricted_export=api(operator,origin,portability_path)['rows'][0]
                        assert 'compromissos' not in restricted_export and 'transcricoes' not in restricted_export
                        api(owner,origin,'/team/'+member['id'],method='PATCH',
                            data={'permissions':permissions+['leads.view_all','tasks.view','calendar.view']})
                        api(operator,origin,'/auth/login',data={'email':operator_email,'password':password,'workspaceId':workspace})
                        assert [event['id'] for event in api(operator,origin,portability_path)['rows'][0]['compromissos']]==[shared_event['id']]
                        api(owner,origin,'/calendars/'+shared_calendar['id'],method='PATCH',command_id=str(uuid4()),
                            data={'version':shared_calendar['version'],'shared':False})
                        assert api(operator,origin,portability_path)['rows'][0]['compromissos']==[]
                    second_id = next(item['id'] for item in listing['messages'] if item['subject'] == 'Recepcao de validacao 2')
                    reused = api(owner, origin, '/email/messages/' + second_id + '/create-lead',
                                 data={'name': 'Contato existente', 'email': 'cliente@example.test'})
                    assert not reused['created'] and reused['lead']['id'] == contact['id']
                    api(owner, origin, '/leads/' + str(other['id']), data={'profile': {'email': 'cliente@example.test'}}, method='PATCH')
                    api(owner, origin, '/email/messages/' + oversized['id'] + '/create-lead', 409,
                        data={'name': 'Contato ambiguo', 'email': 'cliente@example.test'})
                    fresh = next(item for item in listing['messages'] if item['subject'] == 'Recepcao de validacao 4')
                    create_path = '/email/messages/' + fresh['id'] + '/create-lead'
                    api(owner, origin, create_path, 400, data={'name': 'Contato novo', 'email': 'divergente@example.test'})
                    page.goto(origin + '/',wait_until='commit')
                    wait_for_browser_export(page,'openEmailCenter')
                    page.evaluate('async () => { await window.crmAccessReady; return window.openEmailCenter(); }')
                    page.locator('#email-account-filter').select_option(mailbox['id'])
                    new_message = page.get_by_role('button', name=re.compile('Recepcao de validacao 4'))
                    expect(new_message).to_be_visible()
                    new_message.press('Enter')
                    create_contact = page.get_by_role('button', name='Criar lead deste e-mail', exact=True)
                    expect(create_contact).to_be_visible()
                    create_contact.press('Enter')
                    expect(page.locator('#email-create-lead-email')).to_have_value('novo-imap@example.test')
                    page.locator('#email-create-lead-name').fill('Novo contato IMAP')
                    with page.expect_response(lambda response: response.url.endswith('/api' + create_path) and response.request.method == 'POST') as creation:
                        page.locator('#email-create-lead-submit').press('Enter')
                    assert creation.value.status == 201
                    new_contact = creation.value.json()
                    assert new_contact['created'] is True
                    created_id = new_contact['lead']['id']
                    replay = api(owner, origin, create_path, data={'name': 'Novo contato IMAP', 'email': 'novo-imap@example.test'})
                    assert not replay['created'] and replay['lead']['id'] == created_id
                    assert api(owner, origin, '/email/messages/' + fresh['id'] + criteria)['message']['leadId'] == created_id
                    assert [item['id'] for item in api(owner, origin, '/email/messages?leadId=' + str(created_id))['messages']] == [fresh['id']]
                    page.goto(origin + '/',wait_until='commit')
                    wait_for_browser_export(page,'openEmailCenter')
                    page.evaluate("() => { window.crmOpenedLate = false; window.crmOpenLead = () => { window.crmOpenedLate = true; }; }")
                    page.evaluate('async () => { await window.crmAccessReady; return window.openEmailCenter(); }')
                    page.locator('#email-account-filter').select_option(mailbox['id'])
                    pending_message = page.get_by_role('button', name=re.compile('Mensagem grande registrada'))
                    expect(pending_message).to_be_visible()
                    pending_message.press('Enter')
                    pending_create = page.get_by_role('button', name='Criar lead deste e-mail', exact=True)
                    expect(pending_create).to_be_visible()
                    pending_create.press('Enter')
                    pending_path = '/api/email/messages/' + oversized['id'] + '/create-lead'
                    pending_url = origin + pending_path
                    routed = []
                    page.route(pending_url, lambda route: routed.append(route))
                    page.locator('#email-create-lead-form').evaluate('''form => {
                        const submit = form.onsubmit;
                        window.crmClosedSubmitState = 'pending';
                        form.onsubmit = async function (event) {
                            try {
                                await submit.call(this, event);
                                window.crmClosedSubmitState = 'fulfilled';
                            } catch (error) {
                                window.crmClosedSubmitState = 'rejected';
                                throw error;
                            }
                        };
                    }''')
                    with page.expect_request(pending_url):
                        page.locator('#email-create-lead-submit').press('Enter')
                    assert len(routed) == 1
                    page.keyboard.press('Escape')
                    expect(page.locator('#email-create-lead-form')).to_have_count(0)
                    assert not page.evaluate('window.crmOpenedLate')
                    with page.expect_response(pending_url) as late_result:
                        routed[0].fulfill(status=201, json={'created': True, 'lead': {'id': created_id}, 'message': {'id': oversized['id']}})
                    assert late_result.value.status == 201
                    page.wait_for_function("window.crmClosedSubmitState !== 'pending'", polling=50, timeout=5000)
                    assert page.evaluate('window.crmClosedSubmitState') == 'fulfilled'
                    assert page.evaluate('window.crmOpenedLate !== true')
                    page.unroute(pending_url)
                sent_path,with_sent,opposed=check_provisioned_mailbox_send(directory,backend,origin,owner,workspace,profile,sink,ca)
                with crm(directory, backend, origin, postgres=True), closing(owner.new_page()) as page:
                    current = api(owner, origin, '/email/accounts/' + mailbox['id'])['account']
                    assert not current['syncEnabled'] and not current['active']
                    assert api(owner,origin,sent_path)['rows']==[with_sent]
                    assert api(owner,origin,'/leads/'+str(opposed))['lead']['optedOut']
                    assert api(owner, origin, detail_path)['message']['id'] == message_id
                    page.set_viewport_size({'width': 390, 'height': 844})
                    page.emulate_media(reduced_motion='reduce')
                    page.goto(origin + '/',wait_until='commit')
                    wait_for_browser_export(page,'openEmailCenter')
                    page.evaluate('async () => { await window.crmAccessReady; return window.openEmailCenter(); }')
                    page.locator('#email-account-filter').select_option(mailbox['id'])
                    expect(page.get_by_role('button', name='Sincronizar IMAP')).to_be_hidden()
                    page.locator('#email-direction-filter').select_option('in')
                    mobile_message = page.get_by_role('button', name=re.compile('Recepcao de validacao 1'))
                    expect(mobile_message).to_be_visible()
                    mobile_message.press('Enter')
                    expect(page.get_by_role('heading', name='Recepcao de validacao 1')).to_be_focused()
                    open_contact=page.get_by_role('button',name='Abrir lead',exact=True)
                    expect(open_contact).to_be_visible()
                    open_contact.press('Enter')
                    expect(page.locator('#lead-name')).to_have_text(contact['name'])
                    profile_summary=page.locator('#lead-profile > summary')
                    profile_summary.click()
                    expect(page.locator('#lead-profile')).to_have_attribute('open','')
                    download=page.get_by_role('button',name='Baixar dados deste contato',exact=True)
                    expect(download).to_be_visible()
                    with page.expect_download() as downloaded:
                        download.press('Enter')
                    file=downloaded.value
                    assert file.suggested_filename=='contato-'+str(contact['id'])+'.json'
                    exported=json.loads(file.path().read_text(encoding='utf-8'))
                    assert [row['lead_id'] for row in exported]==[contact['id']]
                    assert message_id in {item['id'] for item in exported[0]['historico']}
                    stale_downloads=[]
                    page.on('download',lambda item:stale_downloads.append(item))

                    def hold_contact_export():
                        page.evaluate("""endpoint => {
                          const fetch = window.fetch;
                          window.crmFixtureFetch = fetch;
                          window.fetch = (url,options) => url===endpoint
                            ? new Promise(resolve=>{ window.crmFixtureExport={signal:options.signal,resolve}; })
                            : fetch(url,options);
                        }""",'/api'+portability_path)
                        download.press('Enter')
                        expect(download).to_be_disabled()

                    def verify_cancelled_export():
                        page.evaluate('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))')
                        assert page.evaluate('window.crmFixtureExport.signal.aborted')
                        page.evaluate("""rows => {
                          window.fetch=window.crmFixtureFetch;
                          window.crmFixtureExport.resolve(Response.json({rows}));
                        }""",exported)
                        page.evaluate('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))')
                        assert not stale_downloads

                    hold_contact_export()
                    profile_summary.click()
                    verify_cancelled_export()
                    profile_summary.click()
                    hold_contact_export()
                    page.get_by_role('button',name='Fechar conversa',exact=True).press('Enter')
                    verify_cancelled_export()
                    page.evaluate('id => window.crmOpenLead(id)',contact['id'])
                    if page.locator('#lead-profile').get_attribute('open') is None:
                        profile_summary.click()
                    hold_contact_export()
                    default_name = next(item['name'] for item in api(owner, origin, '/accounts')['workspaces'] if item['id'] == 'default')
                    menu = page.locator('#workspace-menu')
                    page.evaluate("window.openAccountCenter('workspaces')")
                    company = page.locator('#account-center .ac-row').filter(has_text=default_name)
                    switch_company = company.get_by_role('button', name='Acessar conta')
                    expect(switch_company).to_be_visible()
                    switch_url=origin+'/api/accounts/switch'
                    stale_url=origin+'/api/board?check=previous-company'
                    stale_requests,delivered,navigations=[],[],[]
                    page.route(stale_url,lambda route:stale_requests.append(route))
                    page.on('framenavigated',lambda frame:navigations.append(frame.url) if frame==page.main_frame else None)

                    def release_previous_request(switch):
                        verify_cancelled_export()
                        stale_requests[0].fulfill(status=401,json={'code':'authentication_required','error':'Sessão anterior'})
                        delivered.append(True)
                        page.evaluate('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))')
                        switch.continue_()

                    with page.expect_request(stale_url):
                        page.evaluate("() => { void fetch('/api/board?check=previous-company'); }")
                    page.route(switch_url,release_previous_request)
                    with page.expect_response(switch_url) as switched:
                        switch_company.press('Enter')
                    assert delivered==[True]
                    assert switched.value.status==200
                    expect(menu).to_contain_text(default_name)
                    assert api(owner,origin,'/auth/me')['user']['workspaceId']=='default'
                    assert all(urlsplit(url).path!='/login' for url in navigations)
                    page.evaluate('async () => { await window.crmAccessReady; return window.openEmailCenter(); }')
                    expect(page.get_by_role('heading', name='Recepcao de validacao 1')).to_have_count(0)
                    expect(page.get_by_role('link', name=re.compile('nota.html'))).to_have_count(0)
                    api(owner, origin, detail_path, 404)
                    api(owner, origin, portability_path, 404)
            finally:
                server.stdin.close()
    print('IMAP PostgreSQL: teclado, texto, anexo, mudança de empresa durante FETCH e leitura offline verificados.')
    return workspace, detail_path, attachment_path, contact['id'], created_id


def check_postgres_whatsapp_configuration(origin, directory, backend, owner, page, peer, certificate):
    with crm(directory, backend, origin, postgres=True):
        page.set_viewport_size({'width': 390, 'height': 844})
        page.goto(origin + '/')
        page.evaluate("async () => { await window.crmAccessReady; return window.openAccountCenter('channels'); }")
        modal = page.locator('#account-center')
        form = modal.locator('.ac-channel-create')
        form.get_by_role('textbox').fill('WA_DATABASE_SYNTHETIC_ALPHA')
        form.get_by_role('button', name='Adicionar número').press('Enter')
        card = modal.locator('.ac-channel-card').filter(has_text='WA_DATABASE_SYNTHETIC_ALPHA')
        expect(card).to_be_visible()
        status = modal.locator('.ac-feedback')
        expect(status).to_have_text('Canal cadastrado.')
        expect(card.get_by_role('button', name='Renomear')).to_be_focused()
        expect(card.get_by_role('button', name='Conectar', exact=True)).to_have_count(0)
        card.get_by_role('button', name='Pausar canal').press('Enter')
        expect(card.get_by_role('button', name='Retomar canal')).to_be_focused()
        expect(status).to_have_text('Canal pausado.')
        card.get_by_role('button', name='Retomar canal').press('Enter')
        expect(card.get_by_role('button', name='Pausar canal')).to_be_focused()
        expect(status).to_have_text('Canal retomado.')
        card.get_by_role('button', name='Renomear').press('Enter')
        page.get_by_role('textbox', name='Nome do WhatsApp').fill('WA_DATABASE_SYNTHETIC_EDITED')
        page.get_by_role('button', name='Salvar nome').press('Enter')
        card = modal.locator('.ac-channel-card').filter(has_text='WA_DATABASE_SYNTHETIC_EDITED')
        expect(card.get_by_role('button', name='Renomear')).to_be_focused()
        expect(status).to_have_text('Nome atualizado.')
        card.get_by_role('button', name='Renomear').press('Enter')
        rename = page.get_by_role('dialog', name='Como identificar este número?')
        expect(rename.get_by_role('textbox')).to_have_value('WA_DATABASE_SYNTHETIC_EDITED')
        page.evaluate("document.dispatchEvent(new Event('crm:permissions-changed'))")
        expect(rename).to_have_count(0)
        expect(card).to_be_visible()
        alpha = next(item['id'] for item in api(owner, origin, '/channels')['channels'] if item.get('native'))
        form.get_by_role('textbox').fill('WA_DATABASE_SYNTHETIC_ARCHIVE_UI')
        form.get_by_role('button', name='Adicionar número').press('Enter')
        staged_for_archive = modal.locator('.ac-channel-card').filter(has_text='WA_DATABASE_SYNTHETIC_ARCHIVE_UI')
        page.once('dialog', lambda dialog: dialog.accept())
        staged_for_archive.get_by_role('button', name='Arquivar').press('Enter')
        expect(staged_for_archive.get_by_text('Arquivado', exact=True)).to_be_visible()
        expect(form.get_by_role('textbox')).to_be_focused()
        expect(status).to_have_text('Número arquivado.')
        second = str(uuid4())
        beta = '/channels/' + second
        with ThreadPoolExecutor(max_workers=2) as executor:
            # Independent HTTP connections use the same authorized browser session.
            def create():
                from urllib.request import Request, urlopen
                headers = {'Origin': origin, 'Content-Type': 'application/json', 'Idempotency-Key': second,
                           'Cookie': '; '.join(f"{c['name']}={c['value']}" for c in saved_cookies)}
                request = Request(origin + '/api/channels', b'{"name":"WA_DATABASE_SYNTHETIC_BETA"}', headers)
                with urlopen(request, context=trusted, timeout=10) as response:
                    return response.status, json.load(response)['id']

            saved_cookies = owner.cookies(origin)
            trusted = ssl.create_default_context(cadata=certificate)
            first_call = executor.submit(create)
            second_call = executor.submit(create)
            assert first_call.result() == second_call.result() == (201, second)
        api(owner, origin, '/channels', 409, data={'name': 'WA_CONFLICT_SYNTHETIC'}, command_id=second)
        api(owner, origin, beta, data={'name': 'WA_DATABASE_SYNTHETIC_RENAMED', 'isDefault': True}, method='PATCH')
        assert api(owner, origin, '/channel')['channelId'] == second
        api(owner, origin, beta, data={'paused': True}, method='PATCH')
        assert api(owner, origin, '/channels')['defaultChannelId'] == alpha
        api(owner, origin, beta, 409, data={'isDefault': True}, method='PATCH')
        api(owner, origin, beta, data={'paused': False, 'isDefault': True}, method='PATCH')
        api(owner, origin, beta, method='DELETE')
        api(owner, origin, beta, method='DELETE')
        assert api(owner, origin, '/channels')['defaultChannelId'] == alpha
        assert all(item['id'] != second for item in api(owner, origin, '/channels')['channels'])
        assert api(owner, origin, beta)['archived']
        api(owner, origin, '/channels/' + alpha + '/connect', 409, data={})
        api(owner, origin, '/accounts/switch', data={'workspaceId': peer})
        api(owner, origin, beta, 404)
        api(owner, origin, beta, 404, data={'name': 'WA_UNSCOPED_SYNTHETIC'}, method='PATCH')
        api(owner, origin, '/channels', 201, data={'name': 'WA_DATABASE_SYNTHETIC_PEER'}, command_id=second)
        assert api(owner, origin, beta)['name'] == 'WA_DATABASE_SYNTHETIC_PEER'
        api(owner, origin, '/accounts/switch', data={'workspaceId': 'default'})
        assert api(owner, origin, beta)['name'] == 'WA_DATABASE_SYNTHETIC_RENAMED'
    print('WhatsApp PostgreSQL: cadastro, repetição concorrente, padrão, pausa, arquivo e duas empresas verificados.')


def check_postgres_whatsapp_outbox(origin, directory, backend, owner, peer):
    channel_id = '35d9a699-69a4-4542-a222-0d6dc4268c2c'
    channel = '/channels/' + channel_id
    body = 'Mensagem de validação pelo Inbox'
    pending = 'Mensagem de validação sem confirmação'
    contact = {'nome': 'Contato sintético de WhatsApp', 'telefone': '19995550131'}

    def open_conversation(page, lead_id):
        page.goto(origin + '/', wait_until='commit')
        wait_for_browser_export(page, 'crmOpenLead')
        page.evaluate('async id => { await window.crmAccessReady; return window.crmOpenLead(id); }', lead_id)

    def create_contact():
        result = api(owner, origin, '/contact-tools', data={'rows': [contact]})['results'][0]
        assert result.get('status') == 'criado', result.get('erro', 'O contato sint?tico n?o foi criado.')
        return result['id']

    with crm(directory, backend, origin, postgres=True):
        workspace = api(owner, origin, '/accounts', 201, data={'name': 'Envio de WhatsApp de valida??o'})['workspace']['id']
    with crm(directory, backend, origin, postgres=True, whatsapp_fixture=workspace), closing(owner.new_page()) as page:
        api(owner, origin, '/accounts/switch', data={'workspaceId': workspace})
        channel_item = api(owner, origin, '/channels', 201, data={'name': 'WhatsApp de validação'}, command_id=channel_id)
        assert channel_item['id'] == channel_id
        api(owner, origin, channel, data={'isDefault': True}, method='PATCH')
        assert api(owner, origin, channel)['validation'] is True
        lead = create_contact()
        route = f'/leads/{lead}'
        page.set_viewport_size({'width': 390, 'height': 844})
        open_conversation(page, lead)
        expect(page.locator('#reply-channel')).to_have_value(channel_id)
        send = page.get_by_role('button', name='Enviar pelo WhatsApp')
        expect(send).to_be_enabled()
        expect(page.locator('#reply-channel-hint')).to_contain_text('aceita apenas texto na validação')
        for control in ('#attach-file', '#attachment-mode', '#chat-record'):
            expect(page.locator(control)).to_be_disabled()
        unsupported = {'body': 'Mídia de verificação', 'channelId': channel_id, 'upload': {
            'name': 'amostra.pdf', 'mime': 'application/pdf', 'mode': 'document', 'data': 'JVBERi0xLjcK'
        }}
        api(owner, origin, route, 409, data=unsupported, command_id=str(uuid4()))
        assert api(owner, origin, route)['messages'] == []
        page.get_by_role('textbox', name='Resposta').fill(body)
        with page.expect_response(lambda response: response.url.endswith('/api' + route) and response.request.method == 'POST') as sent:
            send.press('Enter')
        assert sent.value.status == 201 and sent.value.json()['externalId'].startswith('validation-')
        replay = api(owner, origin, route, 201, data=sent.value.request.post_data_json,
                     command_id=sent.value.request.headers['idempotency-key'])
        assert replay == sent.value.json()
        history = page.locator('#history')
        expect(history.get_by_text(body, exact=True)).to_have_count(1)
        open_conversation(page, lead)
        expect(history.get_by_text(body, exact=True)).to_have_count(1)
        page.evaluate("() => window.openAccountCenter('channels')")
        card = page.locator(f'#account-center [data-channel-id="{channel_id}"]')
        expect(card.get_by_text('Validação', exact=True)).to_be_visible()
        expect(card.get_by_role('button', name=re.compile('Conectar|Desconectar|Ver conex'))).to_have_count(0)

        command_id = str(uuid4())
        data = {'body': pending, 'channelId': channel_id}
        api(owner, origin, route, 502, data=data, command_id=command_id)
        api(owner, origin, route, 502, data=data, command_id=command_id)
        open_conversation(page, lead)
        expect(history.get_by_text(pending, exact=True)).to_have_count(0)
        api(owner, origin, channel, data={'paused': True}, method='PATCH')
        open_conversation(page, lead)
        expect(page.get_by_role('button', name='Escolha um WhatsApp conectado')).to_be_disabled()
        api(owner, origin, route, 409, data=data, command_id=str(uuid4()))
        api(owner, origin, channel, data={'paused': False}, method='PATCH')
        open_conversation(page, lead)
        expect(page.locator('#reply-channel')).to_have_value(channel_id)
        expect(send).to_be_enabled()
        page.get_by_role('textbox', name='Resposta').fill(body)
        with page.expect_response(lambda response: response.url.endswith('/api' + route) and response.request.method == 'POST') as resumed:
            send.press('Enter')
        assert resumed.value.status == 201 and resumed.value.json()['externalId'] != sent.value.json()['externalId']
        expect(history.get_by_text(body, exact=True)).to_have_count(2)

        api(owner, origin, '/accounts/switch', data={'workspaceId': peer})
        api(owner, origin, '/channels', 201, data={'name': 'Canal isolado de validação'}, command_id=channel_id)
        isolated = api(owner, origin, channel)
        assert isolated['state'] == 'offline' and 'validation' not in isolated
        peer_lead = create_contact()
        api(owner, origin, f'/leads/{peer_lead}', 409, data=data, command_id=str(uuid4()))
        with closing(owner.new_page()) as peer_page:
            open_conversation(peer_page, peer_lead)
            expect(peer_page.locator('#history').get_by_text(body, exact=True)).to_have_count(0)
        api(owner, origin, '/accounts/switch', data={'workspaceId': 'default'})
    print('WhatsApp PostgreSQL: o Inbox confirmou texto com teclado, recarga, pausa, retomada, recusa de mídia e isolamento entre empresas.')


def check_postgres_calendar_validation(origin, directory, backend, owner, peer, crm_certificate):
    resource = 'calendar-validation-resource'
    title = 'Reunião de validação pelo CRM'
    event_path = '/calendar-events'
    with crm(directory, backend, origin, postgres=True):
        workspace = api(owner, origin, '/accounts', 201, data={'name': 'Publicação HTTPS de agenda'})['workspace']['id']
        api(owner, origin, '/accounts/switch', data={'workspaceId': workspace})
        calendar = api(owner, origin, '/calendars', 201, data={'name': 'Agenda HTTPS de validação'},
                       command_id=str(uuid4()))['calendar']
        historical = api(owner, origin, '/calendar-events', 201, command_id=str(uuid4()),
                         data={'calendarId':calendar['id'], 'title':title + ' local',
                               'start':'2031-02-01T12:00:00.000Z', 'end':'2031-02-01T13:00:00.000Z'})['event']
    with calendar_validation_receiver(directory, workspace, resource) as (port, certificate, records, drop_reply, wait_count, controls):
        pause_tls, tls_started, resume_tls, tls_ready, receiver_calls = controls
        profile = directory / 'calendar-validation.json'
        profile.write_text(json.dumps({'calendarId': calendar['id'], 'certificateFile': str(certificate),
                                      'ownerUserId': 'owner', 'port': port, 'resourceId': resource,
                                      'workspaceId': workspace}), encoding='utf-8')
        profile.chmod(0o600)
        with crm(directory, backend, origin, postgres=True, calendar_profile=profile), \
                closing(owner.new_page()) as page:
            api(owner, origin, '/accounts/switch', data={'workspaceId': workspace})
            historical_command = str(uuid4())
            local_event=api(owner, origin, '/calendar-events/' + historical['id'], method='PATCH', command_id=historical_command,
                data={'version':historical['version'], 'title':title + ' local revisada'})['event']
            assert 'publication' not in local_event
            page.set_viewport_size({'width':390,'height':844})
            page.goto(origin + '/', wait_until='domcontentloaded')
            page.evaluate('async () => { await window.crmAccessReady; return window.openCalendarCenter(); }')
            page.get_by_role('button', name='Nova reunião', exact=True).press('Enter')
            panel = page.locator('.ops-event-dialog')
            expect(panel).to_be_visible()
            panel.locator('#event-calendar').select_option(calendar['id'])
            panel.locator('#event-title').fill(title)
            today=page.evaluate("() => new Date().toISOString().slice(0,10)")
            panel.locator('#event-start').fill(today+'T14:00')
            panel.locator('#event-end').fill(today+'T15:00')
            panel.locator('#event-description').fill('PAUTA_PRIVADA_DA_FIXTURE')
            panel.locator('#event-attendees').fill('participante-privado@example.test')
            with page.expect_response(lambda response: response.url.endswith('/api' + event_path)
                                      and response.request.method == 'POST') as submitted:
                panel.get_by_role('button', name='Agendar reunião', exact=True).press('Enter')
            assert submitted.value.status == 201
            event = submitted.value.json()['event']
            assert event['publication'] == {'state':'queued'}
            assert wait_count(1)
            staged = submitted.value.request
            body = staged.post_data.encode('utf-8')
            command_id = staged.headers['idempotency-key']
            cookies = '; '.join(f"{item['name']}={item['value']}" for item in owner.cookies(origin))
            endpoint = urlsplit(origin)
            trusted = ssl.create_default_context(cadata=crm_certificate)

            def replay():
                with closing(HTTPSConnection(endpoint.hostname,endpoint.port,context=trusted,timeout=10)) as client:
                    client.request('POST','/api' + event_path,body,
                                   {'Origin':origin,'Cookie':cookies,'Content-Type':'application/json','Idempotency-Key':command_id})
                    response=client.getresponse()
                    result=json.loads(response.read())
                    assert response.status==201,result.get('error','O replay do compromisso falhou.')
                    return response.status,result['event']['id']

            with ThreadPoolExecutor(max_workers=2) as executor:
                copies=[executor.submit(replay) for _ in range(2)]
                assert [future.result(timeout=12) for future in copies] == [(201,event['id'])]*2
            assert receiver_calls == [command_id] and historical_command not in receiver_calls
            first, reference = records[0]
            assert first['eventId'] == event['id'] and first['revision'] == '1' and first['title'] == title
            assert 'PAUTA_PRIVADA_DA_FIXTURE' not in json.dumps(first) and 'participante-privado' not in json.dumps(first)
            def show_publication(event, name, state, copy):
                route = event_path + '/' + event['id']
                page.wait_for_function('''async ({route,state}) => {
                    const response=await fetch('/api'+route,{cache:'no-store'});
                    return response.ok && (await response.json()).event.publication?.state===state;
                }''', arg={'route':route,'state':state},timeout=12000)
                page.evaluate('() => window.openCalendarCenter()')
                page.locator('.ops-event-row').get_by_role('button',name=name,exact=True).press('Enter')
                dialog=page.get_by_role('dialog',name=name,exact=True)
                section=dialog.get_by_role('region',name='Publicação de agenda')
                expect(section.get_by_role('status')).to_have_text(copy)
                refresh=section.get_by_role('button',name='Atualizar publicação')
                with page.expect_response(lambda response: response.url.endswith('/api'+route)) as updated:
                    refresh.press('Enter')
                assert updated.value.json()['event']['publication']=={'state':state}
                expect(refresh).to_be_focused()
                page.keyboard.press('Escape')
                expect(dialog).to_have_count(0)

            show_publication(event,title,'confirmed','Publicação confirmada na agenda externa.')
            route = event_path + '/' + event['id']
            page.locator('.ops-event-row').get_by_role('button',name=title,exact=True).press('Enter')
            outdated=page.get_by_role('dialog',name=title,exact=True)
            expect(outdated).to_be_visible()
            edit = api(owner, origin, route, data={'version': event['version'], 'title': title + ' editada'},
                       method='PATCH', command_id=str(uuid4()))['event']
            outdated.get_by_role('button',name='Atualizar publicação').press('Enter')
            expect(outdated.get_by_role('region',name='Publicação de agenda').get_by_role('status')).to_have_text(
                'O compromisso mudou. Reabra para conferir a revisão atual.')
            page.keyboard.press('Escape')
            assert wait_count(2)
            api(owner, origin, route, data={'version': edit['version'], 'status': 'cancelled'},
                method='PATCH', command_id=str(uuid4()))
            assert wait_count(3)
            assert [(entry['revision'], entry['status'], entry['previousReference'], remote)
                    for entry, remote in records] == [('1','scheduled',None,reference),
                        ('2','scheduled',reference,reference),('3','cancelled',reference,reference)]
            assert not {'title','start','end','timezone'} & set(records[2][0])

            revoked = str(uuid4())
            pause_tls.set()
            staged_data = {'calendarId':calendar['id'], 'title':title + ' revogada',
                           'start':'2031-02-02T12:00:00.000Z','end':'2031-02-02T13:00:00.000Z'}
            revoked_event = api(owner, origin, event_path, 201, data=staged_data, command_id=revoked)['event']
            try:
                assert tls_started.wait(5), 'O receptor não observou o handshake da publicação.'
                inactive=api(owner,origin,'/calendars/'+calendar['id'],method='PATCH',command_id=str(uuid4()),
                             data={'version':calendar['version'],'active':False})['calendar']
            finally:
                resume_tls.set()
            assert tls_ready.wait(5), "O handshake pinado não terminou."
            revoked_route = event_path + '/' + revoked_event['id']
            deadline = time.monotonic() + 3
            while True:
                status = api(owner, origin, revoked_route)['event']['publication']['state']
                if status == 'cancelled':
                    break
                assert status in ('queued', 'started') and time.monotonic() < deadline, status
                time.sleep(0.05)
            assert revoked not in receiver_calls and not wait_count(4, timeout=0)
            api(owner,origin,'/calendars/'+calendar['id'],method='PATCH',command_id=str(uuid4()),
                data={'version':inactive['version'],'active':True})

            api(owner, origin, '/accounts/switch', data={'workspaceId': peer})
            api(owner, origin, route, 404)
            api(owner, origin, event_path, 404, command_id=str(uuid4()),
                data={'calendarId': calendar['id'], 'title': title, 'start': event['start'], 'end': event['end']})
            api(owner, origin, '/accounts/switch', data={'workspaceId': workspace})

            command = str(uuid4())
            data = {'calendarId': calendar['id'], 'title': title + ' com resposta interrompida',
                    'start': event['start'], 'end': event['end']}
            drop_reply.set()
            unanswered = api(owner, origin, event_path, 201, data=data, command_id=command)['event']
            assert wait_count(4) and records[3][0]['eventId'] == unanswered['id']
            repeated = api(owner, origin, event_path, 201, data=data, command_id=command)['event']
            assert repeated['id'] == unanswered['id']
            page.goto(origin+'/',wait_until='domcontentloaded')
            page.evaluate('async () => { await window.crmAccessReady; return window.openCalendarCenter(); }')
            show_publication(unanswered,data['title'],'uncertain','Confira o compromisso na agenda externa antes de tentar novamente.')
            revised_title=data['title'] + ' revisada'
            revised=api(owner,origin,event_path+'/'+unanswered['id'],method='PATCH',command_id=str(uuid4()),
                data={'version':unanswered['version'],'title':revised_title})['event']
            assert revised['publication']=={'state':'uncertain'}
            show_publication(revised,revised_title,'uncertain','Confira o compromisso na agenda externa antes de tentar novamente.')
        with crm(directory, backend, origin, postgres=True, calendar_profile=profile):
            assert api(owner, origin, event_path + '/' + unanswered['id'])['event']['id'] == unanswered['id']
            assert not wait_count(5, timeout=3)
            assert len(receiver_calls)==4 and receiver_calls.count(command)==1 and revoked not in receiver_calls
            api(owner, origin, '/accounts/switch', data={'workspaceId': 'default'})
    print('Agenda PostgreSQL: criação por teclado, revisões HTTPS, dados mínimos e resposta incerta verificados.')


def check_postgres_oauth_validation(origin, directory, backend, owner, peer, crm_certificate):
    authorize = '/integration-oauth/authorize'
    finalize = '/integration-oauth/finalize'
    data = {'provider': 'google', 'service': 'calendar'}
    with oauth_validation_provider(directory, origin) as (port, certificate, exchanges, handshake_controls, calendar_controls):
        calendar_requests, pause_calendar, received_calendar, resume_calendar, invalid_calendar = calendar_controls
        trusted = ssl.create_default_context(cafile=certificate)
        with crm(directory, backend, origin, postgres=True, oauth_provider=(port, certificate)), \
                closing(owner.new_page()) as page:
            def start():
                issued = api(owner, origin, authorize, data=data)
                assert set(issued) == {'url'}
                destination = urlsplit(issued['url'])
                assert destination.hostname == '127.0.0.1' and destination.port == port and destination.scheme == 'https'
                assert 'code_verifier' not in destination.query
                with closing(HTTPSConnection('127.0.0.1', port, context=trusted, timeout=5)) as client:
                    client.request('GET', destination.path + '?' + destination.query)
                    returned = client.getresponse()
                    assert returned.status == 302
                    callback = returned.getheader('Location')
                    returned.read()
                assert callback.startswith(origin + '/oauth/callback/google?')
                return callback

            callback = start()
            parts = urlsplit(callback)
            altered = parse_qs(parts.query)
            altered['iss'] = ['https://different.oauth.example.test']
            foreign = urlunsplit(parts._replace(query=urlencode(altered, doseq=True)))
            refused = owner.request.get(foreign, max_redirects=0, ignore_https_errors=True)
            assert refused.status == 400 and not refused.headers.get('location')
            duplicated = owner.request.get(callback + '&iss=duplicate', max_redirects=0, ignore_https_errors=True)
            assert duplicated.status == 400
            malformed = owner.request.get(callback + '?&iss=duplicate', max_redirects=0, ignore_https_errors=True)
            assert malformed.status == 400
            staged = owner.request.get(callback, max_redirects=0, ignore_https_errors=True)
            assert staged.status == 303 and staged.headers['location'].startswith('/oauth-complete#ticket=')
            page.goto(origin + staged.headers['location'], wait_until='domcontentloaded')
            expect(page.locator('#oauth-result')).to_have_text('O emissor de teste confirmou a autorização da agenda.')
            assert page.url == origin + '/oauth-complete' and exchanges == [True]
            listing = api(owner, origin, '/integration-oauth')
            assert listing['validation'] and len(listing['accounts']) == 1
            account = listing['accounts'][0]
            assert set(account) == {'id', 'provider', 'services', 'validation', 'status', 'expiresAt'}
            assert account['status'] == 'authorized' and account['services'] == ['calendar']
            assert 'OAUTH_SYNTHETIC_CALENDAR_ACCOUNT' not in json.dumps(listing)
            page.goto(origin + '/', wait_until='domcontentloaded')
            wait_for_browser_export(page, 'openIntegrationConnectCenter')
            page.evaluate('() => window.openIntegrationConnectCenter()')
            validation_card = page.locator(f'[data-account-id="{account["id"]}"]')
            assert 'Autorização de validação disponível' in validation_card.inner_text()
            catalog_path = '/integration-oauth/accounts/' + account['id'] + '/resources?service=calendar'
            consult = validation_card.get_by_role('button', name='Consultar agendas', exact=True)
            expect(consult).to_be_visible()
            with page.expect_response(lambda response: response.url.endswith(catalog_path)) as calendar_response:
                consult.press('Enter')
            assert calendar_response.value.status == 200
            catalogs = calendar_response.value.json()
            assert catalogs == {'validation': True, 'resources': [
                {'id': 'crm-validation-calendar', 'name': 'Agenda de validação', 'timezone': 'America/Sao_Paulo', 'writable': False}]}
            dialog = page.get_by_role('dialog', name='Agendas autorizadas')
            expect(dialog.get_by_text('Agenda de validação', exact=True)).to_be_visible()
            expect(dialog.get_by_role('button', name='Ativar recursos selecionados')).to_have_count(0)
            page.keyboard.press('Escape')
            expect(dialog).to_have_count(0)
            assert calendar_requests == [True]
            api(owner, origin, catalog_path.replace('calendar','email'), 400)
            unknown = catalog_path.replace(account['id'], str(uuid4()))
            api(owner, origin, unknown, 404)
            invalid_calendar.set()
            api(owner, origin, catalog_path, 502)
            assert calendar_requests == [True, True]
            replay = owner.request.get(callback, max_redirects=0, ignore_https_errors=True)
            assert replay.status == 410

            second = owner.request.get(start(), max_redirects=0, ignore_https_errors=True)
            assert second.status == 303 and second.headers.get('cache-control') == 'no-store'
            location = second.headers['location']
            assert location.startswith('/oauth-complete#ticket=') and 'code=' not in location
            ticket = parse_qs(urlsplit(location).fragment)['ticket'][0]
            api(owner, origin, '/accounts/switch', data={'workspaceId': peer})
            api(owner, origin, finalize, 410, data={'ticket': ticket})
            assert api(owner, origin, '/integration-oauth')['accounts'] == []
            api(owner, origin, catalog_path, 404)
            assert calendar_requests == [True, True]
            assert exchanges == [True]
            api(owner, origin, '/accounts/switch', data={'workspaceId': 'default'})

            third = owner.request.get(start(), max_redirects=0, ignore_https_errors=True)
            assert third.status == 303
            delayed_ticket = parse_qs(urlsplit(third.headers['location']).fragment)['ticket'][0]
            endpoint = urlsplit(origin)
            gateway_ca = ssl.create_default_context(cadata=crm_certificate)
            cookies = '; '.join(f"{item['name']}={item['value']}" for item in owner.cookies(origin))

            def delayed_exchange(delayed_ticket, cookies):
                try:
                    with closing(HTTPSConnection(endpoint.hostname, endpoint.port, context=gateway_ca, timeout=10)) as client:
                        client.request('POST', '/api' + finalize, json.dumps({'ticket': delayed_ticket}),
                                       {'Origin': origin, 'Cookie': cookies, 'Content-Type': 'application/json'})
                        response = client.getresponse()
                        response.read()
                        return response.status
                except RemoteDisconnected:
                    return None

            pause, handshaking, resume, drop_reply, pause_reply, reply_waiting, resume_reply = handshake_controls
            pause.set()
            with ThreadPoolExecutor(max_workers=1) as executor:
                finishing = executor.submit(delayed_exchange, delayed_ticket, cookies)
                try:
                    assert handshaking.wait(5), 'O CRM não abriu o transporte do emissor.'
                    api(owner, origin, '/accounts/switch', data={'workspaceId': peer})
                finally:
                    resume.set()
                assert finishing.result(timeout=10) in (401, 403, None)
            assert exchanges == [True]
            api(owner, origin, '/accounts/switch', data={'workspaceId': 'default'})
            fourth = owner.request.get(start(), max_redirects=0, ignore_https_errors=True)
            assert fourth.status == 303
            lost = parse_qs(urlsplit(fourth.headers['location']).fragment)['ticket'][0]
            drop_reply.set()
            api(owner, origin, finalize, 502, data={'ticket': lost})
            api(owner, origin, finalize, 410, data={'ticket': lost})
            assert exchanges == [True, True]
            last = owner.request.get(start(), max_redirects=0, ignore_https_errors=True)
            assert last.status == 303
            accepted = parse_qs(urlsplit(last.headers['location']).fragment)['ticket'][0]
            current_cookies = '; '.join(f"{item['name']}={item['value']}" for item in owner.cookies(origin))
            pause_reply.set()
            with ThreadPoolExecutor(max_workers=1) as executor:
                finishing = executor.submit(delayed_exchange, accepted, current_cookies)
                try:
                    assert reply_waiting.wait(5), 'O emissor não confirmou o recebimento.'
                    api(owner, origin, '/accounts/switch', data={'workspaceId': peer})
                finally:
                    resume_reply.set()
                assert finishing.result(timeout=10) == 401
            assert exchanges == [True, True, True]
            api(owner, origin, '/integration-oauth')
            api(owner, origin, '/accounts/switch', data={'workspaceId': 'default'})
            api(owner, origin, finalize, 410, data={'ticket': accepted})
            assert api(owner, origin, '/integration-oauth')['accounts'] == [account]

            def read_delayed_catalog(cookies):
                try:
                    with closing(HTTPSConnection(endpoint.hostname, endpoint.port, context=gateway_ca, timeout=10)) as client:
                        client.request('GET', '/api' + catalog_path, headers={'Cookie': cookies})
                        response = client.getresponse()
                        response.read()
                        return response.status
                except RemoteDisconnected:
                    return None

            def capture_cookies():
                return '; '.join(f"{item['name']}={item['value']}" for item in owner.cookies(origin))

            handshaking.clear()
            resume.clear()
            pause.set()
            with ThreadPoolExecutor(max_workers=1) as executor:
                request = executor.submit(read_delayed_catalog, capture_cookies())
                try:
                    assert handshaking.wait(5)
                    api(owner, origin, '/accounts/switch', data={'workspaceId': peer})
                finally:
                    resume.set()
                assert request.result(timeout=10) in (401, None)
            assert calendar_requests == [True, True]
            api(owner, origin, '/accounts/switch', data={'workspaceId': 'default'})
            pause_calendar.set()
            with ThreadPoolExecutor(max_workers=1) as executor:
                request = executor.submit(read_delayed_catalog, capture_cookies())
                try:
                    assert received_calendar.wait(5)
                    api(owner, origin, '/accounts/switch', data={'workspaceId': peer})
                finally:
                    resume_calendar.set()
                assert request.result(timeout=10) in (401, None)
            assert calendar_requests == [True, True, True]
            api(owner, origin, '/accounts/switch', data={'workspaceId': 'default'})

        with crm(directory, backend, origin, postgres=True, oauth_provider=(port, certificate)):
            opened = api(owner, origin, '/integration-oauth')
            assert opened['accounts'] == [account]
            assert api(owner, origin, catalog_path) == catalogs
        with TemporaryDirectory(prefix='crm-alternate-oauth-') as alternate_directory:
            with oauth_validation_provider(alternate_directory, origin) as (alternate_port, alternate_ca, _, _, alternate_controls):
                with crm(directory, backend, origin, postgres=True, oauth_provider=(alternate_port, alternate_ca)):
                    assert api(owner, origin, '/integration-oauth')['accounts'][0]['status'] == 'reauthorization_required'
                    api(owner, origin, catalog_path, 404)
                    assert alternate_controls[0] == []
        with crm(directory, backend, origin, postgres=True):
            api(owner, origin, authorize, 409, data=data)
        print('OAuth PostgreSQL: a concessao cifrada reapareceu depois de reiniciar.')


def check_postgres_workflow_https(origin, directory, backend, owner, peer):
    name = 'Sinal HTTPS de validação'
    with crm(directory, backend, origin, postgres=True):
        workspace = api(owner, origin, '/accounts', 201, data={'name': 'Publicação HTTPS de automação'})['workspace']['id']
        api(owner, origin, '/accounts/switch', data={'workspaceId': workspace})
        lead_ids = [api(owner, origin, '/demo/inbound', 201, data={'address': 'validation-workflow-'+str(index),
            'name': 'Contato sintético '+str(index), 'body': 'SYNTHETIC_WORKFLOW_REQUEST_PRIVATE'})['id'] for index in range(3)]
        graph = {'start': 'send', 'nodes': [{'id': 'send', 'type': 'http', 'method': 'POST',
            'url': 'https://workflow-validation.example.org/event', 'headers': {},
            'body': '{"signal":"qualification.validation"}', 'next': 'finish'}, {'id': 'finish', 'type': 'stop'}]}
        workflow = api(owner, origin, '/workflows', 201, command_id=str(uuid4()), data={'name': name,
            'trigger': {'type': 'manual'}, 'graph': graph})['flow']
        assert 'validationHttp' not in workflow
    draft_path = '/workflows/' + workflow['id']
    route = draft_path + '/run'

    def body(lead):
        return {'leadId': lead, 'version': workflow['version']}

    def read_state(lead, expected, command):
        query = urlencode(body(lead) | {'publication': '1'})
        deadline = time.monotonic() + 5
        while True:
            receipt = api(owner, origin, route + '?' + query)['receipt']
            if receipt == {'commandId': command, 'publicationState': expected}:
                return
            assert receipt and receipt['publicationState'] in ('queued', 'started') and time.monotonic() < deadline, receipt
            time.sleep(0.05)

    def open_studio(page):
        page.set_viewport_size({'width': 390, 'height': 844})
        page.goto(origin+'/', wait_until='commit')
        wait_for_browser_export(page, 'openWorkflowStudio')
        page.evaluate('async () => { await window.crmAccessReady; return window.openWorkflowStudio(); }')
        page.get_by_role('button', name='Rascunhos', exact=True).click()
        page.get_by_role('button', name=name, exact=True).press('Enter')
        page.locator('.wf-trigger-title').press('Enter')

    with workflow_validation_receiver(directory, workspace) as (port, certificate, records, drop_reply, wait_count, controls):
        pause_tls, tls_started, resume_tls, tls_ready, calls = controls
        profile = directory / 'workflow-validation.json'
        profile.write_text(json.dumps({'actorId': 'owner', 'certificateFile': str(certificate), 'port': port,
                                      'workflowId': workflow['id'], 'workspaceId': workspace}), encoding='utf-8')
        profile.chmod(0o600)
        with crm(directory, backend, origin, postgres=True, workflow_profile=profile), closing(owner.new_page()) as page:
            assert api(owner, origin, draft_path + '?drafts=1')['flow']['validationHttp'] is True
            open_studio(page)
            choose = page.get_by_label('Conversa de demonstração')
            choose.select_option(str(lead_ids[0]))
            publish = page.get_by_role('button', name='Publicar sinal de validação', exact=True)
            expect(publish).to_have_attribute('aria-disabled', 'false')
            with page.expect_response(lambda r: r.url.endswith('/api' + route) and r.request.method == 'POST') as admitted:
                publish.press('Enter')
            assert admitted.value.status == 202
            receipt = admitted.value.json()
            assert receipt['publicationPending'] is True
            command = receipt['commandId']
            scope = json.dumps(['workflow-validation',workspace,'owner',workflow['id'],workflow['version'],str(lead_ids[0])],
                               separators=(',',':'))
            assert command == str(UUID(hex=sha256(scope.encode()).hexdigest()[:32]))
            assert api(owner, origin, route, 202, data=body(lead_ids[0]), command_id=command) == receipt
            assert wait_count(1)
            read_state(lead_ids[0], 'confirmed', command)
            refresh = page.get_by_role('button', name='Atualizar publicação', exact=True)
            refresh.press('Enter')
            state = page.locator('.wf-inspector').get_by_role('status')
            expect(state).to_have_text('O receptor confirmou a publicação.')
            expect(refresh).to_be_focused()

            drop_reply.set()
            choose.select_option(str(lead_ids[1]))
            expect(publish).to_have_attribute('aria-disabled', 'false')
            with page.expect_response(lambda r: r.url.endswith('/api' + route) and r.request.method == 'POST') as second:
                publish.press('Enter')
            lost = second.value.json()['commandId']
            assert second.value.status == 202 and wait_count(2)
            read_state(lead_ids[1], 'uncertain', lost)
            refresh.press('Enter')
            expect(state).to_have_text('O receptor pode ter recebido o sinal. A confirmação está pendente.')
            expect(refresh).to_be_focused()

            reopened_posts = []
            with closing(owner.new_page()) as reopened:
                reopened.on('request',lambda r: reopened_posts.append(r.method) if r.url.endswith('/api'+route) and r.method=='POST' else None)
                open_studio(reopened)
                reopened.get_by_label('Conversa de demonstração').select_option(str(lead_ids[1]))
                expect(reopened.locator('.wf-inspector').get_by_role('status')).to_have_text(
                    'O receptor pode ter recebido o sinal. A confirmação está pendente.')
                expect(reopened.get_by_role('button',name='Atualizar publicação')).to_be_visible()
            assert not reopened_posts and not wait_count(3,timeout=0.5)

            api(owner, origin, '/accounts/switch', data={'workspaceId': peer})
            peer_lead = api(owner, origin, '/demo/inbound', 201, data={'address': 'peer-workflow-verification',
                'name': 'Contato de outra empresa', 'body': 'Entrada sintética'})['id']
            assert api(owner, origin, route+'?'+urlencode(body(peer_lead)|{'publication':'1'})) == {'receipt':None}
            api(owner, origin, route, 404, data=body(peer_lead), command_id=command)
            api(owner, origin, '/accounts/switch', data={'workspaceId': workspace})

            revoked = str(uuid4())
            pause_tls.set()
            api(owner, origin, route, 202, data=body(lead_ids[2]), command_id=revoked)
            try:
                assert tls_started.wait(5)
                api(owner, origin, draft_path, data={'name': name+' revisado', 'version': workflow['version']},
                    command_id=str(uuid4()), method='PUT')
            finally:
                resume_tls.set()
            assert tls_ready.wait(5)
            read_state(lead_ids[2], 'cancelled', revoked)

        with crm(directory, backend, origin, postgres=True, workflow_profile=profile):
            read_state(lead_ids[1], 'uncertain', lost)
            assert api(owner, origin, route, 202, data=body(lead_ids[1]), command_id=lost)['commandId'] == lost
            assert not wait_count(3, timeout=2)
            assert calls == [command,lost] and [row['id'] for row,_ in records] == [command,lost]
            api(owner, origin, '/accounts/switch', data={'workspaceId': 'default'})
    print('Automação HTTPS PostgreSQL: sinal mínimo, recibo, incerteza, revogação e teclado verificados.')


def submit_workflow_input(endpoint,tls,path,body,key,scope,timestamp=None,signed_body=None):
    timestamp = str(int(time.time()*1000)) if timestamp is None else timestamp
    bound = ['crm-workflow-input-v1', scope['connectionId'], scope['workspaceId'], scope['workflowId'],
             scope['actorId'], scope['version'], scope['leadId'], timestamp]
    signed = json.dumps(bound,separators=(',', ':')).encode() + b'\n' + (body if signed_body is None else signed_body)
    credentials = {'Content-Type':'application/json','X-Crm-Event-Timestamp':timestamp,
                   'X-Crm-Event-Signature':hmac_digest(key, signed, 'sha256').hex()}
    with closing(HTTPSConnection(endpoint.hostname,endpoint.port,context=tls,timeout=8)) as provider:
        provider.request('POST',path,body=body,headers=credentials)
        response = provider.getresponse()
        return response.status, response.read()


def check_postgres_workflow_input(browser, origin, directory, backend, owner, certificate, peer):
    marker = 'SYNTHETIC_WORKFLOW_INPUT_PERSISTED'
    secret = secrets.token_bytes(32)
    connection_id = str(uuid4())
    event_id = str(uuid4())
    payload = json.dumps({'eventId': event_id}, separators=(',', ':')).encode()
    tls = ssl.create_default_context(cadata=certificate)
    endpoint = urlsplit(origin)
    path = '/workflow-events/' + connection_id
    recipient_mail = 'workflow-actor@example.test'
    recipient_password=secrets.token_urlsafe(24)
    with TemporaryDirectory(prefix='crm-workflow-actor-') as temporary, invitation_relay(Path(temporary)) as (sink, ca):
        with crm(directory, backend, origin, postgres=True, relay=(sink.server_address[1],ca)):
            workspace = api(owner, origin, '/accounts', 201, data={'name':'Gatilho HTTPS local'})['workspace']['id']
            api(owner, origin, '/accounts/switch', data={'workspaceId':workspace})
            api(owner, origin, '/team/invitations', 201, data={
                'email':recipient_mail, 'name':'Ator do gatilho', 'jobRole':'atendente','permissions':['inbox.view']})
            _, invitation = smtp_invitation_payload(sink,origin,recipient_mail)
            with closing(browser.new_context()) as recipient:
                api(recipient,origin,'/invitations/accept',data={**invitation,'password':recipient_password})
            delegated = next(member for member in api(owner, origin, '/team')['members'] if member['email']==recipient_mail)
    with crm(directory, backend, origin, postgres=True):
        lead = api(owner, origin, '/demo/inbound', 201,
                   data={'address':'input-workflow-example','name':'Contato do gatilho','body':'Entrada sintética'})['id']
        graph = {'start':'message','nodes':[{'id':'message','type':'message','body':marker,'next':'finish'},
                                           {'id':'finish','type':'stop'}]}
        flow = api(owner, origin, '/workflows', 201, command_id=str(uuid4()),
                   data={'name':'Entrada HTTPS','trigger':{'type':'webhook'},'graph':graph})['flow']
    profile = directory / 'validation-workflow-input.json'
    config = {'actorId':'owner', 'connectionId':connection_id, 'leadId':lead, 'secret':secret.hex(),
              'version':flow['version'], 'workflowId':flow['id'], 'workspaceId':workspace}

    def save_profile():
        descriptor = os.open(profile, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(descriptor, 'w', encoding='utf-8') as private_profile:
            json.dump(config, private_profile)

    def deliver(body=payload, *, sent_to=path, timestamp=None, key=secret, scope=config, signed_body=None):
        return submit_workflow_input(endpoint,tls,sent_to,body,key,scope,timestamp,signed_body)

    def matching_messages():
        items = api(owner, origin, '/leads/'+str(lead))['messages']
        return [item for item in items if item.get('body') == marker]

    save_profile()
    draft_path = '/workflows/'+flow['id']
    with crm(directory, backend, origin, postgres=True, workflow_input_profile=profile):
        assert not matching_messages()
        body2 = json.dumps({'eventId':str(uuid4())},separators=(',', ':')).encode()
        assert deliver(body2,signed_body=payload)[0] == 404
        assert deliver(timestamp=str(int(time.time()*1000)-360_000))[0] == 404
        assert deliver(sent_to=path+'?unexpected=1')[0] == 404
        assert deliver(key=secrets.token_bytes(32))[0] == 404
        assert deliver(scope={**config,'workspaceId':peer})[0] == 404
        assert deliver(body=b'{"eventId":"invalid","name":"unexpected"}')[0] == 400
        assert not matching_messages()
        with ThreadPoolExecutor(max_workers=2) as executor:
            first, second = [item.result() for item in (executor.submit(deliver), executor.submit(deliver))]
        assert first == second and first[0] == 202 and json.loads(first[1]) == {'accepted':True}
        assert len(matching_messages()) == 1
        api(owner, origin, '/accounts/switch',data={'workspaceId':peer})
        api(owner, origin, draft_path+'?drafts=1',404)
        api(owner, origin, '/accounts/switch',data={'workspaceId':workspace})

    with crm(directory, backend, origin, postgres=True, workflow_input_profile=profile):
        assert deliver() == first and len(matching_messages()) == 1
        changed = api(owner, origin, draft_path,method='PUT',command_id=str(uuid4()),
                      data={'name':'Entrada HTTPS revisada','version':flow['version']})['flow']
        assert deliver()[0] == 409 and deliver(body2)[0] == 409
        assert len(matching_messages()) == 1
        rights = delegated['permissions'] + ['automations.manage','integrations.manage','inbox.reply','leads.view_all']
        member_path = '/team/'+delegated['id']
        api(owner, origin, member_path, data={'permissions':rights},method='PATCH')

    config.update({'actorId':delegated['id'], 'version':changed['version']})
    save_profile()
    with crm(directory, backend, origin, postgres=True, workflow_input_profile=profile):
        assert deliver()[0] == 409
        assert deliver(body2)[0] == 202 and len(matching_messages()) == 2
        api(owner, origin, member_path, data={'permissions':delegated['permissions']},method='PATCH')
        fresh = json.dumps({'eventId':str(uuid4())},separators=(',', ':')).encode()
        assert deliver(fresh)[0] == 404 and deliver(body2)[0] == 404
        assert len(matching_messages()) == 2
        api(owner,origin,'/accounts/switch',data={'workspaceId':'default'})
    profile.unlink()
    print('Entrada HTTPS PostgreSQL: assinatura, escopo, concorrência, reinício e revogação verificados.')
    return workspace, delegated, recipient_password


def check_postgres_workflow_input_waits(origin,directory,backend,owner,page,certificate,environment,password,input_scope):
    marker='SYNTHETIC_WEBHOOK_WAIT_EFFECT'
    workspace,delegated,_=input_scope
    member_path='/team/'+delegated['id']
    rights=delegated['permissions']+['automations.manage','integrations.manage','inbox.reply','leads.view_all']
    secret=secrets.token_bytes(32)
    connection_id=str(uuid4())
    tls=ssl.create_default_context(cadata=certificate)
    endpoint=urlsplit(origin)
    path='/workflow-events/'+connection_id
    profile=directory/'validation-webhook-waits.json'

    def draft(name,seconds):
        return api(owner,origin,'/workflows',201,command_id=str(uuid4()),data={
            'name':name,'trigger':{'type':'webhook'},'graph':{'start':'pause','nodes':[
                {'id':'pause','type':'delay','seconds':seconds,'next':'reply'},
                {'id':'reply','type':'message','body':marker}]}})['flow']

    def configure(flow):
        settings.update(version=flow['version'],workflowId=flow['id'])
        opened=os.open(profile,os.O_WRONLY|os.O_CREAT|os.O_TRUNC,0o600)
        with os.fdopen(opened,'w',encoding='utf-8') as file:
            json.dump(settings,file)

    def deliver(event):
        body=json.dumps({'eventId':event},separators=(',',':')).encode()
        return submit_workflow_input(endpoint,tls,path,body,secret,settings)[0]

    def effects():
        return [item['id'] for item in api(owner,origin,'/leads/'+str(lead))['messages'] if item.get('body')==marker]

    with crm(directory,backend,origin,postgres=True):
        api(owner,origin,'/accounts/switch',data={'workspaceId':workspace})
        lead=api(owner,origin,'/demo/inbound',201,command_id=str(uuid4()),data={
            'address':'webhook-wait-lead','name':'Contato da espera HTTPS','body':'Entrada de validação'})['id']
        short,held=draft('Espera HTTPS',6),draft('Espera HTTPS para recuperar',12)
        api(owner,origin,member_path,method='PATCH',data={'permissions':rights})
    settings={'actorId':delegated['id'],'connectionId':connection_id,'leadId':lead,'secret':secret.hex(),'workspaceId':workspace}
    configure(short)
    options={'postgres':True,'workflow_input_profile':profile}
    applied,blocked,paused=(str(uuid4()) for _ in range(3))
    with crm(directory,backend,origin,**options):
        with ThreadPoolExecutor(max_workers=2) as executor:
            assert list(executor.map(deliver,[applied,applied]))==[202,202]
        assert not effects()
    with crm(directory,backend,origin,**options):
        deadline=time.monotonic()+15
        result=effects()
        while time.monotonic()<deadline and not (result:=effects()):
            time.sleep(.15)
        assert len(result)==1
        assert deliver(applied)==202 and effects()==result
        assert deliver(blocked)==202
        api(owner,origin,member_path,method='PATCH',
            data={'permissions':[permission for permission in rights if permission!='integrations.manage']})
        assert deliver(blocked)==404
    with crm(directory,backend,origin,**options):
        time.sleep(7)
        assert effects()==result
        api(owner,origin,member_path,method='PATCH',data={'permissions':rights})
        assert deliver(blocked)==202 and effects()==result
    settings['actorId']='owner'
    configure(held)
    with crm(directory,backend,origin,**options):
        assert deliver(paused)==202
        assert deliver(paused)==202
        manual='/workflows/'+held['id']+'/run?'+urlencode({'leadId':lead,'version':held['version']})
        assert api(owner,origin,manual)['receipt'] is None
        assert api(owner,origin,manual+'&inboxWait=1')['receipt'] is None
        api(owner,origin,member_path,method='PATCH',data={'permissions':delegated['permissions']})
        api(owner,origin,'/accounts/switch',data={'workspaceId':'default'})

    session=owner.cookies(origin)
    with TemporaryDirectory(prefix='crm-webhook-wait-copy-') as copy:
        restored=Path(copy)
        config=write_fixture_database_configuration(directory,restored,'crm_webhook_waits_fixture')
        print('PostgreSQL: espera HTTPS pronta para preparar a cópia.',flush=True)
        wait_for_fixture_database(config)
        prepared=subprocess.run(['node','src/server.js','--prepare-restored-auth'],cwd=ROOT,
                                env={**environment,'DATA_DIR':copy},capture_output=True,check=True)
        assert json.loads(prepared.stdout)['authenticationPrepared'] is True

        base='/workflows/'+held['id']+'/run'
        query={'leadId':lead,'version':held['version']}
        status=base+'?'+urlencode({**query,'webhookWait':'1'})
        with crm(restored,backend,origin,**options):
            owner.clear_cookies()
            page.goto(origin+'/login?workspace='+workspace,wait_until='domcontentloaded')
            login_form(page,OWNER,password)
            confirmation=page.get_by_role('button',name='Confirmar chave de acesso')
            expect(confirmation).to_be_focused()
            confirmation.press('Enter')
            page.wait_for_url(origin+'/')
            assert api(owner,origin,'/auth/me')['user']['workspaceId']==workspace
            receipt=api(owner,origin,status)['receipt']
            assert receipt['waiting'] and receipt['paused'] and receipt['restoreGeneration']=='1'
            assert deliver(paused)==202 and api(owner,origin,status)['receipt']==receipt and effects()==result
            patch={**query,'commandId':receipt['commandId'],'restoreGeneration':receipt['restoreGeneration']}
            api(owner,origin,status+'&inboxWait=1',400)
            api(owner,origin,base,404,method='PATCH',data=patch)
            api(owner,origin,base,404,method='PATCH',data={**patch,'inboxWait':True})
            api(owner,origin,base,400,method='PATCH',data={**patch,'inboxWait':True,'webhookWait':True})
            api(owner,origin,base,409,method='PATCH',data={**patch,'webhookWait':True,'restoreGeneration':'2'})
        draft_path='/workflows/'+held['id']+'?drafts=1'
        with crm(restored,backend,origin,postgres=True):
            assert 'validationWebhookWait' not in api(owner,origin,draft_path)['flow']
            api(owner,origin,status,404)
            api(owner,origin,base,404,method='PATCH',data={**patch,'webhookWait':True})
        with crm(restored,backend,origin,**options):
            assert api(owner,origin,status)['receipt']==receipt
            assert api(owner,origin,draft_path)['flow']['validationWebhookWait'] is True
            viewport=page.viewport_size
            page.set_viewport_size({'width':390,'height':844})
            page.goto(origin+'/',wait_until='commit')
            wait_for_browser_export(page,'openWorkflowStudio')
            page.evaluate('async () => { await window.crmAccessReady; return window.openWorkflowStudio(); }')
            page.get_by_role('button',name='Rascunhos',exact=True).press('Enter')
            page.get_by_role('button',name=held['name'],exact=True).press('Enter')
            page.locator('.wf-trigger-title').press('Enter')
            page.get_by_label('Conversa de demonstração').select_option(str(lead))
            resume=page.get_by_role('button',name='Retomar espera',exact=True)
            expect(resume).to_be_visible()
            run=page.get_by_role('button',name='Conferir execução',exact=True)
            expected={**patch,'webhookWait':True}
            patch_url=origin+'/api'+base
            pending=[]

            def hold_keyboard_confirmation(route):
                if not pending and route.request.method=='PATCH':
                    pending.append(route)
                else:
                    route.continue_()

            page.route(patch_url,hold_keyboard_confirmation)
            with page.expect_request(lambda request:request.url==patch_url and request.method=='PATCH') as keyboard:
                resume.press('Enter')
            assert keyboard.value.post_data_json==expected
            with page.expect_response(lambda response:response.request==keyboard.value) as confirmed:
                page.evaluate("""({base,body}) => {
                  window.crmFixtureConfirmation=fetch('/api'+base,{method:'PATCH',headers:{'Content-Type':'application/json'},
                    body:JSON.stringify(body)}).then(async response=>({status:response.status,...await response.json()}));
                }""",{'base':base,'body':expected})
                pending[0].continue_()
            responses=[{'status':confirmed.value.status,**confirmed.value.json()},
                       page.evaluate('() => window.crmFixtureConfirmation')]
            page.unroute(patch_url)
            expect(run).to_be_focused()
            expect(resume).to_be_hidden()
            page.set_viewport_size(viewport)
            assert all(item['status']==200 and item['resumed'] for item in responses)
            assert sorted(item['replayed'] for item in responses)==[False,True]
            deadline=time.monotonic()+20
            completed=api(owner,origin,status)['receipt']
            while time.monotonic()<deadline and not (completed:=api(owner,origin,status)['receipt']).get('messageId'):
                time.sleep(.15)
            assert completed.get('messageId')
            assert sorted(effects())==sorted(result+[completed['messageId']])
            assert deliver(paused)==202
        with crm(restored,backend,origin,**options):
            assert api(owner,origin,status)['receipt']==completed
            assert api(owner,origin,base,method='PATCH',data={**patch,'webhookWait':True})['replayed']
    owner.clear_cookies()
    owner.add_cookies(session)
    with TemporaryDirectory(prefix='crm-webhook-wait-damaged-') as copy:
        config=write_fixture_database_configuration(directory,Path(copy),'crm_webhook_waits_damaged')
        wait_for_fixture_database(config)
        rejected=subprocess.run(['node','src/server.js','--prepare-restored-auth'],cwd=ROOT,
                                env={**environment,'DATA_DIR':copy},capture_output=True,check=False)
        assert rejected.returncode==1 and rejected.stderr.strip()==b'RECORD_ENVELOPE_INVALID'
    profile.unlink()
    print('PostgreSQL: entrega HTTPS preservou um efeito, a revogação e a pausa na cópia.',flush=True)


def check_postgres_workflow_inbox(origin, directory, backend, owner, peer, input_scope):
    effects = {'first':'WORKFLOW_INBOX_FIRST_SYNTHETIC', 'keyword':'WORKFLOW_INBOX_KEYWORD_SYNTHETIC'}
    flows = []
    workspace, delegated, recipient_password = input_scope
    member_path = '/team/'+delegated['id']
    rights = delegated['permissions'] + ['automations.manage','inbox.reply','leads.view_all']
    with crm(directory,backend,origin,postgres=True):
        api(owner,origin,'/accounts/switch',data={'workspaceId':workspace})
        revoked_key=str(uuid4())
        revoked_input={'address':'inbox-replay-revoked','name':'Estudo de acesso','body':'Entrada privada'}
        password_login={'email':delegated['email'],'password':recipient_password,'workspaceId':workspace}
        api(owner,origin,member_path,method='PATCH',data={'permissions':delegated['permissions']+['leads.create']})
        with closing(owner.browser.new_context()) as recipient:
            api(recipient,origin,'/auth/login',data=password_login)
            api(recipient,origin,'/demo/inbound',201,data=revoked_input,command_id=revoked_key)
        api(owner,origin,'/demo/inbound',409,data=revoked_input,command_id=revoked_key)
        api(owner,origin,member_path,method='PATCH',data={'permissions':delegated['permissions']})
        with closing(owner.browser.new_context()) as recipient:
            api(recipient,origin,'/auth/login',data=password_login)
            api(recipient,origin,'/demo/inbound',403,data=revoked_input,command_id=revoked_key)
        api(owner,origin,member_path,method='PATCH',data={'permissions':rights})
        for kind,text in effects.items():
            trigger = {'type':kind, **({'keyword':'Olá'} if kind=='keyword' else {})}
            graph = {'start':'message','nodes':[{'id':'message','type':'message','body':text,'next':'finish'},
                                               {'id':'finish','type':'stop'}]}
            saved = api(owner,origin,'/workflows',201,command_id=str(uuid4()),
                        data={'name':'Gatilho '+kind,'trigger':trigger,'graph':graph})['flow']
            flows.append({'id':saved['id'],'type':kind,'version':saved['version']})

    profile = directory / 'validation-workflow-inbox.json'
    descriptor = os.open(profile,os.O_WRONLY|os.O_CREAT|os.O_EXCL,0o600)
    with os.fdopen(descriptor,'w',encoding='utf-8') as validation:
        json.dump({'workspaceId':workspace,'actorId':delegated['id'],'flows':flows},validation)

    def capture(address,body,*,status=201,key=None):
        return api(owner,origin,'/demo/inbound',status,command_id=key,
                   data={'address':address,'name':'Conversa de teste','body':body})['id']

    def history(contact):
        return api(owner,origin,'/leads/'+str(contact))['messages']

    def applied(contact):
        return [row['body'] for row in history(contact) if row.get('direction')=='out' and row.get('body') in effects.values()]

    keyword_key=str(uuid4())
    with crm(directory,backend,origin,postgres=True,workflow_inbox_profile=profile), closing(owner.new_page()) as page:
        page.set_viewport_size({'width':390,'height':844})
        page.goto(origin+'/',wait_until='commit')
        page.locator('html[data-access-ready=true]').wait_for(state='attached')
        results=page.evaluate("""async ({ key }) => await Promise.all([0,1].map(async () => {
          const response = await fetch('/api/demo/inbound', {
            method:'POST', headers:{'Content-Type':'application/json','Idempotency-Key':key},
            body:JSON.stringify({address:'inbox-keyword-test',name:'Conversa de teste',body:'Ola\u0301'})
          });
          return {status:response.status,id:(await response.json()).id};
        }))""",{'key':keyword_key})
        assert sorted(item['status'] for item in results)==[200,201]
        assert results[0]['id']==results[1]['id']
        keyword=results[0]['id']
        assert applied(keyword)==[effects['keyword']]
        assert sum(row.get('direction')=='in' for row in history(keyword))==1
        api(owner,origin,'/demo/inbound',409,command_id=keyword_key,
            data={'address':'inbox-keyword-test','name':'Conversa de teste','body':'Troca de corpo'})
        assert capture('inbox-keyword-test','Outra mensagem')==keyword
        assert applied(keyword)==[effects['keyword']]
        assert capture('inbox-keyword-test','OLÁ')==keyword
        assert applied(keyword)==[effects['keyword']]*2
        simulated_path=origin+'/api/demo/inbound'
        requests=[]
        def without_receipt(route):
            command=route.request.headers.get('idempotency-key')
            accepted=api(owner,origin,'/demo/inbound',201,data=route.request.post_data_json,command_id=command)
            requests.append((command,accepted['id']))
            route.abort()
        page.locator('#channel-filter').select_option('demo')
        if not page.locator('#demo-button').is_visible():
            page.locator('#queue-options > summary').press('Enter')
        page.locator('#demo-button').press('Enter')
        form=page.locator('#demo-form')
        form.locator('[name=name]').fill('Conversa de teste')
        form.locator('[name=address]').fill('inbox-first-test')
        form.locator('[name=body]').fill('Entrada que inicia a automação')
        submit=form.get_by_role('button',name='Simular recebimento')
        page.route(simulated_path,without_receipt,times=1)
        submit.press('Enter')
        expect(form.get_by_role('alert')).to_be_visible()
        assert len(requests)==1 and requests[0][0]
        page.locator('#demo').get_by_role('button',name='Fechar').press('Enter')
        page.evaluate('id=>window.crmOpenLead(id)',keyword)
        if not page.locator('#channel-filter').is_visible():
            page.locator('#close-chat').press('Enter')
        page.locator('#channel-filter').select_option('demo')
        if not page.locator('#demo-button').is_visible():
            page.locator('#queue-options > summary').press('Enter')
        page.locator('#demo-button').press('Enter')
        form.locator('[name=address]').fill('  INBOX-FIRST-TEST ')
        with page.expect_response(lambda response:response.url==simulated_path) as retried:
            submit.press('Enter')
        assert retried.value.status==200 and retried.value.request.headers.get('idempotency-key')==requests[0][0]
        first=retried.value.json()['id']
        assert first==requests[0][1] and applied(first)==[effects['first']]
        expect(page.locator('#demo')).to_be_hidden()
        capture('inbox-first-test','Outra mensagem')
        assert applied(first)==[effects['first']]

        api(owner,origin,'/leads/'+str(keyword),method='PATCH',data={'handoff':True})
        capture('inbox-keyword-test','Olá')
        assert applied(keyword)==[effects['keyword']]*2
        api(owner,origin,'/leads/'+str(keyword),method='PATCH',data={'handoff':False})
        capture('inbox-keyword-test','CANCELAR INSCRIÇÃO')
        capture('inbox-keyword-test','Olá')
        assert applied(keyword)==[effects['keyword']]*2
        assert sum(row.get('direction')=='in' for row in history(keyword))==6

        api(owner,origin,'/accounts/switch',data={'workspaceId':peer})
        assert not applied(capture('inbox-keyword-test','Olá',key=keyword_key))
        api(owner,origin,'/demo/inbound',400,command_id='invalid',
            data={'address':'inbox-keyword-test','name':'Conversa de teste','body':'Entrada inválida'})
        api(owner,origin,'/accounts/switch',data={'workspaceId':workspace})
        admissions = sum(row.get('direction')=='in' for row in history(first))
        api(owner,origin,member_path,method='PATCH',data={'permissions':[right for right in rights if right!='inbox.reply']})
        capture('inbox-first-test','Olá')
        assert applied(first)==[effects['first']]
        assert sum(row.get('direction')=='in' for row in history(first))==admissions+1
        api(owner,origin,member_path,method='PATCH',data={'permissions':rights})
        flow = next(item for item in flows if item['type']=='keyword')
        api(owner,origin,'/workflows/'+flow['id'],method='PUT',command_id=str(uuid4()),
            data={'name':'Palavra-chave revisada','version':flow['version']})
        capture('inbox-first-test','Olá')
        assert applied(first)==[effects['first']]

    with crm(directory,backend,origin,postgres=True,workflow_inbox_profile=profile):
        assert capture('inbox-keyword-test','Olá',status=200,key=keyword_key)==keyword
        assert capture('inbox-first-test','Entrada que inicia a automação',status=200,key=requests[0][0])==first
        assert applied(first)==[effects['first']] and applied(keyword)==[effects['keyword']]*2
        assert sum(row.get('direction')=='in' for row in history(keyword))==6
        api(owner,origin,member_path,method='PATCH',data={'permissions':delegated['permissions']})
        api(owner,origin,'/accounts/switch',data={'workspaceId':'default'})
    profile.unlink()
    print('Gatilhos da caixa PostgreSQL: primeira mensagem, palavra-chave, oposição e empresa verificados.')


def check_postgres_workflow_inbox_waits(origin,directory,backend,owner,workspace):
    marker='AUTOMATIC_INBOX_WAIT_SYNTHETIC'
    endpoint='/demo/inbound'
    profile=directory/'validation-workflow-inbox-waits.json'

    def flow(kind,seconds):
        nodes=[{'id':'wait','type':'delay','seconds':seconds,'next':'message'},
               {'id':'message','type':'message','body':marker}]
        trigger={'type':kind,**({'keyword':'retomar atendimento'} if kind=='keyword' else {})}
        saved=api(owner,origin,'/workflows',201,command_id=str(uuid4()),
                  data={'name':'Espera do gatilho '+kind,'trigger':trigger,'graph':{'start':'wait','nodes':nodes}})['flow']
        return {'id':saved['id'],'version':saved['version'],'type':kind}

    def write_profile(flows):
        descriptor=os.open(profile,os.O_WRONLY|os.O_CREAT|os.O_TRUNC,0o600)
        with os.fdopen(descriptor,'w',encoding='utf-8') as validation:
            json.dump({'workspaceId':workspace,'actorId':'owner','flows':flows},validation)

    def capture(address,body,key,status=201):
        return api(owner,origin,endpoint,status,command_id=key,
                   data={'address':address,'name':'Espera de inbox','body':body})['id']

    def history(lead):
        return api(owner,origin,'/leads/'+str(lead))['messages']

    def sends(lead):
        return [row for row in history(lead) if row.get('body')==marker and row.get('direction')=='out']

    with crm(directory,backend,origin,postgres=True):
        api(owner,origin,'/accounts/switch',data={'workspaceId':workspace})
        first,keyword,long=flow('first',5),flow('keyword',5),flow('first',3600)
    write_profile([first,keyword])
    first_key=str(uuid4())
    settings={'postgres':True,'workflow_inbox_profile':profile}
    with crm(directory,backend,origin,**settings):
        opened=capture('wait-inbox-start','Quero conversar',first_key)
        handoff=capture('wait-inbox-handoff','RETOMAR ATENDIMENTO',str(uuid4()))
        api(owner,origin,'/leads/'+str(handoff),method='PATCH',data={'handoff':True})
        assert not sends(opened) and not sends(handoff)
    with crm(directory,backend,origin,**settings):
        deadline=time.monotonic()+12
        while not sends(opened):
            assert time.monotonic()<deadline, 'A espera da caixa não confirmou a saída.'
            time.sleep(.1)
        assert capture('wait-inbox-start','Quero conversar',first_key,200)==opened
        assert len(sends(opened))==1 and not sends(handoff)
        withdrawn=capture('wait-inbox-withdrawn','retomar atendimento',str(uuid4()))
        assert not sends(withdrawn)
    with crm(directory,backend,origin,postgres=True):
        time.sleep(6.2)
        assert not sends(withdrawn)
    write_profile([long])
    with crm(directory,backend,origin,**settings):
        held=capture('wait-inbox-copy','Aguardar na cópia',str(uuid4()))
        assert not sends(held)
        api(owner,origin,'/accounts/switch',data={'workspaceId':'default'})
    profile.unlink()
    print('Espera da caixa PostgreSQL: reinício, handoff, retirada do perfil e fila para cópia verificados.')


def check_postgres_inbox_wait_resume(origin,directory,backend,owner,page,environment,password,workspace,peer):
    marker='RESTORED_INBOX_WAIT_SYNTHETIC'
    name='Espera restaurada da caixa'
    profile=directory/'validation-inbox-resume.json'
    with crm(directory,backend,origin,postgres=True):
        api(owner,origin,'/accounts/switch',data={'workspaceId':workspace})
        flow=api(owner,origin,'/workflows',201,command_id=str(uuid4()),data={
            'name':name,'trigger':{'type':'first'},'graph':{'start':'pause','nodes':[
                {'id':'pause','type':'delay','seconds':10,'next':'reply'},
                {'id':'reply','type':'message','body':marker}]}})['flow']
    descriptor=os.open(profile,os.O_WRONLY|os.O_CREAT|os.O_EXCL,0o600)
    with os.fdopen(descriptor,'w',encoding='utf-8') as validation:
        json.dump({'workspaceId':workspace,'actorId':'owner','flows':[
            {'id':flow['id'],'type':'first','version':flow['version']}]},validation)
    settings={'postgres':True,'workflow_inbox_profile':profile}
    base='/workflows/'+flow['id']+'/run'
    with crm(directory,backend,origin,**settings):
        lead=api(owner,origin,'/demo/inbound',201,command_id=str(uuid4()),data={
            'address':'inbox-wait-resume','name':'Conversa a retomar','body':'Entrada de validação'})['id']
        query={'leadId':lead,'version':flow['version']}
        plain=base+'?'+urlencode(query)
        inbox=plain+'&inboxWait=1'
        pending=api(owner,origin,inbox)['receipt']
        assert pending['waiting'] and 'paused' not in pending
        assert api(owner,origin,plain)['receipt'] is None
        keyboard_lead=api(owner,origin,'/demo/inbound',201,command_id=str(uuid4()),data={
            'address':'inbox-wait-keyboard','name':'Conversa para teclado','body':'Entrada de validação'})['id']
        keyboard_inbox=base+'?'+urlencode({'leadId':keyboard_lead,'version':flow['version'],'inboxWait':'1'})

    session=owner.cookies(origin)
    with TemporaryDirectory(prefix='crm-inbox-wait-resume-') as temporary:
        restored=Path(temporary)
        config=write_fixture_database_configuration(directory,restored,'crm_inbox_wait_resume_fixture')
        print('PostgreSQL: espera da caixa pronta para confirmação na cópia.',flush=True)
        wait_for_fixture_database(config)
        result=subprocess.run(['node','src/server.js','--prepare-restored-auth'],cwd=ROOT,
                              env={**environment,'DATA_DIR':temporary},capture_output=True,check=True)
        assert json.loads(result.stdout)['authenticationPrepared'] is True
        with crm(restored,backend,origin,**settings):
            owner.clear_cookies()
            page.goto(origin+'/login?workspace='+workspace,wait_until='domcontentloaded')
            login_form(page,OWNER,password)
            confirm=page.get_by_role('button',name='Confirmar chave de acesso')
            expect(confirm).to_be_focused()
            confirm.press('Enter')
            page.wait_for_url(origin+'/')
            assert api(owner,origin,'/auth/me')['user']['workspaceId']==workspace
            waiting=api(owner,origin,inbox)['receipt']
            assert waiting['commandId']==pending['commandId'] and waiting['paused'] and waiting['restoreGeneration']=='1'
            check={**query,'commandId':waiting['commandId'],'restoreGeneration':waiting['restoreGeneration']}
            api(owner,origin,base,404,method='PATCH',data=check)
            api(owner,origin,base,409,method='PATCH',data={**check,'inboxWait':True,'restoreGeneration':'2'})
            api(owner,origin,'/accounts/switch',data={'workspaceId':peer})
            api(owner,origin,base,404,method='PATCH',data={**check,'inboxWait':True})
            api(owner,origin,'/accounts/switch',data={'workspaceId':workspace})
            receipts=page.evaluate("""async ({ path, command }) => await Promise.all([0,1].map(async () => {
              const response=await fetch('/api'+path,{method:'PATCH',headers:{'Content-Type':'application/json'},
                body:JSON.stringify(command)});
              return {status:response.status,...await response.json()};
            }))""",{'path':base,'command':{**check,'inboxWait':True}})
            assert all(receipt['status']==200 and receipt['resumed'] and receipt['commandId']==waiting['commandId']
                       for receipt in receipts)
            assert sorted(receipt['replayed'] for receipt in receipts)==[False,True]
            deadline=time.monotonic()+15
            while time.monotonic()<deadline:
                completed=api(owner,origin,inbox)['receipt']
                if completed.get('messageId'):
                    break
                time.sleep(.1)
            assert completed.get('messageId')
            assert [row['id'] for row in api(owner,origin,'/leads/'+str(lead))['messages'] if row['body']==marker]==[completed['messageId']]
            keyboard=api(owner,origin,keyboard_inbox)['receipt']
            assert keyboard['paused']
            viewport=page.viewport_size
            page.set_viewport_size({'width':390,'height':844})
            page.evaluate('async () => { await window.crmAccessReady; return window.openWorkflowStudio(); }')
            page.get_by_role('button',name='Rascunhos',exact=True).press('Enter')
            page.get_by_role('button',name=name,exact=True).press('Enter')
            page.locator('.wf-trigger-title').press('Enter')
            select=page.get_by_label('Conversa de demonstração')
            resume=page.get_by_role('button',name='Retomar espera',exact=True)
            run=page.get_by_role('button',name='Conferir execução',exact=True)
            pending_reads=[]
            first_receipt_url=origin+'/api'+base+'?'+urlencode(
                {'leadId':keyboard_lead,'version':flow['version'],'inboxWait':'1'})
            page.route(first_receipt_url,lambda route:pending_reads.append(route),times=1)
            with page.expect_request(first_receipt_url):
                select.select_option(str(keyboard_lead))
            with page.expect_response(lambda response: response.url.endswith(inbox)):
                select.select_option(str(lead))
            select.select_option(str(keyboard_lead))
            expect(resume).to_be_visible()
            pending_reads[0].fulfill(json={'receipt':{**keyboard,'restoreGeneration':'42'}})
            expect(page.get_by_role('button',name='Agendar automação',exact=True)).to_have_count(0)
            confirmations=[]
            patch_url=origin+'/api'+base
            page.route(patch_url,lambda route:confirmations.append(route),times=1)
            with page.expect_request(lambda request:request.url==patch_url and request.method=='PATCH'):
                resume.press('Enter')
            expect(run).to_be_disabled()
            expect(select).to_be_disabled()
            with page.expect_response(lambda response: response.url==patch_url and response.request.method=='PATCH') as resumed:
                confirmations[0].continue_()
            assert resumed.value.status==200
            assert resumed.value.request.post_data_json=={'leadId':keyboard_lead,'version':flow['version'],
                'commandId':keyboard['commandId'],'restoreGeneration':keyboard['restoreGeneration'],'inboxWait':True}
            expect(run).to_be_focused()
            expect(resume).to_be_hidden()
            deadline=time.monotonic()+15
            while time.monotonic()<deadline:
                keyboard_effect=api(owner,origin,keyboard_inbox)['receipt']
                if keyboard_effect.get('messageId'):
                    break
                time.sleep(.1)
            assert keyboard_effect.get('messageId')
            assert [row['id'] for row in api(owner,origin,'/leads/'+str(keyboard_lead))['messages']
                    if row['body']==marker]==[keyboard_effect['messageId']]
            page.set_viewport_size(viewport)
        with crm(restored,backend,origin,**settings):
            assert api(owner,origin,inbox)['receipt']==completed
            api(owner,origin,base,409,data=query,command_id=waiting['commandId'])
            assert api(owner,origin,base,method='PATCH',data={**check,'inboxWait':True})['replayed']
    owner.clear_cookies()
    owner.add_cookies(session)
    with crm(directory,backend,origin,postgres=True):
        api(owner,origin,'/accounts/switch',data={'workspaceId':'default'})
    profile.unlink()
    print('PostgreSQL: retomada da caixa confirmou a geração, o vínculo e uma única saída.')


def check_postgres_workflow_resume(origin, directory, backend, owner, page, password):
    name = 'Espera recuperada em validação'
    label = 'Retomada confirmada'
    with crm(directory, backend, origin, postgres=True) as (_, environment):
        workspace = api(owner, origin, '/accounts', 201, data={'name': 'Validação de espera recuperada'})['workspace']['id']
        api(owner, origin, '/accounts/switch', data={'workspaceId': workspace})
        lead_id = api(owner, origin, '/demo/inbound', 201, data={
            'address': 'espera-validacao-retomada', 'name': 'Conversa da espera recuperada', 'body': 'Entrada sintética'})['id']
        workflow = api(owner, origin, '/workflows', 201, command_id=str(uuid4()), data={'name': name,
            'trigger': {'type': 'manual'}, 'graph': {'start': 'wait', 'nodes': [
                {'id': 'wait', 'type': 'delay', 'seconds': 12, 'next': 'tag'}, {'id': 'tag', 'type': 'tag', 'label': label}]}})['flow']
        command = str(uuid4())
        route = '/workflows/' + workflow['id'] + '/run'
        body = {'leadId': lead_id, 'version': workflow['version']}
        api(owner, origin, route, 202, data=body, command_id=command)
    subprocess.run(['node', 'src/server.js', '--prepare-restored-auth'], env=environment, cwd=ROOT,
                   stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=True)
    with crm(directory, backend, origin, postgres=True):
        page.goto(origin + '/login?workspace=' + workspace, wait_until='domcontentloaded')
        login_form(page, OWNER, password)
        confirm = page.get_by_role('button', name='Confirmar chave de acesso')
        expect(confirm).to_be_focused()
        confirm.press('Enter')
        page.wait_for_url(origin + '/')
        assert api(owner, origin, '/auth/me')['user']['workspaceId'] == workspace
        query = f'?leadId={lead_id}&version={workflow["version"]}'
        receipt = api(owner, origin, route + query)['receipt']
        assert receipt['paused'] and receipt['restoreGeneration'] == '1'
        api(owner, origin, route, 409, data={**body, 'commandId': command, 'restoreGeneration': '2'}, method='PATCH')
        page.set_viewport_size({'width': 1440, 'height': 900})
        page.evaluate('async () => { await window.crmAccessReady; return window.openWorkflowStudio(); }')
        page.get_by_role('button', name='Rascunhos', exact=True).click()
        page.get_by_role('button', name=name, exact=True).press('Enter')
        page.locator('.wf-trigger-title').press('Enter')
        page.get_by_label('Conversa de demonstração').select_option(str(lead_id))
        resume = page.get_by_role('button', name='Retomar espera', exact=True)
        expect(resume).to_be_visible()
        with page.expect_response(lambda response: response.url.endswith('/api' + route) and response.request.method == 'PATCH') as resumed:
            resume.press('Enter')
        assert resumed.value.status == 200
        confirmation = resumed.value.json()
        assert confirmation == {'commandId': command, 'resumed': True, 'replayed': False}
        replay = api(owner, origin, route, data={**body, 'commandId': command, 'restoreGeneration': '1'}, method='PATCH')
        assert replay['replayed'] is True
        until = time.monotonic() + 15
        while time.monotonic() < until:
            receipt = api(owner, origin, route + query)['receipt']
            if receipt.get('completedAt'):
                break
            time.sleep(.1)
        assert receipt.get('tagSteps') == 1
        assert api(owner, origin, '/leads/' + str(lead_id))['lead']['labels'].count(label) == 1
        api(owner, origin, '/accounts/switch', data={'workspaceId': 'default'})
    print('Automação PostgreSQL: confirmado o mesmo comando pelo ator original após restauração.')


def check_postgres_invitation_smtp(browser, origin, directory, backend, certificate, owner, page):
    invite_path = '/team/invitations'
    endpoint = urlsplit(origin)
    trusted = ssl.create_default_context(cadata=certificate)

    def invite(address):
        return {'email': address, 'name': 'Convidado SMTP sintético', 'jobRole': 'atendente', 'permissions': ['inbox.view']}

    def status(address):
        listing = api(owner, origin, invite_path)
        assert listing['mail']['relay'] is True
        return next(item for item in listing['invitations'] if item['email'] == address)

    cookie = '; '.join(f"{item['name']}={item['value']}" for item in owner.cookies(origin))

    def issue_delayed(address):
        with closing(HTTPSConnection(endpoint.hostname, endpoint.port, context=trusted, timeout=10)) as connection:
            try:
                connection.request('POST', '/api' + invite_path, json.dumps(invite(address)),
                                   {'Content-Type': 'application/json', 'Origin': origin, 'Cookie': cookie})
                response = connection.getresponse()
                response.read()
                return response.status
            except (ConnectionError, TimeoutError):
                return 0

    with TemporaryDirectory(prefix='crm-smtp-fixture-') as temp, invitation_relay(Path(temp)) as (sink, ca):
        settings = dict(postgres=True, relay=(sink.server_address[1], ca))
        accepted = 'convite-aceito@example.test'
        declined = 'convite-recusado@example.test'
        disconnected = 'convite-sem-confirmacao@example.test'
        revoked = 'convite-revogado-em-entrega@example.test'
        interrupted = 'convite-com-reinicio@example.test'
        recipient, invite_page, _, _ = browser_session(browser, [origin])
        try:
            with crm(directory, backend, origin, **settings):
                page.goto(origin + '/')
                empty = api(owner, origin, invite_path, 400, data={**invite(accepted), 'permissions': []})
                assert empty['code'] == 'invitation_no_permissions'
                page.evaluate('async () => { await window.crmAccessReady; return window.openTeamCenter(); }')
                team = page.locator('#team-workspace')
                team.get_by_role('button', name='Convidar pessoa', exact=True).press('Enter')
                dialog = page.get_by_role('dialog', name='Convide alguém para o seu time')
                dialog.get_by_placeholder('Nome e sobrenome').fill(invite(accepted)['name'])
                dialog.get_by_placeholder('nome@empresa.com.br').fill(accepted)
                expect(dialog.get_by_text('O relay desta homologação', exact=False)).to_be_visible()
                dialog.get_by_role('button', name='Selecionar todos', exact=True).click()
                dialog.get_by_role('button', name='Desmarcar todos', exact=True).click()
                send_invite = dialog.get_by_role('button', name='Enviar convite', exact=True)
                expect(send_invite).to_be_disabled()
                expect(dialog.get_by_text('Selecione pelo menos uma permissão para enviar o convite.')).to_be_visible()
                dialog.locator('input[value="inbox.view"]').check()
                expect(send_invite).to_be_enabled()
                send_invite.press('Enter')
                expect(team.get_by_text('enviado ao servidor de e-mail', exact=False)).to_be_visible()
                assert status(accepted)['deliveryStatus'] == 'sent'
                link, first_payload = smtp_invitation_payload(sink, origin, accepted)
                invite_page.goto(link, wait_until='domcontentloaded')
                expect(invite_page.locator('#invite-email')).to_have_value(accepted)
                assert not urlsplit(invite_page.url).fragment
                assert invite_page.locator('.invite-art').bounding_box()['x'] > invite_page.locator('.invite-main').bounding_box()['x']
                invite_page.set_viewport_size({'width': 320, 'height': 740})
                expect(invite_page.locator('.invite-art')).to_be_hidden()
                assert invite_page.evaluate('document.documentElement.scrollWidth <= window.innerWidth')
                new_password = secrets.token_urlsafe(24)
                invite_page.locator('#invite-password').fill('uma senha')
                expect(invite_page.locator('#password-length')).to_contain_text('Faltam')
                invite_page.locator('#invite-password').fill(new_password)
                expect(invite_page.locator('#password-length')).to_contain_text('adequado')
                invite_page.locator('#invite-password-confirm').fill('diferente')
                expect(invite_page.locator('#password-match')).to_contain_text('ainda não coincidem')
                invite_page.locator('#invite-password-confirm').fill(new_password)
                expect(invite_page.locator('#password-match')).to_have_text('As senhas coincidem.')
                invite_page.locator('#invite-submit').press('Enter')
                invite_page.wait_for_url(origin + '/')
                assert api(recipient, origin, '/auth/me')['user']['workspaceId'] == 'default'
                api(recipient, origin, '/invitations/inspect', 410, data=first_payload)
                with browser.new_context() as other_session:
                    api(other_session, origin, '/auth/login', data={'email': accepted, 'password': new_password})
                    api(recipient, origin, '/auth/password-change/request', 401, data={'currentPassword': 'incorreta'})
                    invite_page.evaluate('async () => { await window.crmAccessReady; return window.openAccountCenter("users"); }')
                    center = invite_page.locator('#account-center')
                    expect(center.get_by_role('heading', name='Alterar senha')).to_be_visible()
                    center.get_by_label('Senha atual').fill(new_password)
                    center.get_by_role('button', name='Enviar código por e-mail').press('Enter')
                    expect(center.get_by_label('Código enviado ao seu e-mail')).to_be_visible()
                    confirmation_mail = smtp_message(sink, accepted)
                    assert str(confirmation_mail['Subject']).startswith('[CRM] Confirme sua troca de senha')
                    code = re.search(r'^[A-Za-z0-9_-]{24}\r?$',
                                     confirmation_mail.get_body(preferencelist=('plain',)).get_content(), re.MULTILINE).group()
                    changed_password = secrets.token_urlsafe(24)
                    api(other_session, origin, '/auth/password-change/confirm', 400, data={'code': code, 'password': changed_password})
                    api(recipient, origin, '/auth/password-change/confirm', 400, data={'code': 'z'*24, 'password': changed_password})
                    center.get_by_label('Código enviado ao seu e-mail').fill(code)
                    center.get_by_label('Nova senha', exact=True).fill(changed_password)
                    center.get_by_label('Confirme a nova senha').fill(changed_password)
                    center.get_by_role('button', name='Confirmar troca de senha').press('Enter')
                    invite_page.wait_for_url(origin + '/login?workspace=default')
                    api(other_session, origin, '/auth/me', 401)
                    assert api(owner, origin, '/auth/me')['user']['id'] == 'owner'
                    api(recipient, origin, '/auth/login', 401, data={'email': accepted, 'password': new_password})
                    api(recipient, origin, '/auth/login', data={'email': accepted, 'password': changed_password})
                    api(recipient, origin, '/auth/password-change/confirm', 400, data={'code': code, 'password': new_password})
                    api(other_session, origin, '/auth/login', data={'email': accepted, 'password': changed_password})
                    participant_cookie = '; '.join(f"{item['name']}={item['value']}" for item in other_session.cookies(origin))
                    gate = threading.Event()
                    sink.starttls_started.clear()
                    sink.starttls_complete.clear()
                    sink.starttls_gate = gate
                    envelopes = sink.mail_from_count

                    def request_during_handshake():
                        with closing(HTTPSConnection(endpoint.hostname, endpoint.port, context=trusted, timeout=10)) as connection:
                            connection.request('POST', '/api/auth/password-change/request',
                                               json.dumps({'currentPassword': changed_password}),
                                               {'Content-Type': 'application/json', 'Origin': origin, 'Cookie': participant_cookie})
                            response = connection.getresponse()
                            response.read()
                            return response.status

                    with ThreadPoolExecutor(max_workers=1) as executor:
                        pending = executor.submit(request_during_handshake)
                        try:
                            assert sink.starttls_started.wait(5)
                            api(other_session, origin, '/auth/logout', data={})
                        finally:
                            sink.starttls_gate = None
                            gate.set()
                        assert sink.starttls_complete.wait(5)
                        assert pending.result(timeout=12) == 502
                    assert sink.mail_from_count == envelopes
                    print('Identidade PostgreSQL: convite de uso único e troca confirmada por e-mail, com revogação de sessões.')

                with browser.new_context() as anonymous:
                    assert api(anonymous, origin, '/auth/recovery/request', 202, data={'email': accepted}) == {'accepted': True}
                    message = smtp_message(sink, accepted)
                    # The previous message was the password-change code. Wait for the recovery email.
                    deadline = time.monotonic() + 10
                    while not str(message['Subject']).startswith('[CRM] Recuperação de conta') and time.monotonic() < deadline:
                        time.sleep(.05)
                        message = smtp_message(sink, accepted)
                    assert str(message['Subject']).startswith('[CRM] Recuperação de conta')
                    link = re.search(re.escape(origin) + r'/login#recovery=([A-Za-z0-9_-]{43})',
                                     message.get_body(preferencelist=('plain',)).get_content())
                    assert link is not None
                    reset_password = secrets.token_urlsafe(24)
                    recovery_page = anonymous.new_page()
                    recovery_page.goto(link.group(), wait_until='domcontentloaded')
                    recovery_page.wait_for_url(origin + '/login')
                    expect(recovery_page.locator('#confirm-password')).to_be_visible()
                    api(anonymous, origin, '/auth/setup', 400, data={
                        'token': link.group(1), 'email': OWNER, 'password': reset_password,
                    })
                    login_form(recovery_page, accepted, reset_password, setup=True)
                    expect(recovery_page.locator('#access-message')).to_contain_text('Senha redefinida')
                    api(anonymous, origin, '/auth/me', 401)
                    api(recipient, origin, '/auth/me', 401)
                    api(anonymous, origin, '/auth/login', 401, data={'email': accepted, 'password': changed_password})
                    api(anonymous, origin, '/auth/login', data={'email': accepted, 'password': reset_password})
                    api(anonymous, origin, '/auth/setup', 400, data={'token': link.group(1),
                                                                    'email': accepted, 'password': changed_password})
                    assert api(owner, origin, '/auth/me')['user']['id'] == 'owner'
                    print('Recuperação de membro sem sessão: link de uso único, senha nova e sessões antigas invalidadas.')

                sink.reject = True
                failed = api(owner, origin, invite_path, 201, data=invite(declined))['invitation']
                assert failed['deliveryStatus'] == 'failed' and 'isolated QA sink' not in failed['deliveryError']
                sink.reject = False
                sink.drop_ack = True
                uncertain = api(owner, origin, invite_path, 201, data=invite(disconnected))['invitation']
                assert uncertain['deliveryStatus'] == 'uncertain'
                _, old_payload = smtp_invitation_payload(sink, origin, disconnected)
                api(recipient, origin, '/invitations/inspect', 410, data=old_payload)
                sink.drop_ack = False
                print('SMTP PostgreSQL: STARTTLS, MIME [CRM], aceite por teclado, recusa do relay e queda sem confirmação.')

                gate = threading.Event()
                sink.ack_gate = gate
                with ThreadPoolExecutor(max_workers=1) as executor:
                    try:
                        sending = executor.submit(issue_delayed, revoked)
                        _, revoked_payload = smtp_invitation_payload(sink, origin, revoked)
                        revocation = invite_path + '/' + status(revoked)['id']
                        assert api(owner, origin, revocation, method='DELETE')['invitation']['status'] == 'revoked'
                    finally:
                        sink.ack_gate = None
                        gate.set()
                    assert sending.result(timeout=12) == 409
                api(recipient, origin, '/invitations/inspect', 410, data=revoked_payload)
                print('SMTP PostgreSQL: confirmação positiva depois de revogar preservou o link desativado.')

            gate = threading.Event()
            sink.ack_gate = gate
            with ThreadPoolExecutor(max_workers=1) as executor:
                try:
                    with crm(directory, backend, origin, **settings):
                        request = executor.submit(issue_delayed, interrupted)
                        _, interrupted_payload = smtp_invitation_payload(sink, origin, interrupted)
                        in_flight = status(interrupted)
                        assert in_flight['deliveryStatus'] == 'sending'
                        api(owner, origin, invite_path + '/' + in_flight['id'] + '/resend', 409, data={})
                        assert api(owner, origin, '/accounts', 201, data={'name': 'Empresa durante SMTP'})['workspace']['id']
                    assert request.result(timeout=12) not in (200, 201)
                finally:
                    sink.ack_gate = None
                    gate.set()

            with crm(directory, backend, origin, **settings):
                assert status(interrupted)['deliveryStatus'] == 'uncertain'
                assert len([item for item in sink.messages if str(item['To']) == interrupted]) == 1
                api(recipient, origin, '/invitations/inspect', 410, data=interrupted_payload)
                invitation_id = status(interrupted)['id']
                renewed = api(owner, origin, invite_path + '/' + invitation_id + '/resend', data={})['invitation']
                assert renewed['deliveryStatus'] == 'sent'
                _, fresh_payload = smtp_invitation_payload(sink, origin, interrupted)
                assert fresh_payload['token'] != interrupted_payload['token']
                api(recipient, origin, '/invitations/inspect', data=fresh_payload)
                api(recipient, origin, '/invitations/inspect', 410, data=interrupted_payload)
                assert not (directory / 'synthetic-invitations').exists()
                assert not any(directory.rglob('*.sqlite*'))
                print('SMTP PostgreSQL: escrita paralela, reinício com entrega em curso, nenhum reenvio automático e rotação manual.')
        finally:
            recipient.close()


def check_postgres_email_recovery(browser, origin, alternate, directory, backend, environment, owner, page, current_password,
                                  imap_link, workflow_workspace):
    subprocess.run(['node', 'src/server.js', '--prepare-demo-auth-recovery'], env=environment, cwd=ROOT,
                   stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=True)
    admin_file = directory / 'setup-private' / 'first-access.txt'
    original_admin = admin_file.read_bytes()
    admin_token = urlsplit(original_admin.decode().strip()).fragment.split('=', 1)[1]
    previous = next(cookie for cookie in owner.cookies(origin) if cookie['name'] == SESSION)
    former = browser.new_context()
    requested = browser.new_context()
    password = secrets.token_urlsafe(24)
    try:
        # The public request must not compete with navigation in the signed-in owner's tab.
        request_page = requested.new_page()
        with TemporaryDirectory(prefix='crm-recovery-relay-') as temp, invitation_relay(Path(temp)) as (sink, certificate):
            with crm(directory, backend, origin, postgres=True, relay=(sink.server_address[1], certificate)):
                request_path = '/auth/recovery/request'
                assert api(requested, origin, '/auth/status')['emailRecoveryAvailable'] is True
                api(requested, origin, request_path, 403, data={'email': OWNER}, request_origin=alternate)
                unknown = api(requested, origin, request_path, 202, data={'email': 'conta-desconhecida@example.test'})
                known = api(requested, origin, request_path, 202, data={'email': OWNER})
                assert unknown == known == {'accepted': True}
                request_page.goto(origin + '/login', wait_until='domcontentloaded')
                help_summary = request_page.locator('#recovery-help > summary')
                expect(help_summary).to_be_visible()
                help_summary.press('Enter')
                request_page.get_by_label('Seu e-mail de acesso').fill(OWNER)
                request_page.get_by_role('button', name='Solicitar recuperação').press('Enter')
                expect(request_page.get_by_role('status')).to_contain_text('Se o e-mail estiver habilitado')
                message = smtp_message(sink, OWNER)
                assert str(message['Subject']).startswith('[CRM] Recuperação de conta')
                link = re.search(re.escape(origin) + r'/login#recovery=([a-zA-Z0-9_-]{43})',
                                 message.get_body(preferencelist=('plain',)).get_content())
                html = message.get_body(preferencelist=('html',)).get_content()
                logo = next(part for part in message.walk() if part.get_content_type() == 'image/png')
                assert logo['Content-ID'] == '<followleadz-crm-recovery@followleadz.com.br>'
                assert logo.get_content_disposition() == 'inline'
                assert logo.get_payload(decode=True) == (ROOT / 'web/brand/crm-logo-preview.png').read_bytes()
                assert 'cid:followleadz-crm-recovery@followleadz.com.br' in html
                assert 'alt="Follow Leadz CRM"' in html and 'horário de Brasília' in html
                assert link is not None and html.count('href="' + link.group() + '"') == 2
                assert admin_file.read_bytes() == original_admin
                assert len(sink.messages) == 1 and link.group(1) != admin_token
                admin_access = api(requested, origin, '/auth/setup', 202,
                                   data={'token': admin_token, 'email': OWNER, 'password': secrets.token_urlsafe(24)})
                assert admin_access['mfa']['type'] == 'authenticate'
                staged_email = 'convite-entregue-antes-do-restauro@example.test'
                invitation = api(owner, origin, '/team/invitations', 201, data={
                    'email': staged_email, 'name': 'Convite anterior à restauração', 'jobRole': 'atendente', 'permissions': ['inbox.view']
                })['invitation']
                assert invitation['deliveryStatus'] == 'sent'
                _, staged_invite = smtp_invitation_payload(sink, origin, staged_email)
                current_invitations = api(owner, origin, '/team/invitations')['invitations']
                pending = sum(item['status'] == 'pending' for item in current_invitations)

            check_restored_authentication(browser, origin, directory, backend, environment, owner, page, previous, requested,
                                          admin_access['mfa'], admin_token, link.group(1), original_admin, current_password,
                                          staged_invite, invitation['id'], pending, sink, certificate, imap_link, workflow_workspace)

            with crm(directory, backend, origin, postgres=True, relay=(sink.server_address[1], certificate)):
                page.goto(link.group(), wait_until='domcontentloaded')
                page.wait_for_url(origin + '/login')
                expect(page.locator('#confirm-password')).to_be_visible()
                login_form(page, OWNER, password, setup=True)
                confirm = page.get_by_role('button', name='Confirmar chave de acesso')
                expect(confirm).to_be_focused()
                former.add_cookies([previous])
                assert api(former, origin, '/auth/me')['user']['id'] == 'owner'
                confirm.press('Enter')
                page.wait_for_url(origin + '/')
                api(former, origin, '/auth/me', 401)
                assert not admin_file.exists()
                assert api(owner, origin, '/auth/me')['user']['id'] == 'owner'
                for token in (link.group(1), admin_token):
                    api(requested, origin, '/auth/setup', 400, data={'token': token, 'email': OWNER, 'password': password})
                api(former, origin, '/auth/login', 401, data={'email': OWNER, 'password': current_password})
                assert api(former, origin, '/auth/login', 202, data={'email': OWNER, 'password': password})['mfa']['type'] == 'authenticate'
                print('Recuperação PostgreSQL por SMTP: resposta genérica, chave existente, token único e revogação de sessão.')
    finally:
        former.close()
        requested.close()


def write_fixture_database_configuration(directory, restored, database):
    config = json.loads((directory / 'postgres-demo-writer.json').read_text(encoding='utf-8'))
    config['database'] = database
    writer = restored / 'postgres-demo-writer.json'
    writer.write_text(json.dumps(config), encoding='utf-8')
    writer.chmod(0o600)
    return config


def wait_for_fixture_database(config):
    wait_for_database = '''
import { readFileSync } from 'node:fs';
import { setTimeout as pause } from 'node:timers/promises';
import pg from 'pg';
const config = JSON.parse(readFileSync(0, 'utf8'));
const deadline = Date.now() + 20_000;
while (true) {
  const client = new pg.Client({ host: config.host, port: config.port, database: config.database,
    password: config.password, user: 'crm_runtime', connectionTimeoutMillis: 1000 });
  try { await client.connect(); await client.query('SELECT 1'); break; }
  catch { if (Date.now() > deadline) process.exitCode = 1; }
  finally { await client.end(); }
  if (process.exitCode) break;
  await pause(100);
}
'''
    subprocess.run(['node', '--input-type=module', '-e', wait_for_database], cwd=ROOT, input=json.dumps(config), encoding='utf-8',
                   stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=True)


def verify_copy_without_inbound_command(directory,environment):
    with TemporaryDirectory(prefix='crm-without-inbound-command-') as bad_temp:
        missing=Path(bad_temp)
        wait_for_fixture_database(write_fixture_database_configuration(directory,missing,'crm_auth_without_inbound_command'))
        rejected = subprocess.run(['node','src/server.js','--prepare-restored-auth'],cwd=ROOT,
                                  env={**environment,'DATA_DIR':str(missing)},capture_output=True,check=False)
        assert rejected.returncode==1 and rejected.stderr.strip()==b'RECORD_ENVELOPE_INVALID'
    print('PostgreSQL: a cópia recusou um comprovante sem as coordenadas de repetição.',flush=True)


def assert_inbox_wait_stays_held(config,workspace):
    claim_after_due = '''
import { readFileSync } from 'node:fs';
import pg from 'pg';
import { createOperationWorkflowLocalWaits } from './src/db/operations/workflow-local-waits.js';
import { withWorkspaceTransaction } from './src/db/core/postgres.js';
const {config:{host,port,database,password},workspace}=JSON.parse(readFileSync(0,'utf8'));
const pool=new pg.Pool({host,port,database,password,user:'crm_runtime',max:1,connectionTimeoutMillis:5000});
const waits=createOperationWorkflowLocalWaits({getKey(){},getActiveKey(){}});
try {
  await withWorkspaceTransaction(pool,workspace,async tx=>{
    await tx.query("SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('follow-leadz-demo-writer',0))");
    const {rows:[pending]}=await tx.query(`SELECT due_at FROM crm.operation_workflow_local_waits
      WHERE workspace_id=$1 AND state='pending' AND inbound_message_id IS NOT NULL`,[workspace]);
    if(!pending)throw Object.assign(new Error('Missing wait'),{code:'INBOX_WAIT_MISSING'});
    if(await waits.claim(tx,workspace,Number(pending.due_at)+1)){
      throw Object.assign(new Error('Held wait claimed'),{code:'INBOX_WAIT_CLAIMED'});
    }
  });
} catch(error){
  process.stderr.write(/^[A-Z0-9_]+$/.test(error.code??'') ? error.code : 'INBOX_WAIT_TEST_FAILED');
  process.exitCode=1;
} finally {await pool.end();}
'''
    result=subprocess.run(['node','--input-type=module','-e',claim_after_due],cwd=ROOT,
                          input=json.dumps({'config':config,'workspace':workspace}),encoding='utf-8',capture_output=True)
    if result.returncode!=0:
        code=result.stderr.strip()
        raise RuntimeError('Reserva da espera restaurada: '+(code if re.fullmatch(r'[A-Z0-9_]+',code) else 'DIAGNOSTICO_INDISPONIVEL'))


def check_restored_authentication(browser, origin, directory, backend, environment, owner, page, previous, requested,
                                  challenge, admin_token, email_token, admin_link_bytes, password, staged_invite,
                                  invitation_id, pending_invitations, sink, certificate, imap_link, workflow_workspace):
    # Keep the virtual authenticator in the original tab, but detach the previous application's scripts.
    page.goto('about:blank')
    with TemporaryDirectory(prefix='crm-before-recovery-') as temp:
        restored = Path(temp)
        config = write_fixture_database_configuration(directory, restored, 'crm_auth_before_recovery')
        private = restored / 'setup-private'
        private.mkdir(mode=0o700)
        capture = private / 'first-access.txt'
        capture.write_bytes(admin_link_bytes)
        capture.chmod(0o600)
        print('PostgreSQL: autenticação pronta para cópia antes do aceite.', flush=True)
        wait_for_fixture_database(config)
        verify_copy_without_inbound_command(directory,environment)
        for expected, invitations in ((2, pending_invitations), (0, 0)):
            result = subprocess.run(['node', 'src/server.js', '--prepare-restored-auth'], cwd=ROOT,
                                    env={**environment, 'DATA_DIR': str(restored)}, capture_output=True, check=True)
            assert json.loads(result.stdout) == {'emailRequestsCancelled': expected, 'invitationsRevoked': invitations, 'outboundHeld': 0,
                                                  'authenticationPrepared': True, 'whatsappCatalogs': 3,
                                                  'imap': {'verifiedGenerations': 1, 'partialGenerations': 0,
                                                           'earlierGenerations': 0, 'verifiedMessages': 4},
                                                  **({'oauthCancelled': 1, 'grantsPaused': 1, 'calendarPublicationsPaused': 1} if expected else {})}, json.loads(result.stdout)
        assert_inbox_wait_stays_held(config,workflow_workspace)
        assert not capture.exists()
        starting_cookies = owner.cookies(origin)
        stale = browser.new_context()
        try:
            with crm(restored, backend, origin, postgres=True, relay=(sink.server_address[1], certificate)):
                stale.add_cookies([previous])
                api(stale, origin, '/auth/me', 401)
                # A public, script-free asset gives the assertion the CRM origin without triggering app navigation.
                page.goto(origin + '/brand/crm-logo.svg', wait_until='load')
                api(requested, origin, '/auth/mfa/finish', 400, data={'id': challenge['id'], 'credential': native_assertion(page, challenge)})
                for token in (admin_token, email_token):
                    api(stale, origin, '/auth/setup', 400, data={'token': token, 'email': OWNER, 'password': password})
                api(stale, origin, '/invitations/inspect', 410, data=staged_invite)
                api(stale, origin, '/invitations/accept', 410, data={**staged_invite, 'password': password})
                owner.clear_cookies()
                page.goto(origin + '/login', wait_until='domcontentloaded')
                login_form(page, OWNER, password)
                verify = page.get_by_role('button', name='Confirmar chave de acesso')
                expect(verify).to_be_focused()
                verify.press('Enter')
                page.wait_for_url(origin + '/')
                assert api(owner, origin, '/auth/me')['user']['id'] == 'owner'
                assert len(api(owner, origin, '/auth/mfa/credentials')['credentials']) == 1 and len(sink.messages) == 2
                reviewed = next(item for item in api(owner, origin, '/team/invitations')['invitations'] if item['id'] == invitation_id)
                assert reviewed['status'] == 'revoked' and reviewed['deliveryStatus'] == 'sent'
                restored_channels = api(owner, origin, '/channels?includeArchived=1')
                restored_native = {item['name']: item for item in restored_channels['channels'] if item.get('native')}
                assert restored_native['WA_DATABASE_SYNTHETIC_RENAMED']['archived']
                assert restored_native['WA_DATABASE_SYNTHETIC_EDITED']['isDefault']
                assert restored_channels['archiveOnly']
                workspace, detail_path, attachment_path, contact_id, created_id = imap_link
                api(owner, origin, '/accounts/switch', data={'workspaceId': workspace})
                assert any(item['name'] == 'WA_DATABASE_SYNTHETIC_PEER' and item['isDefault']
                           for item in api(owner, origin, '/channels')['channels'])
                assert api(owner, origin, detail_path)['message']['leadId'] == contact_id
                created = api(owner, origin, '/leads/' + str(created_id))['lead']
                assert created['email'] == 'novo-imap@example.test' and created['pipeline_id']
                attachment = owner.request.get(origin + '/api' + attachment_path, ignore_https_errors=True)
                assert attachment.ok and attachment.body() == b'<h1>Arquivo de validacao</h1>'
                api(owner, origin, '/accounts/switch', data={'workspaceId': 'default'})
        finally:
            stale.close()
            page.goto('about:blank')
            owner.clear_cookies()
            owner.add_cookies(starting_cookies)
        print('Autenticação PostgreSQL restaurada: preparo repetível revogou sessão, links e desafio e preservou WebAuthn.')


def invitation_link(ctx, origin, env, permissions):
    cookies = '; '.join(f"{cookie['name']}={cookie['value']}" for cookie in ctx.cookies(origin))
    command = '''
import { readFileSync } from 'node:fs';
import { createAuth } from './src/auth/index.js';
const input = JSON.parse(readFileSync(0, 'utf8'));
const auth = createAuth({ directory: process.env.DATA_DIR, requirePrivilegedMfa: true, publicOrigin: process.env.CRM_PUBLIC_ORIGIN });
try {
  const { cookies, ...member } = input;
  const request = { crmTrustedHttps: true, headers: { cookie: cookies } };
  const invite = auth.createInvitation(member, request, { publicBaseUrl: process.env.CRM_PUBLIC_ORIGIN });
  process.stdout.write(invite.url);
} finally { auth.close(); }
'''
    payload = {'cookies': cookies, 'email': MEMBER, 'name': 'Membro Sintético', 'jobRole': 'atendente', 'permissions': permissions}
    result = subprocess.run(['node', '--input-type=module', '-e', command], input=json.dumps(payload),
                            capture_output=True, text=True, encoding='utf-8', cwd=ROOT, env=env)
    assert result.returncode == 0, 'Falha ao preparar convite no transporte sintético.'
    return result.stdout


def check_transitions(browser, origin, directory, env, owner, page, cdp, device, password):
    workspace = api(owner, origin, '/accounts', 201, data={'name': 'Empresa sintética B'})['workspace']['id']
    with closing(sqlite3.connect(directory / 'auth.sqlite')) as db:
        first_proof = db.execute("SELECT mfa_verified_at FROM auth_sessions WHERE user_id='owner'").fetchone()[0]
    first_invite = invitation_link(owner, origin, env, ['inbox.view'])
    api(owner, origin, '/accounts/switch', data={'workspaceId': workspace})
    with closing(sqlite3.connect(directory / 'auth.sqlite')) as db:
        assert db.execute("SELECT mfa_verified_at FROM auth_sessions WHERE user_id='owner'").fetchone()[0] == first_proof
    privileged_invite = invitation_link(owner, origin, env, ['team.manage'])

    member, invite_page, member_cdp, member_device = browser_session(browser, [origin])
    invite_page.goto(first_invite, wait_until='domcontentloaded')
    invite_page.locator('#invite-password').fill(password)
    invite_page.locator('#invite-password-confirm').fill(password)
    invite_page.locator('#invite-submit').press('Enter')
    invite_page.wait_for_url(origin + '/')
    member_id = api(member, origin, '/auth/me')['user']['id']
    own_workspace = api(member, origin, '/accounts', 201, data={'name': 'Empresa sintética do membro'})['workspace']['id']
    api(member, origin, '/accounts/switch', 409, data={'workspaceId': own_workspace})
    invite_page.goto(privileged_invite, wait_until='domcontentloaded')
    expect(invite_page.locator('#invite-password')).to_be_visible()
    invite_page.locator('#invite-password').fill(password)
    invite_page.locator('#invite-submit').press('Enter')
    expect(invite_page.get_by_role('button', name='Cadastrar chave de acesso')).to_be_focused()
    assert api(member, origin, '/auth/me')['user']['workspaceId'] == 'default'
    api(member, origin, '/team', 403)
    api(member, origin, '/accounts/switch', 409, data={'workspaceId': workspace})
    assert api(member, origin, '/auth/me')['user']['workspaceId'] == 'default'
    print('O convite privilegiado aceito preserva a sessão comum e não entra na nova empresa sozinho.')

    invite_page.goto(origin + '/', wait_until='domcontentloaded')
    invite_page.locator('#workspace-menu').click()
    member_account = invite_page.locator('#account-center .ac-row').filter(has_text='Empresa sintética B')
    member_account.get_by_role('button', name='Acessar conta').click()
    invite_page.wait_for_url(origin + '/login?workspace=' + workspace)
    login_form(invite_page, MEMBER, password)
    enroll = invite_page.get_by_role('button', name='Cadastrar chave de acesso')
    expect(enroll).to_be_focused()
    assert api(member, origin, '/auth/me')['user']['workspaceId'] == 'default'
    enroll.press('Enter')
    invite_page.wait_for_url(origin + '/')
    assert api(member, origin, '/auth/me')['user']['workspaceId'] == workspace
    print('A troca para a empresa privilegiada solicitou login no destino e cadastro WebAuthn antes da troca.')

    legacy = browser.new_context()
    api(legacy, origin, '/auth/login', data={'email': MEMBER, 'password': password, 'workspaceId': 'default'})
    api(owner, origin, '/accounts/switch', data={'workspaceId': 'default'})
    api(owner, origin, '/team/' + member_id, data={'permissions': ['team.manage']}, method='PATCH')
    api(legacy, origin, '/auth/me', 401)
    api(legacy, origin, '/auth/switch-user', 409, data={'userId': member_id})
    api(owner, origin, '/team/' + member_id, data={'active': False}, method='PATCH')
    assert api(member, origin, '/auth/me')['user']['workspaceId'] == workspace
    api(owner, origin, '/team/' + member_id, data={'active': True}, method='PATCH')
    api(legacy, origin, '/auth/me', 401)
    legacy.close()
    print('Uma sessão emitida só com senha foi recusada após a elevação de permissões.')

    credentials = member_cdp.send('WebAuthn.getCredentials', {'authenticatorId': member_device})['credentials']
    cdp.send('WebAuthn.addCredential', {'authenticatorId': device, 'credential': credentials[0]})
    page.goto(origin + '/', wait_until='domcontentloaded')
    page.locator('#workspace-menu').click()
    page.locator('[data-account-tab=users]').click()
    connect = page.locator('#account-center form').filter(has_text='Conectar outro usuário')
    connect.locator('input[type=email]').fill(MEMBER)
    connect.locator('input[type=password]').fill(password)
    connect.get_by_role('button', name='Conectar usuário').click()
    authenticate = page.get_by_role('button', name='Confirmar chave de acesso')
    expect(authenticate).to_be_focused()
    assert api(owner, origin, '/auth/me')['user']['id'] == 'owner'
    assert all(item['id'] != member_id for item in api(owner, origin, '/auth/connected')['accounts'])
    authenticate.press('Enter')
    expect(page.locator('#account-center').get_by_role('status')).to_contain_text('Usuário conectado.')
    assert api(owner, origin, '/auth/me')['user']['id'] == 'owner'
    # API-only switches change the session underneath an open CRM tab, which reloads on an audience mismatch.
    # Keep the same HTTPS origin and authenticator for the remaining API assertions.
    page.goto(origin + '/fixture-origin', wait_until='domcontentloaded')
    api(owner, origin, '/auth/switch-user', data={'userId': member_id})
    assert api(owner, origin, '/auth/me')['user']['id'] == member_id
    api(owner, origin, '/auth/switch-user', data={'userId': 'owner'})
    print('Conectar outro usuário exige sua própria prova e mantém o usuário ativo até a troca explícita.')

    challenge = api(owner, origin, '/auth/login', 202, data={'email': OWNER, 'password': password, 'workspaceId': 'default'})['mfa']
    credential = native_assertion(page, challenge)
    api(owner, origin, '/accounts/switch', data={'workspaceId': workspace})
    api(owner, origin, '/auth/mfa/finish', 400, data={'id': challenge['id'], 'credential': credential})
    assert api(owner, origin, '/auth/me')['user']['workspaceId'] == workspace
    print('Uma troca de empresa invalida uma confirmação pendente vinculada à sessão anterior.')
    member.close()


def check_factor_management(origin, directory, owner, page, cdp, device, password):
    original = api(owner, origin, '/auth/mfa/credentials')['credentials'][0]['id']
    api(owner, origin, '/auth/mfa/revoke', 409, data={'id': original, 'password': password})
    connected_without_aliases = {**api(owner, origin, '/auth/connected'), 'canConnect': False}

    def only_current_identity(route):
        route.fulfill(status=200, json=connected_without_aliases)

    page.route('**/api/auth/connected', only_current_identity)
    page.goto(origin + '/', wait_until='domcontentloaded')
    page.locator('#workspace-menu').click()
    page.locator('[data-account-tab=users]').click()
    section = page.locator('#account-center form').filter(has_text='Chaves de acesso')
    expect(section).to_be_visible()
    expect(page.get_by_role('button', name='Conectar usuário', exact=True)).to_have_count(0)
    expect(page.get_by_role('button', name='Sair de todos os usuários', exact=True)).to_have_count(0)
    page.unroute('**/api/auth/connected', only_current_identity)
    section.get_by_label('Sua senha').fill(password)
    section.get_by_role('button', name='Cadastrar outra chave').click()
    authenticate = page.get_by_role('button', name='Confirmar chave de acesso')
    expect(authenticate).to_be_focused()
    authenticate.press('Enter')
    register = page.get_by_role('button', name='Cadastrar chave de acesso')
    expect(register).to_be_focused()
    cdp.send('WebAuthn.removeVirtualAuthenticator', {'authenticatorId': device})
    virtual_device(cdp)
    register.press('Enter')
    expect(page.locator('#account-center').get_by_role('status')).to_contain_text('Chave de acesso cadastrada.')
    assert len(api(owner, origin, '/auth/mfa/credentials')['credentials']) == 2

    old_session = next(cookie for cookie in owner.cookies(origin) if cookie['name'] == SESSION)
    workspace = api(owner, origin, '/auth/me')['user']['workspaceId']
    stale_page = owner.new_page()
    stale_page.goto(origin + '/', wait_until='domcontentloaded')
    expect(stale_page.locator('html')).to_have_attribute('data-workspace-id', workspace)
    page.bring_to_front()
    section.get_by_label('Sua senha').fill(password)
    page.once('dialog', lambda prompt: prompt.accept())
    section.get_by_role('button', name=re.compile('Revogar chave cadastrada')).first.click()
    expect(authenticate).to_be_focused()
    authenticate.press('Enter')
    page.wait_for_url(origin + '/login?workspace=' + workspace)
    owner.add_cookies([old_session])
    api(owner, origin, '/auth/me', 401)
    stale_page.bring_to_front()
    stale_page.wait_for_url(origin + '/login?workspace=' + workspace)
    stale_page.close()
    page.bring_to_front()
    with closing(sqlite3.connect(directory / 'auth.sqlite')) as db:
        assert db.execute("SELECT COUNT(*) FROM auth_mfa_audit WHERE event='credential_revoked'").fetchone()[0] == 1
        assert db.execute("SELECT COUNT(*) FROM auth_mfa_credentials WHERE user_id='owner'").fetchone()[0] == 1
    print('Cadastro de reserva e revogação exigem prova nova, preservam uma chave e encerram sessões.')

    other_login = owner.new_page()
    other_login.goto(origin + '/login?workspace=00000000-0000-4000-8000-000000000000', wait_until='domcontentloaded')
    login_form(other_login, OWNER, password)
    other_workspace = other_login.get_by_role('link', name='Entrar em outra conta de trabalho')
    expect(other_workspace).to_be_visible()
    other_workspace.click()
    expect(other_login).to_have_url(origin + '/login')
    other_login.close()

    challenge = api(owner, origin, '/auth/login', 202, data={'email': OWNER, 'password': password})['mfa']
    credential = native_assertion(page, challenge)
    api(owner, origin, '/auth/logout-all', data={})
    api(owner, origin, '/auth/mfa/finish', 400, data={'id': challenge['id'], 'credential': credential})
    challenge = api(owner, origin, '/auth/login', 202, data={'email': OWNER, 'password': password})['mfa']
    api(owner, origin, '/auth/mfa/finish', data={'id': challenge['id'], 'credential': native_assertion(page, challenge)})
    with closing(sqlite3.connect(directory / 'auth.sqlite')) as db, db:
        db.execute("UPDATE auth_sessions SET mfa_verified_at=0 WHERE user_id='owner'")
    api(owner, origin, '/auth/me', 401)
    print('Logout global invalida um desafio em curso e uma prova de sessão expirada não concede acesso.')
    challenge = api(owner, origin, '/auth/login', 202, data={'email': OWNER, 'password': password})['mfa']
    api(owner, origin, '/auth/mfa/finish', data={'id': challenge['id'], 'credential': native_assertion(page, challenge)})
    assert api(owner, origin, '/auth/me')['user']['id'] == 'owner'


def check_security(browser, origin, alternate, directory, backend, certificate):
    password = secrets.token_urlsafe(24)
    owner, page, cdp, device = browser_session(browser, [origin, alternate])
    with crm(directory, backend, origin, setup=True) as (setup_link, env):
        endpoint = urlsplit(origin)
        client = HTTPSConnection(endpoint.hostname, endpoint.port, context=ssl.create_default_context(cadata=certificate), timeout=5)
        try:
            client.request('GET', '/api/auth/status')
            response = client.getresponse()
            assert response.status == 200 and response.getheader('Strict-Transport-Security')
        finally:
            client.close()
        page.goto(setup_link, wait_until='domcontentloaded')
        page.set_viewport_size({'width': 320, 'height': 760})
        login_form(page, OWNER, password, setup=True)
        enroll = page.get_by_role('button', name='Cadastrar chave de acesso')
        expect(enroll).to_be_focused()
        assert page.locator('.access-card').bounding_box()['width'] <= 320
        assert cookie_names(owner, origin) == {PENDING}
        api(owner, origin, '/auth/me', 401)
        api(owner, origin, '/accounts', 401)
        enroll.press('Enter')
        page.wait_for_url(origin + '/')
        assert api(owner, origin, '/auth/me')['user']['role'] == 'owner'
        assert SESSION in cookie_names(owner, origin)
        page.set_viewport_size({'width': 1440, 'height': 900})
        print('Primeiro acesso em 320 px por teclado. A chave confirmada é exigida antes do cookie do produto.')

        api(owner, origin, '/auth/logout-all', data={})
        page.goto(origin + '/login', wait_until='domcontentloaded')
        login_form(page, OWNER, password)
        verify = page.get_by_role('button', name='Confirmar chave de acesso')
        expect(verify).to_be_focused()
        old_pending = next(cookie for cookie in owner.cookies(origin) if cookie['name'] == PENDING)
        with page.expect_request(lambda request: request.url == origin + '/api/auth/mfa/finish') as attempt:
            verify.press('Enter')
        page.wait_for_url(origin + '/')
        proof = attempt.value.post_data_json
        owner.add_cookies([old_pending])
        api(owner, origin, '/auth/mfa/finish', 400, data=proof)
        with closing(sqlite3.connect(directory / 'auth.sqlite')) as db:
            assert not db.execute('SELECT 1 FROM auth_mfa_challenges WHERE id=?', (proof['id'],)).fetchone()
        print('Login com WebAuthn válido. O mesmo desafio não pode ser usado novamente.')

        def start_login(ctx=owner):
            return api(ctx, origin, '/auth/login', 202, data={'email': OWNER, 'password': password})['mfa']

        challenge = start_login()
        with closing(sqlite3.connect(directory / 'auth.sqlite')) as db, db:
            db.execute('UPDATE auth_mfa_challenges SET expires_at=0 WHERE id=?', (challenge['id'],))
        api(owner, origin, '/auth/mfa/finish', 400, data={'id': challenge['id'], 'credential': native_assertion(page, challenge)})

        challenge = start_login()
        cdp.send('WebAuthn.setUserVerified', {'authenticatorId': device, 'isUserVerified': False})
        credential = native_assertion(page, challenge, user_verification='discouraged')
        api(owner, origin, '/auth/mfa/finish', 400, data={'id': challenge['id'], 'credential': credential})
        cdp.send('WebAuthn.setUserVerified', {'authenticatorId': device, 'isUserVerified': True})

        challenge = start_login()
        page.goto(alternate + '/fixture-origin')
        foreign = native_assertion(page, challenge)
        api(owner, origin, '/auth/mfa/finish', 403, data={'id': challenge['id'], 'credential': foreign}, request_origin=alternate)
        api(owner, origin, '/auth/mfa/finish', 400, data={'id': challenge['id'], 'credential': foreign})
        print('Provas vencidas, sem verificação de usuário e de outra origem HTTPS foram recusadas.')

        page.goto(origin + '/login', wait_until='domcontentloaded')
        challenge = start_login()
        credential = native_assertion(page, challenge)
        other = browser.new_context()
        api(other, origin, '/auth/mfa/finish', 400, data={'id': challenge['id'], 'credential': credential})
        other.close()
        api(owner, origin, '/auth/mfa/finish', data={'id': challenge['id'], 'credential': credential})
        with closing(sqlite3.connect(directory / 'auth.sqlite')) as db:
            assert db.execute('SELECT COUNT(*) FROM auth_mfa_credentials').fetchone()[0] == 1
            assert db.execute("SELECT COUNT(*) FROM auth_mfa_audit WHERE event='proof_rejected'").fetchone()[0] >= 3
        print('A prova permanece vinculada ao navegador que iniciou a confirmação.')

        check_transitions(browser, origin, directory, env, owner, page, cdp, device, password)
        check_factor_management(origin, directory, owner, page, cdp, device, password)

    subprocess.run(['node', 'src/auth/reset.mjs', '--confirm'], cwd=ROOT, env=env,
                   stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=True)
    with crm(directory, backend, origin, setup=True) as (setup_link, _):
        api(owner, origin, '/auth/me', 401)
        page.goto(setup_link, wait_until='domcontentloaded')
        login_form(page, OWNER, secrets.token_urlsafe(24), setup=True)
        expect(page.get_by_role('button', name='Confirmar chave de acesso')).to_be_focused()
        api(owner, origin, '/auth/me', 401)
        page.get_by_role('button', name='Confirmar chave de acesso').press('Enter')
        page.wait_for_url(origin + '/')
        assert api(owner, origin, '/auth/me')['user']['id'] == 'owner'
        with closing(sqlite3.connect(directory / 'auth.sqlite')) as db:
            assert db.execute("SELECT COUNT(*) FROM auth_mfa_audit WHERE event='password_recovery_prepared' AND operation='local_cli'").fetchone()[0] == 1
        print('A recuperação da senha revogou o cookie e exigiu a chave já cadastrada.')
    owner.close()


def check_owner_totp(browser, origin, alternate, directory, backend, password):
    seed = secrets.token_bytes(20)
    key_file = directory / 'owner-authenticator.json'
    key_file.touch(mode=0o600)
    key_file.write_text(json.dumps({'secret': base64.b32encode(seed).decode()}), encoding='utf-8')

    def code_at(step):
        value = hmac_digest(seed, step.to_bytes(8, 'big'), 'sha1')
        offset = value[-1] & 15
        return f"{(int.from_bytes(value[offset:offset + 4], 'big') & 0x7fffffff) % 1_000_000:06d}"

    login = {'email': OWNER, 'password': password}
    with browser.new_context(viewport={'width': 390, 'height': 820}) as account, browser.new_context() as parallel:
        with crm(directory, backend, origin, postgres=True, owner_totp=key_file):
            page = account.new_page()
            page.goto(origin + '/login', wait_until='domcontentloaded')
            login_form(page, OWNER, password)
            field = page.get_by_label('Código do autenticador')
            expect(field).to_be_focused()
            assert page.evaluate('document.documentElement.scrollWidth <= window.innerWidth')
            api(account, origin, '/auth/me', 401)
            challenge = api(parallel, origin, '/auth/login', 202, data=login)['mfa']
            assert challenge['type'] == 'totp' and 'publicKey' not in challenge
            seconds = time.time() % 30
            if seconds > 14:
                time.sleep(30 - seconds + .1)
            step = int(time.time()) // 30 - 1
            code = code_at(step)
            proof = {'id': challenge['id'], 'code': code}
            api(parallel, origin, '/auth/mfa/finish', 403, data=proof, request_origin=alternate)
            field.fill(code)
            field.press('Enter')
            page.wait_for_url(origin + '/')
            assert api(account, origin, '/auth/me')['user']['id'] == 'owner'
            api(account, origin, '/auth/mfa/credentials', 409)
            api(parallel, origin, '/auth/mfa/finish', 400, data=proof)
            api(parallel, origin, '/auth/me', 401)
        with crm(directory, backend, origin, postgres=True, owner_totp=key_file) as (_, environment):
            assert api(account, origin, '/auth/me')['user']['id'] == 'owner'
            challenge = api(parallel, origin, '/auth/login', 202, data=login)['mfa']
            assert int(time.time()) // 30 - step == 1
            api(parallel, origin, '/auth/mfa/finish', 400, data={'id': challenge['id'], 'code': code})
        subprocess.run(['node', 'src/server.js', '--prepare-demo-auth-recovery'], cwd=ROOT, env=environment,
                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=True)
        new_password = secrets.token_urlsafe(24)
        with crm(directory, backend, origin, postgres=True, owner_totp=key_file) as (link, _):
            assert link.startswith(origin + '/login#recovery=')
            recovery_page = parallel.new_page()
            recovery_page.goto(link, wait_until='domcontentloaded')
            login_form(recovery_page, OWNER, new_password, setup=True)
            recovery_field = recovery_page.get_by_label('Código do autenticador')
            expect(recovery_field).to_be_focused()
            recovery_field.fill(code_at(int(time.time()) // 30))
            recovery_field.press('Enter')
            recovery_page.wait_for_url(origin + '/')
            assert api(parallel, origin, '/auth/me')['user']['id'] == 'owner'
            api(account, origin, '/auth/me', 401)
            api(account, origin, '/auth/login', 401, data=login)
        with crm(directory, backend, origin, postgres=True):
            api(parallel, origin, '/auth/me', 401)
    key_file.unlink()
    print('HTTPS PostgreSQL: titular usou aplicativo, recusou outra origem e repetição após reinício e recuperou o acesso pelo operador.')
    return new_password


def check_postgres_security(browser, origin, alternate, directory, backend, certificate):
    password = secrets.token_urlsafe(24)
    directory.mkdir(mode=0o700)
    subprocess.run(['node', 'tests/fixtures/postgres-webauthn-browser-seed.mjs', str(directory)], cwd=ROOT,
                   input=json.dumps({'email': OWNER, 'ownerPassword': password}), encoding='utf-8', check=True)
    password = check_owner_totp(browser, origin, alternate, directory, backend, password)
    owner, page, _, _ = browser_session(browser, [origin, alternate])
    try:
        with crm(directory, backend, origin, postgres=True) as (_, environment):
            endpoint = urlsplit(origin)
            trusted = ssl.create_default_context(cadata=certificate)
            with closing(HTTPSConnection(endpoint.hostname, endpoint.port, context=trusted, timeout=5)) as client:
                client.request('GET', '/api/auth/status')
                response = client.getresponse()
                assert response.status == 200 and response.getheader('Strict-Transport-Security')
                response.read()
                client.request('GET', '/health/postgres')
                assert client.getresponse().status == 404
            with closing(HTTPConnection('127.0.0.1', backend, timeout=5)) as client:
                client.request('GET', '/health/postgres')
                response = client.getresponse()
                assert response.status == 204
                response.read()
                client.request('GET', '/api/auth/status', headers={'Host': endpoint.netloc})
                assert client.getresponse().status == 403

            page.set_viewport_size({'width': 390, 'height': 820})
            page.goto(origin + '/login', wait_until='domcontentloaded')
            login_form(page, OWNER, password)
            enrollment = page.get_by_role('button', name='Cadastrar chave de acesso')
            expect(enrollment).to_be_focused()
            assert cookie_names(owner, origin) == {PENDING}
            api(owner, origin, '/auth/me', 401)
            enrollment.press('Enter')
            page.wait_for_url(origin + '/')
            assert api(owner, origin, '/auth/me')['user']['id'] == 'owner'
            assert len(api(owner, origin, '/auth/mfa/credentials')['credentials']) == 1
            session = next(cookie for cookie in owner.cookies(origin) if cookie['name'] == SESSION)
            assert session['secure'] and session['httpOnly'] and session['sameSite'] == 'Strict'
            api(owner, origin, '/auth/login', 403, data={'email': OWNER, 'password': password}, request_origin=alternate)
            print('HTTPS PostgreSQL: Chromium registrou a chave e o cookie Secure exigiu confirmação.')

        with crm(directory, backend, origin, postgres=True):
            assert api(owner, origin, '/auth/me')['user']['id'] == 'owner'
            page.set_viewport_size({'width': 1440, 'height': 900})
            challenge = api(owner, origin, '/auth/login', 202, data={'email': OWNER, 'password': password})['mfa']
            assert challenge['type'] == 'authenticate'
            page.goto(alternate + '/fixture-origin')
            wrong_origin = native_assertion(page, challenge)
            api(owner, origin, '/auth/mfa/finish', 400, data={'id': challenge['id'], 'credential': wrong_origin})
            assert api(owner, origin, '/auth/me')['user']['id'] == 'owner'

        subprocess.run(['node', 'src/server.js', '--prepare-demo-auth-recovery'], env=environment, cwd=ROOT,
                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=True)
        private_link = directory / 'setup-private' / 'first-access.txt'
        recovery = private_link.read_text(encoding='utf-8').strip()
        assert private_link.stat().st_mode & 0o077 == 0 and recovery.startswith(origin + '/login#recovery=')
        new_password = secrets.token_urlsafe(24)
        with crm(directory, backend, origin, postgres=True):
            page.goto(recovery, wait_until='domcontentloaded')
            login_form(page, OWNER, new_password, setup=True)
            verify = page.get_by_role('button', name='Confirmar chave de acesso')
            expect(verify).to_be_focused()
            verify.press('Enter')
            page.wait_for_url(origin + '/')
            assert api(owner, origin, '/auth/me')['user']['id'] == 'owner'
            former = browser.new_context()
            try:
                former.add_cookies([session])
                api(former, origin, '/auth/me', 401)
                former.clear_cookies()
                api(former, origin, '/auth/login', 401, data={'email': OWNER, 'password': password})
                current = api(former, origin, '/auth/login', 202, data={'email': OWNER, 'password': new_password})
                assert current['mfa']['type'] == 'authenticate' and cookie_names(former, origin) == {PENDING}
            finally:
                former.close()
            assert not any(directory.rglob('*.sqlite*'))
            print('HTTPS PostgreSQL: origem diferente recusada, chave preservada e sessão anterior revogada.')
        check_postgres_outbound_email(origin, directory, backend, owner, page)
        check_postgres_workflow_resume(origin, directory, backend, owner, page, new_password)
        check_postgres_ad_conversion_intents(origin, directory, backend, owner, page)
        imap_link = check_postgres_imap_inbox(origin, directory, backend, owner)
        check_postgres_whatsapp_configuration(origin, directory, backend, owner, page, imap_link[0], certificate)
        check_postgres_whatsapp_outbox(origin, directory, backend, owner, imap_link[0])
        check_postgres_oauth_validation(origin, directory, backend, owner, imap_link[0], certificate)
        check_postgres_calendar_validation(origin, directory, backend, owner, imap_link[0], certificate)
        check_postgres_workflow_https(origin, directory, backend, owner, imap_link[0])
        check_postgres_invitation_smtp(browser, origin, directory, backend, certificate, owner, page)
        input_scope = check_postgres_workflow_input(browser, origin, directory, backend, owner, certificate, imap_link[0])
        check_postgres_workflow_input_waits(origin,directory,backend,owner,page,certificate,environment,new_password,input_scope)
        check_postgres_workflow_inbox(origin, directory, backend, owner, imap_link[0], input_scope)
        check_postgres_workflow_inbox_waits(origin, directory, backend, owner, input_scope[0])
        check_postgres_inbox_wait_resume(origin, directory, backend, owner, page, environment, new_password, input_scope[0], imap_link[0])
        check_postgres_email_recovery(browser, origin, alternate, directory, backend, environment, owner, page, new_password, imap_link, input_scope[0])
    finally:
        owner.close()


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--chromium', default=shutil.which('chromium'))
    parser.add_argument('--postgres', action='store_true')
    args = parser.parse_args()
    with TemporaryDirectory(prefix='crm-mfa-') as temp, sync_playwright() as playwright:
        directory = Path(temp)
        backend = spare_port()
        hostname = 'crm.webauthn.test' if args.postgres else 'localhost'
        with tls_fixture(directory, backend, hostname) as (origin, pin, certificate), tls_fixture(directory, backend, hostname) as (alternate, alternate_pin, _):
            browser_env = {**os.environ, 'XDG_CONFIG_HOME': str(directory / 'browser-config'),
                           'XDG_CACHE_HOME': str(directory / 'browser-cache')}
            browser_env.pop('CRM_TEST_PG_PASSWORD', None)
            browser = playwright.chromium.launch(executable_path=args.chromium, env=browser_env,
                                                 args=[f'--ignore-certificate-errors-spki-list={pin},{alternate_pin}'])
            try:
                journey = check_postgres_security if args.postgres else check_security
                journey(browser, origin, alternate, directory / 'data', backend, certificate)
            except BrowserError as error:
                steps = ' → '.join(f'{frame.name}:{frame.lineno}' for frame in extract_tb(error.__traceback__)
                                   if frame.filename == __file__)
                message = re.sub(r'([?#&](?:setup|token|recovery|code|state|ticket)=)[A-Za-z0-9_.%-]+', r'\1[oculto]', str(error))
                raise RuntimeError(f'{steps}\n{message}') from None
            finally:
                browser.close()
