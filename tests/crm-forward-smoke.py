#!/usr/bin/env python3
"""Validate the cPanel forwarding format without an SMTP connection."""

import argparse
import os
import subprocess
from email import policy
from email.parser import BytesParser
from pathlib import Path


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


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--php', default='php')
    parser.add_argument('--docker-image', help='Local Docker image with PHP CLI and iconv.')
    args = parser.parse_args()
    verify(args.php, args.docker_image)
