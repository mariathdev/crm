"""Private loopback STARTTLS sink for the CRM browser fixtures."""

from email import policy
from email.parser import BytesParser
import socketserver
import ssl
import threading


class SmtpSink(socketserver.ThreadingTCPServer):
    allow_reuse_address = True
    daemon_threads = True

    def __init__(self, tls_context):
        self.tls_context = tls_context
        self.messages = []
        self.mail_from_count = 0
        self.reject = False
        self.drop_ack = False
        self.ack_gate = None
        self.starttls_gate = None
        self.starttls_started = threading.Event()
        self.starttls_complete = threading.Event()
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
                    gate = self.server.starttls_gate
                    if gate is not None:
                        self.server.starttls_started.set()
                        if not gate.wait(4):
                            return
                    connection = self.server.tls_context.wrap_socket(connection, server_side=True)
                    if gate is not None:
                        self.server.starttls_complete.set()
                    self.request = connection
                    secure = True
                elif verb in (b'MAIL', b'RCPT'):
                    if verb == b'MAIL':
                        with self.server.lock:
                            self.server.mail_from_count += 1
                    reply('550 Recipient rejected by isolated QA sink' if self.server.reject and verb == b'RCPT' else '250 Accepted')
                elif verb == b'DATA':
                    drop_ack = self.server.drop_ack
                    ack_gate = self.server.ack_gate
                    reply('354 End with a dot')
                    data = bytearray()
                    while True:
                        item = line()
                        if not item:
                            return
                        if item == b'.\r\n':
                            break
                        data.extend(item[1:] if item.startswith(b'..') else item)
                    with self.server.lock:
                        self.server.messages.append(BytesParser(policy=policy.default).parsebytes(bytes(data)))
                    if drop_ack or (ack_gate and not ack_gate.wait(12)):
                        return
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
