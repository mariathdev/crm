"""Loopback HTTPS receiver for synthetic conversion bodies."""

import json
import ssl
import threading
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer


@contextmanager
def conversion_relay(certificate, key):
    messages = []
    lock = threading.Lock()
    wrong_receipt = threading.Event()
    allow_receipt = threading.Event()
    allow_receipt.set()

    class Receiver(BaseHTTPRequestHandler):
        def log_message(self, *_):
            pass

        def do_POST(self):
            if self.path not in ('/validation/meta/purchase', '/validation/google/conversions'):
                self.send_error(404)
                return
            try:
                size = int(self.headers.get('Content-Length', '0'))
                if not 1 <= size <= 4096:
                    raise ValueError
                body = json.loads(self.rfile.read(size))
                event_id = self.headers['Idempotency-Key']
                if not event_id:
                    raise ValueError
            except (ValueError, UnicodeError):
                self.send_error(400)
                return
            with lock:
                messages.append((self.path, event_id, body))
            if not allow_receipt.wait(7):
                return
            payload = json.dumps({'accepted': True, 'eventId': 'wrong-event' if wrong_receipt.is_set() else event_id}).encode()
            try:
                self.send_response(200)
                self.send_header('Content-Type', 'application/json')
                self.send_header('Content-Length', str(len(payload)))
                self.end_headers()
                self.wfile.write(payload)
            except (BrokenPipeError, ConnectionResetError, ssl.SSLError):
                pass

    tls = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    tls.load_cert_chain(certificate, key)
    with ThreadingHTTPServer(('127.0.0.1', 0), Receiver) as server:
        server.socket = tls.wrap_socket(server.socket, server_side=True)
        worker = threading.Thread(target=server.serve_forever, daemon=True)
        worker.start()
        try:
            yield server.server_address[1], messages, wrong_receipt, allow_receipt
        finally:
            server.shutdown()
            worker.join()
