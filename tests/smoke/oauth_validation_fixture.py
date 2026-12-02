from base64 import urlsafe_b64encode
from contextlib import contextmanager
from hashlib import sha256
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
import json
import secrets
import ssl
import subprocess
from threading import Event, Lock, Thread
from urllib.parse import parse_qs, urlencode, urlsplit


@contextmanager
def oauth_validation_provider(directory, origin):
    certificate = Path(directory) / 'oauth-provider-certificate.pem'
    key = Path(directory) / 'oauth-provider-key.pem'
    subprocess.run(['openssl', 'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
                    '-keyout', str(key), '-out', str(certificate), '-subj', '/CN=localhost',
                    '-addext', 'subjectAltName=IP:127.0.0.1'],
                   check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    key.chmod(0o600)
    tls = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    tls.load_cert_chain(certificate, key)
    client_id = 'follow-leadz-local-validation'
    redirect = origin + '/oauth/callback/google'
    pending, received = {}, []
    access_tokens, calendars_received = set(), []
    delay_calendar, calendar_received, resume_calendar = Event(), Event(), Event()
    invalid_calendar = Event()
    account = 'OAUTH_SYNTHETIC_CALENDAR_ACCOUNT'
    lock = Lock()
    pause, handshake, resume, drop_reply = Event(), Event(), Event(), Event()
    pause_reply, reply_waiting, resume_reply = Event(), Event(), Event()

    class TlsIssuerServer(ThreadingHTTPServer):
        def get_request(self):
            stream, client = super().get_request()
            try:
                if pause.is_set():
                    pause.clear()
                    handshake.set()
                    if not resume.wait(4):
                        raise TimeoutError()
                return tls.wrap_socket(stream, server_side=True), client
            except OSError:
                stream.close()
                raise

    class Issuer(BaseHTTPRequestHandler):
        def log_message(self, *_):
            pass

        def do_GET(self):
            url = urlsplit(self.path)
            if url.path == '/calendars' and not url.query:
                self.list_calendars()
                return
            expected = {'response_type': 'code', 'client_id': client_id, 'redirect_uri': redirect,
                        'scope': 'calendar.validation', 'code_challenge_method': 'S256'}
            try:
                data = parse_qs(url.query, max_num_fields=8, strict_parsing=True)
            except ValueError:
                self.send_error(400)
                return
            if url.path != '/authorize' or set(data) != set(expected) | {'state', 'code_challenge'} or any(
                    data.get(name) != [value] for name, value in expected.items()):
                self.send_error(400)
                return
            state, challenge = data['state'], data['code_challenge']
            if len(state) != 1 or len(challenge) != 1 or len(challenge[0]) != 43:
                self.send_error(400)
                return
            code = secrets.token_urlsafe(32)
            with lock:
                pending[code] = challenge[0]
            self.send_response(302)
            self.send_header('Location', redirect + '?' + urlencode({
                'code': code, 'state': state[0], 'iss': f'https://127.0.0.1:{self.server.server_address[1]}' }))
            self.send_header('Cache-Control', 'no-store')
            self.end_headers()

        def list_calendars(self):
            with lock:
                accepted = self.headers.get('Authorization') in access_tokens
                calendars_received.append(accepted)
            if not accepted:
                self.send_error(401)
                return
            if delay_calendar.is_set():
                delay_calendar.clear()
                calendar_received.set()
                if not resume_calendar.wait(4):
                    self.close_connection = True
                    return
            calendars = [{'id': 'crm-validation-calendar', 'name': 'Agenda de validação', 'timezone': 'America/Sao_Paulo'}]
            if invalid_calendar.is_set():
                invalid_calendar.clear()
                calendars.append(calendars[0])
            body = json.dumps({'accountId': account, 'calendars': calendars}).encode()
            self.send_response(200)
            self.send_header('Content-Type', 'application/json')
            self.send_header('Content-Length', str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def do_POST(self):
            if self.path != '/token' or self.headers.get('Content-Type') != 'application/x-www-form-urlencoded':
                self.send_error(400)
                return
            try:
                length = int(self.headers.get('Content-Length', '0'))
                if not 0 < length <= 4096:
                    raise ValueError()
                data = parse_qs(self.rfile.read(length).decode('utf-8'), max_num_fields=5, strict_parsing=True)
                if set(data) != {'grant_type', 'client_id', 'redirect_uri', 'code', 'code_verifier'} or any(
                        len(value) != 1 for value in data.values()):
                    raise ValueError()
            except (ValueError, UnicodeError):
                self.send_error(400)
                return
            computed = urlsafe_b64encode(sha256(data['code_verifier'][0].encode()).digest()).decode().rstrip('=')
            with lock:
                accepted = (data['client_id'] == [client_id] and data['grant_type'] == ['authorization_code']
                            and data['redirect_uri'] == [redirect] and pending.get(data['code'][0]) == computed)
                received.append(accepted)
                if accepted:
                    del pending[data['code'][0]]
            if not accepted:
                self.send_error(400)
                return
            if drop_reply.is_set():
                drop_reply.clear()
                self.close_connection = True
                return
            if pause_reply.is_set():
                pause_reply.clear()
                reply_waiting.set()
                if not resume_reply.wait(4):
                    self.close_connection = True
                    return
            access_token = secrets.token_urlsafe(32)
            with lock:
                access_tokens.add('Bearer ' + access_token)
            body = json.dumps({'accepted': True, 'challenge': computed, 'authorization': {
                'accountId': account,
                'scopes': ['calendar.validation'],
                'accessToken': access_token,
                'refreshToken': secrets.token_urlsafe(32),
                'expiresIn': 600
            }}).encode()
            self.send_response(200)
            self.send_header('Content-Type', 'application/json')
            self.send_header('Content-Length', str(len(body)))
            self.end_headers()
            self.wfile.write(body)

    with TlsIssuerServer(('127.0.0.1', 0), Issuer) as server:
        worker = Thread(target=server.serve_forever, daemon=True)
        worker.start()
        try:
            yield (server.server_address[1], certificate, received,
                   (pause, handshake, resume, drop_reply, pause_reply, reply_waiting, resume_reply),
                   (calendars_received, delay_calendar, calendar_received, resume_calendar, invalid_calendar))
        finally:
            resume.set()
            resume_reply.set()
            resume_calendar.set()
            server.shutdown()
            worker.join()
