import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { createServer } from 'node:tls';
import { createSyntheticImapSampler } from '../../src/db/email/imap-validation.js';

export async function tlsFixture(directory, initialMessages) {
  const keyPath = join(directory, 'mail-key.pem');
  const certificatePath = join(directory, 'mail-cert.pem');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=127.0.0.1',
    '-addext', 'subjectAltName=IP:127.0.0.1', '-keyout', keyPath, '-out', certificatePath], { stdio: 'ignore' });
  const certificate = await readFile(certificatePath);
  const password = randomBytes(32).toString('base64url');
  const control = { uidValidity: 41, nextUid: Math.max(0, ...initialMessages.map(([uid]) => uid)) + 1, messages: initialMessages,
    interrupted: false, incomplete: false, readOnly: 0, authenticated: 0, fetches: [] };
  const connections = new Set();
  const service = createServer({ key: await readFile(keyPath), cert: certificate }, socket => {
    connections.add(socket);
    socket.on('error', () => {});
    socket.on('close', () => connections.delete(socket));
    socket.write('* OK Caixa de ensaio\r\n');
    socket.setEncoding('utf8');
    let pending = '', authenticated = false;
    socket.on('data', chunk => {
      pending += chunk;
      let end;
      while ((end = pending.indexOf('\r\n')) !== -1) {
        const line = pending.slice(0, end);
        pending = pending.slice(end + 2);
        const [, tag, command, argument = ''] = /^(\w+)\s+(\w+)(?:\s+(.*))?$/.exec(line) ?? [];
        const reply = (status, text) => socket.write(`${tag} ${status} ${text}\r\n`);
        if (command === 'CAPABILITY') {
          socket.write('* CAPABILITY IMAP4rev1\r\n');
          reply('OK', 'CAPABILITY');
        } else if (command === 'LOGIN' && argument.replaceAll('"', '') === 'crm-imap@example.test ' + password) {
          authenticated = true;
          control.authenticated += 1;
          reply('OK', 'LOGIN');
        } else if (command === 'LOGOUT') {
          socket.end(`* BYE Fim\r\n${tag} OK LOGOUT\r\n`);
        } else if (!authenticated) {
          reply('NO', 'Autenticação inválida');
        } else if (command === 'LIST') {
          socket.write('* LIST (\\Noselect) "/" ""\r\n');
          reply('OK', 'LIST');
        } else if (command === 'EXAMINE' && argument.replaceAll('"', '') === 'INBOX') {
          control.readOnly += 1;
          socket.write(`* FLAGS (\\Seen)\r\n* ${control.messages.length} EXISTS\r\n* 0 RECENT\r\n`
            + `* OK [UIDVALIDITY ${control.uidValidity}] geração\r\n* OK [UIDNEXT ${control.nextUid}] próximo\r\n`);
          reply('OK', '[READ-ONLY] EXAMINE');
        } else if (command === 'UID' && /^SEARCH UID \d+:\d+$/.test(argument)) {
          const [, start, stop] = /^SEARCH UID (\d+):(\d+)$/.exec(argument);
          const matching = control.messages.filter(([uid]) => uid >= Number(start) && uid <= Number(stop));
          socket.write(`* SEARCH${matching.map(([uid]) => ' ' + uid).join('')}\r\n`);
          reply('OK', 'SEARCH');
        } else if (command === 'UID' && /^FETCH [\d,:]+ /.test(argument)) {
          const [, spec, fields] = /^FETCH ([\d,:]+) (.*)$/.exec(argument);
          const includes = uid => spec.split(',').some(range => {
            const [start, stop = start] = range.split(':').map(Number);
            return uid >= start && uid <= stop;
          });
          const body = /BODY\.PEEK\[\]/i.test(fields);
          const envelope = /ENVELOPE/i.test(fields);
          if (body) control.fetches.push(spec);
          for (let index = 0; index < control.messages.length; index += 1) {
            const [uid, content, size = content.length] = control.messages[index];
            if (!includes(uid) || (body && control.incomplete && index === 0)) continue;
            const data = '* ' + (index + 1) + ' FETCH (UID ' + uid + ' RFC822.SIZE ' + size
              + ' INTERNALDATE "12-Nov-2026 11:22:33 +0000"'
              + (envelope ? ' ENVELOPE ("Thu, 12 Nov 2026 11:22:33 +0000" "Mensagem grande registrada" (("Remetente" NIL "cliente" "example.test")) NIL NIL ((NIL NIL "crm-imap" "example.test")) NIL NIL NIL "<grande@example.test>")' : '');
            if (body) {
              assert.equal(size, content.length, 'O cliente pediu um literal acima do limite.');
              socket.write(data + ' BODY[] {' + content.length + '}\r\n');
              socket.write(content);
              socket.write(')\r\n');
              if (control.interrupted) {
                socket.end();
                return;
              }
            } else socket.write(data + ')\r\n');
          }
          if (body && control.beforeAck) control.beforeAck(() => reply('OK', 'FETCH'));
          else reply('OK', 'FETCH');
        } else {
          reply('BAD', 'Comando não suportado no ensaio');
        }
      }
    });
  });
  service.listen(0, '127.0.0.1');
  await once(service, 'listening');
  return { control, certificatePath, password, port: service.address().port, sampler: createSyntheticImapSampler({ port: service.address().port, certificate, password }),
    async close() { for (const connection of connections) connection.destroy(); await new Promise(resolve => service.close(resolve)); } };
}

const [mode, profileFile, workspaceId] = process.argv.slice(2);
if (mode === '--browser') {
  const directory = await mkdtemp(join(dirname(profileFile), 'imap-cert-'));
  const source = (number, sender = 'cliente@example.test') => Buffer.from([
    'From: Remetente sintético <' + sender + '>', 'To: crm-imap@example.test',
    'Subject: Recepcao de validacao ' + number, 'Message-ID: <imap-validacao-' + number + '@example.test>',
    ...(number===1 ? ['In-Reply-To: <imap-conversa-anterior@example.test>'] : []),
    'MIME-Version: 1.0', 'Content-Type: multipart/mixed; boundary="crm-fixture"', '',
    '--crm-fixture', 'Content-Type: text/html; charset=utf-8', '',
    '<p>Corpo verificado da mensagem</p><script>window.crmImapHtmlExecuted=true</script>',
    '--crm-fixture', 'Content-Type: text/html; name="nota.html"',
    'Content-Disposition: attachment; filename="nota.html"', 'Content-Transfer-Encoding: base64', '',
    Buffer.from('<h1>Arquivo de validacao</h1>').toString('base64'), '--crm-fixture--', ''
  ].join('\r\n'));
  const { control, certificatePath, password, port, close } = await tlsFixture(directory, [[1, source(1)]]);
  try {
    await writeFile(profileFile, JSON.stringify({ port, password, workspaceId, ownerUserId: 'owner', certificateFile: certificatePath }),
      { mode: 0o600, flag: 'wx' });
    let acknowledge;
    const commands = createInterface({ input: process.stdin });
    for await (const command of commands) {
      if (command === 'stage') {
        control.messages.push([2, source(2)], [3, Buffer.from('Mensagem excedente'), 1100000], [4, source(4, 'novo-imap@example.test')]);
        control.nextUid = 5;
        control.beforeAck = reply => {
          acknowledge = reply;
          writeFile(profileFile + '.waiting', '', { mode: 0o600 }).catch(() => process.exit(1));
        };
      } else if (command === 'release') {
        control.beforeAck = undefined;
        acknowledge?.();
      }
    }
  } finally {
    await close();
    await rm(directory, { recursive: true, force: true });
  }
}
