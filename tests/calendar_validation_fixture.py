"""Local HTTPS receiver for the PostgreSQL calendar publication journey."""

from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
import json
import re
import ssl
import subprocess
from threading import Condition, Event, Thread
from uuid import uuid4


uuid = re.compile(r'[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}')
coordinates = {'publicationId', 'attemptId', 'workspaceId', 'eventId', 'revision',
               'connectionId', 'registrationRevision', 'resourceId'}


@contextmanager
def calendar_validation_receiver(directory, workspace, resource):
    certificate = Path(directory) / 'calendar-validation-cert.pem'
    key = Path(directory) / 'calendar-validation-key.pem'
    subprocess.run(['openssl', 'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
                    '-keyout', str(key), '-out', str(certificate), '-subj', '/CN=localhost',
                    '-addext', 'subjectAltName=IP:127.0.0.1'], check=True,
                   stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    key.chmod(0o600)
    certificate.chmod(0o600)
    tls = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    tls.load_cert_chain(certificate, key)
    changed = Condition()
    applied, received = {}, []
    drop_reply = Event()
    pause_tls, tls_started, resume_tls, tls_ready = Event(), Event(), Event(), Event()
    calls = []

    class LocalServer(ThreadingHTTPServer):
        def get_request(self):
            stream, client = super().get_request()
            try:
                held = pause_tls.is_set()
                if held:
                    pause_tls.clear()
                    tls_started.set()
                    if not resume_tls.wait(4):
                        raise TimeoutError()
                connection = tls.wrap_socket(stream, server_side=True)
                if held:
                    tls_ready.set()
                return connection, client
            except OSError:
                stream.close()
                raise

    class Receiver(BaseHTTPRequestHandler):
        def log_message(self, *_):
            pass

        def do_POST(self):
            calls.append(self.headers.get('Idempotency-Key'))
            try:
                length = int(self.headers.get('Content-Length', '0'))
                if (self.path != '/validation/calendar/publication'
                        or self.headers.get('Content-Type') != 'application/json' or not 0 < length <= 4096):
                    raise ValueError()
                data = json.loads(self.rfile.read(length))
                if not isinstance(data,dict) or data.get('status') not in {'scheduled','tentative','cancelled'}:
                    raise ValueError()
                expected = coordinates | {'previousReference', 'status'}
                if data['status']!='cancelled':
                    expected |= {'title','start','end','timezone'}
                    if not isinstance(data.get('title'),str) or not data['title'].startswith('Reunião de validação'):
                        raise ValueError()
                if (set(data) != expected or data['workspaceId'] != workspace
                        or data['resourceId'] != resource or data['publicationId'] != self.headers.get('Idempotency-Key')
                        or not all(isinstance(data[field],str) and uuid.fullmatch(data[field])
                                   for field in coordinates - {'workspaceId', 'revision', 'resourceId'})
                        or not isinstance(data['revision'],str) or not re.fullmatch(r'[1-9][0-9]{0,18}',data['revision'])):
                    raise ValueError()
            except (ValueError, KeyError, TypeError, UnicodeError):
                self.send_error(400)
                return
            with changed:
                previous = applied.get(data['eventId'])
                revision = int(data['revision'])
                if previous is None:
                    if data['previousReference'] is not None or revision != 1:
                        self.send_error(409)
                        return
                    reference = 'calendar-validation-' + uuid4().hex
                else:
                    old, reference = previous
                    if data['previousReference'] != reference or revision != old + 1:
                        self.send_error(409)
                        return
                applied[data['eventId']] = revision, reference
                received.append((data, reference))
                changed.notify_all()
            if drop_reply.is_set():
                drop_reply.clear()
                self.close_connection = True
                return
            body = json.dumps({field:data[field] for field in coordinates} |
                              {'accepted': True,'providerReference':reference}).encode()
            self.send_response(200)
            self.send_header('Content-Type', 'application/json')
            self.send_header('Content-Length', str(len(body)))
            self.end_headers()
            self.wfile.write(body)

    def wait_count(expected, timeout=12):
        with changed:
            return changed.wait_for(lambda: len(received)>=expected, timeout=timeout)

    with LocalServer(('127.0.0.1',0),Receiver) as server:
        thread = Thread(target=server.serve_forever,daemon=True)
        thread.start()
        try:
            yield server.server_address[1], certificate, received, drop_reply, wait_count, (pause_tls,tls_started,resume_tls,tls_ready,calls)
        finally:
            resume_tls.set()
            server.shutdown()
            thread.join()
