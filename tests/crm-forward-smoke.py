#!/usr/bin/env python3
"""Validate the cPanel forwarding format and SMTP exchange without external traffic."""

import argparse
import os
import subprocess
from email import policy
from email.parser import BytesParser
from pathlib import Path


SMTP_PEER = r"""
ob_start();
require $argv[1];
ob_end_clean();
$mode = $argv[2];
$send = function (string $reply) { fwrite(STDOUT, $reply . "\r\n"); fflush(STDOUT); };
$expect = function (string $command) {
    if (fgets(STDIN) !== $command . "\r\n") exit(11);
};

$send('220 fixture.example.test');
$expect('EHLO followleadz.com.br');
if ($mode === 'mixed-reply') {
    $send('450-temporary');
    $send('250 success');
    if (fgets(STDIN) !== false) exit(12);
    exit(0);
}
$send('250-fixture.example.test');
$send('250 AUTH PLAIN');
$expect('AUTH PLAIN ' . base64_encode("\0" . CRM_SENDER . "\0smtp-fixture-only"));
$send('235 accepted');
$expect('MAIL FROM:<' . CRM_SENDER . '> BODY=8BITMIME');
$send('250 accepted');
$expect('RCPT TO:<' . CRM_FORWARD_TO . '>');
$send('250 accepted');
if (in_array($mode, ['bcc-accepted', 'bcc-rejected'], true)) {
    $expect('RCPT TO:<' . CRM_VALIDATION_BCC . '>');
    $send($mode === 'bcc-accepted' ? '251 accepted' : '550 refused');
}
$expect('DATA');
$send('354 message');
$expect('Subject: [CRM] Assunto');
$expect('');
$expect('..linha de verificação');
$expect('.');
if ($mode === 'lost') exit(0);
if ($mode === 'mixed-data') $send('451-temporary');
$send(match ($mode) {
    'deferred' => '451 later',
    'refused' => '550 rejected',
    'bare-code' => '250',
    'control-byte' => "250 invalid\x00reply",
    'unexpected-data' => '354 continue',
    default => '250 queued'
});
if (fgets(STDIN) !== false) exit(13);
"""

SMTP_TEST = r"""
ob_start();
require $argv[1];
ob_end_clean();
$cases = [
    'accepted' => 'smtp-accepted',
    'bcc-accepted' => 'smtp-accepted-bcc',
    'bcc-rejected' => 'smtp-accepted-bcc-rejected',
    'lost' => 'smtp-uncertain',
    'deferred' => 'smtp-deferred',
    'refused' => 'smtp-refused',
    'mixed-reply' => 'smtp-greeting',
    'mixed-data' => 'smtp-uncertain',
    'unexpected-data' => 'smtp-uncertain',
    'bare-code' => 'smtp-accepted',
    'control-byte' => 'smtp-uncertain',
];
foreach ($cases as $mode => $expected) {
    [$client, $peer] = stream_socket_pair(STREAM_PF_UNIX, STREAM_SOCK_STREAM, STREAM_IPPROTO_IP);
    stream_set_timeout($client, 2);
    $process = proc_open([PHP_BINARY, '-r', $argv[2], $argv[1], $mode],
        [0 => $peer, 1 => $peer, 2 => ['pipe', 'w']], $pipes);
    fclose($peer);
    if (!is_resource($process)) exit(20);
    $message = fopen('php://memory', 'w+b');
    fwrite($message, "Subject: [CRM] Assunto\r\n\r\n.linha de verificação\r\n");
    rewind($message);
    $actual = crmSmtpExchange($client, $message, 'smtp-fixture-only', str_starts_with($mode, 'bcc-'));
    stream_socket_shutdown($client, STREAM_SHUT_RDWR);
    fclose($client);
    fclose($message);
    stream_get_contents($pipes[2]);
    fclose($pipes[2]);
    if (proc_close($process) !== 0 || $actual !== $expected) {
        fwrite(STDERR, "$mode: $actual != $expected\n");
        exit(21);
    }
}
"""


def verify(php, docker_image):
    script = Path(__file__).resolve().parents[1] / 'deploy' / 'crm-forward.php'
    runner = [php]
    script_path = str(script)
    if docker_image:
        mount = f'type=bind,source={script.parent},target=/crm,readonly'
        runner = ['docker', 'run', '--rm', '-i', '--network', 'none', '--read-only', '--tmpfs', '/tmp',
                  '--mount', mount, '--entrypoint', 'php', docker_image]
        script_path = '/crm/crm-forward.php'
    command = [*runner, script_path, '--render']
    fixtures = (
        (b'Subject: =?UTF-8?Q?Cota=C3=A7=C3=A3o?=\r\n de teste', '[CRM] Cotação de teste'),
        (b'Subject: [CRM] [crm] Marcador ja presente', '[CRM] Marcador ja presente'),
        (b'X-Unrelated: header', '[CRM] Mensagem recebida'),
    )
    mime = (
        b'--crm-test\r\nContent-Type: text/plain\r\n\r\ncorpo de teste\r\n'
        b'--crm-test\r\nContent-Type: text/plain\r\nContent-Disposition: attachment; filename=prova.txt\r\n'
        b'Content-Transfer-Encoding: base64\r\n\r\ncHJvdmE=\r\n--crm-test--\r\n'
    )
    for header, subject in fixtures:
        original = (
            b'From: pessoa@example.test\r\nTo: crm@followleadz.com.br\r\nBcc: outro@example.test\r\n'
            b'Content-Type: multipart/mixed;\r\n boundary=crm-test\r\n' + header + b'\r\n\r\n' + mime
        )
        result = subprocess.run(command, input=original, capture_output=True,
                                check=True, timeout=10).stdout
        email = BytesParser(policy=policy.default).parsebytes(result)
        assert str(email['Subject']) == subject
        assert email['To'] == 'flavioaugusto0209@gmail.com'
        assert email['Bcc'] is None
        attachment, = tuple(email.iter_attachments())
        assert attachment.get_filename() == 'prova.txt' and attachment.get_payload(decode=True) == b'prova'
        assert result.endswith(mime)
    print('Encaminhador MIME: três verificações passaram.')
    if docker_image or os.name != 'nt':
        check_expiry = '''
        ob_start();
        require $argv[1];
        ob_end_clean();
        $file = tempnam(sys_get_temp_dir(), 'crm-bcc-');
        try {
            chmod($file, 0600);
            file_put_contents($file, '1900000060');
            if (!crmValidationBccEnabled($file, 1900000000)) exit(1);
            if (crmValidationBccEnabled($file, 1900000060)) exit(2);
            if (crmValidationBccEnabled($file, 1899900000)) exit(3);
            chmod($file, 0644);
            clearstatcache();
            if (crmValidationBccEnabled($file, 1900000000)) exit(4);
        } finally {
            unlink($file);
        }
        if (crmValidationBccEnabled($file, 1900000000)) exit(5);
        '''
        subprocess.run([*runner, '-r', check_expiry, script_path], check=True, timeout=10)
        print('Cópia oculta: expiração e configuração protegida verificadas.')
        subprocess.run([*runner, '-r', SMTP_TEST, script_path, SMTP_PEER], check=True, timeout=20)
        print('Encaminhador SMTP: onze conversas isoladas verificadas.')


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--php', default='php')
    parser.add_argument('--docker-image', help='Local Docker image with PHP CLI and iconv.')
    args = parser.parse_args()
    verify(args.php, args.docker_image)
