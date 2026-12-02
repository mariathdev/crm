"""Pinned local HTTPS receivers for PostgreSQL publication journeys."""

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
calendar_coordinates = {'publicationId', 'attemptId', 'workspaceId', 'eventId', 'revision',
               'connectionId', 'registrationRevision', 'resourceId'}


@contextmanager
def local_validation_receiver(directory, name, path, apply):
    certificate = Path(directory) / f'{name}-validation-cert.pem'
    key = Path(directory) / f'{name}-validation-key.pem'
    subprocess.run(['openssl', 'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
                    '-keyout', str(key), '-out', str(certificate), '-subj', '/CN=localhost',
                    '-addext', 'subjectAltName=IP:127.0.0.1'], check=True,
                   stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    key.chmod(0o600)
    certificate.chmod(0o600)
    tls = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    tls.load_cert_chain(certificate, key)
    changed = Condition()
    received = []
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
                if (self.path != path or self.headers.get('Content-Type') != 'application/json' or not 0 < length <= 4096):
                    raise ValueError()
                data = json.loads(self.rfile.read(length))
                with changed:
                    reply, reference = apply(data, self.headers.get('Idempotency-Key'))
                    received.append((data, reference))
                    changed.notify_all()
            except (ValueError, KeyError, TypeError, UnicodeError):
                self.send_error(400)
                return
            if drop_reply.is_set():
                drop_reply.clear()
                self.close_connection = True
                return
            body = json.dumps(reply).encode()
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


def calendar_validation_receiver(directory, workspace, resource):
    applied = {}

    def apply(data, command_id):
        if not isinstance(data, dict) or data.get('status') not in {'scheduled', 'tentative', 'cancelled'}:
            raise ValueError()
        expected = calendar_coordinates | {'previousReference', 'status'}
        if data['status'] != 'cancelled':
            expected |= {'title', 'start', 'end', 'timezone'}
            if not isinstance(data.get('title'), str) or not data['title'].startswith('Reunião de validação'):
                raise ValueError()
        if (set(data) != expected or data['workspaceId'] != workspace or data['resourceId'] != resource
                or data['publicationId'] != command_id or not all(
                    isinstance(data[field], str) and uuid.fullmatch(data[field])
                    for field in calendar_coordinates - {'workspaceId', 'revision', 'resourceId'})
                or not isinstance(data['revision'], str) or not re.fullmatch(r'[1-9][0-9]{0,18}', data['revision'])):
            raise ValueError()
        revision = int(data['revision'])
        old, reference = applied.get(data['eventId'], (0, None))
        if data['previousReference'] != reference or revision != old + 1:
            raise ValueError()
        reference = reference or 'calendar-validation-' + uuid4().hex
        applied[data['eventId']] = revision, reference
        return ({field: data[field] for field in calendar_coordinates} |
                {'accepted': True, 'providerReference': reference}), reference

    return local_validation_receiver(directory, 'calendar', '/validation/calendar/publication', apply)


def workflow_validation_receiver(directory, workspace):
    accepted = set()
    coordinates = {'id', 'workspaceId', 'attemptId', 'connectionId', 'registrationRevision', 'signal'}

    def apply(data, command_id):
        if (not isinstance(data, dict) or set(data) != coordinates or data['workspaceId'] != workspace
                or data['id'] != command_id or data['id'] in accepted or data['signal'] != 'qualification.validation'
                or not all(isinstance(data[field], str) and uuid.fullmatch(data[field])
                           for field in coordinates - {'workspaceId', 'signal'})):
            raise ValueError()
        accepted.add(data['id'])
        reference = 'workflow-validation-' + uuid4().hex
        return data | {'accepted': True, 'reference': reference}, reference

    return local_validation_receiver(directory, 'workflow', '/validation/workflow/effect', apply)
