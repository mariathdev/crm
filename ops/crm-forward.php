#!/usr/local/bin/php -q
<?php
declare(strict_types=1);

const CRM_FORWARD_TO = 'flavioaugusto0209@gmail.com';
const CRM_VALIDATION_BCC = 'mariath.dev@outlook.com';
const CRM_SENDER = 'noreply@followleadz.com.br';
const CRM_SMTP_HOST = 'mail.followleadz.com.br';
const CRM_MAX_MAIL_BYTES = 50 * 1024 * 1024;
const CRM_MAX_HEADERS_BYTES = 64 * 1024;

function crmForwardExit(string $stage, int $code): void
{
    // The status file contains only a fixed stage name, timestamp and exit code.
    @file_put_contents(__DIR__ . '/follow-leadz-crm-forward.status', gmdate('c') . ' ' . $stage . ' ' . $code . "\n", LOCK_EX);
    exit($code);
}

function crmForwardSubject(string $headers): string
{
    $unfolded = preg_replace('/\r?\n[ \t]+/', ' ', $headers);
    preg_match('/^Subject:[ \t]*([^\r\n]*)/mi', $unfolded, $parts);
    $value = trim($parts[1] ?? '');
    if ($value !== '' && function_exists('iconv_mime_decode')) {
        $decoded = @iconv_mime_decode($value, ICONV_MIME_DECODE_CONTINUE_ON_ERROR, 'UTF-8');
        if ($decoded !== false) $value = $decoded;
    }
    $value = trim(preg_replace('/[\x00-\x1f\x7f]+/', ' ', $value));
    $value = trim(preg_replace('/^(?:\[CRM\][ \t]*)+/i', '', $value));
    if ($value === '') $value = 'Mensagem recebida';
    // Use MIME encoded words while preserving the literal prefix.
    if (function_exists('iconv_mime_encode')) {
        $encoded = @iconv_mime_encode('Subject', $value, [
            'scheme' => 'B', 'input-charset' => 'UTF-8', 'output-charset' => 'UTF-8',
            'line-length' => 70, 'line-break-chars' => "\r\n"
        ]);
        if ($encoded !== false) return 'Subject: [CRM] ' . substr($encoded, 9);
    }
    $ascii = preg_replace('/[^\x20-\x7e]/', ' ', $value);
    return 'Subject: [CRM] ' . substr($ascii, 0, 70);
}

function crmMimeHeaders(string $headers): array
{
    $allowed = ['content-type', 'content-transfer-encoding', 'content-disposition', 'content-language', 'content-id', 'content-description'];
    $mime = [];
    $field = null;
    foreach (preg_split('/\r?\n/', $headers) as $line) {
        if ($line === '') break;
        if (strlen($line) > 998 || preg_match('/[\x00-\x08\x0a-\x1f\x7f]/', $line)) {
            if ($field !== null) unset($mime[$field]);
            $field = null;
            continue;
        }
        if ($line[0] === ' ' || $line[0] === "\t") {
            if ($field !== null) $mime[$field] .= "\r\n" . $line;
            continue;
        }
        $colon = strpos($line, ':');
        $field = $colon === false ? null : strtolower(substr($line, 0, $colon));
        if (!in_array($field, $allowed, true) || isset($mime[$field])) {
            $field = null;
            continue;
        }
        $mime[$field] = $line;
    }
    $mime['content-type'] ??= 'Content-Type: text/plain; charset=us-ascii';
    return array_values($mime);
}

function crmForwardMessage($input, $output): void
{
    $headers = '';
    while (($line = fgets($input, CRM_MAX_HEADERS_BYTES + 1)) !== false) {
        $headers .= $line;
        if (strlen($headers) > CRM_MAX_HEADERS_BYTES) throw new RuntimeException('Cabecalho excede o limite.');
        if ($line === "\r\n" || $line === "\n") break;
    }
    $lines = [
        'From: Follow Leadz CRM <' . CRM_SENDER . '>', 'To: ' . CRM_FORWARD_TO,
        crmForwardSubject($headers), 'Date: ' . gmdate('D, d M Y H:i:s \G\M\T'),
        'Message-ID: <' . bin2hex(random_bytes(24)) . '@followleadz.com.br>',
        'Auto-Submitted: auto-generated', 'X-Auto-Response-Suppress: All',
        'MIME-Version: 1.0', ...crmMimeHeaders($headers), '', ''
    ];
    $wrapper = implode("\r\n", $lines);
    if (fwrite($output, $wrapper) !== strlen($wrapper)) throw new RuntimeException('Falha ao escrever o envelope.');
    $size = fstat($input)['size'] - ftell($input);
    if (stream_copy_to_stream($input, $output) !== $size) throw new RuntimeException('Falha ao copiar a mensagem original.');
}

function crmSmtpWrite($socket, string $data): void
{
    for ($offset = 0, $length = strlen($data); $offset < $length; $offset += $written) {
        $written = @fwrite($socket, substr($data, $offset));
        if ($written === false || $written === 0) throw new RuntimeException('SMTP write failed.');
    }
}

function crmSmtpResponse($socket): int
{
    $code = null;
    for ($index = 0; $index < 64; $index++) {
        $line = @fgets($socket, 1025);
        if ($line === false || !preg_match('/^([2-5][0-9]{2})(?:([ -])[^\x00-\x08\x0a-\x1f\x7f]*)?\r\n$/D', $line, $fields)) {
            throw new RuntimeException('SMTP response unavailable.');
        }
        $code ??= (int) $fields[1];
        if ((int) $fields[1] !== $code) throw new RuntimeException('SMTP response status changed.');
        if (($fields[2] ?? '') !== '-') return $code;
    }
    throw new RuntimeException('SMTP response too large.');
}

function crmSmtpCommand($socket, string $command, array $codes): void
{
    crmSmtpWrite($socket, $command . "\r\n");
    if (!in_array(crmSmtpResponse($socket), $codes, true)) throw new RuntimeException('SMTP command rejected.');
}

function crmValidationBccEnabled(string $file, int $now): bool
{
    $permissions = @fileperms($file);
    if ($permissions === false || ($permissions & 0777) !== 0600 || is_link($file) || !is_file($file)) return false;
    $value = @file_get_contents($file, false, null, 0, 14);
    if (!is_string($value) || !preg_match('/\A[0-9]{10}(?:\r?\n)?\z/', $value)) return false;
    $until = (int) $value;
    return $until > $now && $until <= $now + 86400;
}

function crmSmtpDeliver($message, string $password, bool $validationBcc): string
{
    $options = stream_context_create(['ssl' => [
        'peer_name' => CRM_SMTP_HOST, 'verify_peer' => true, 'verify_peer_name' => true,
        'allow_self_signed' => false, 'crypto_method' => STREAM_CRYPTO_METHOD_TLSv1_2_CLIENT | STREAM_CRYPTO_METHOD_TLSv1_3_CLIENT
    ]]);
    $socket = @stream_socket_client('tls://' . CRM_SMTP_HOST . ':465', $errorCode, $errorText, 10, STREAM_CLIENT_CONNECT, $options);
    if (!$socket) return 'smtp-connect';
    stream_set_timeout($socket, 10);
    try {
        return crmSmtpExchange($socket, $message, $password, $validationBcc);
    } finally {
        fclose($socket);
    }
}

function crmSmtpExchange($socket, $message, string $password, bool $validationBcc): string
{
    $stage = 'smtp-greeting';
    try {
        if (crmSmtpResponse($socket) !== 220) return $stage;
        crmSmtpCommand($socket, 'EHLO followleadz.com.br', [250]);
        $stage = 'smtp-auth';
        crmSmtpCommand($socket, 'AUTH PLAIN ' . base64_encode("\0" . CRM_SENDER . "\0" . $password), [235]);
        $stage = 'smtp-envelope';
        crmSmtpCommand($socket, 'MAIL FROM:<' . CRM_SENDER . '> BODY=8BITMIME', [250]);
        crmSmtpCommand($socket, 'RCPT TO:<' . CRM_FORWARD_TO . '>', [250, 251]);
        $acceptedStage = 'smtp-accepted';
        if ($validationBcc) {
            crmSmtpWrite($socket, 'RCPT TO:<' . CRM_VALIDATION_BCC . ">\r\n");
            $acceptedStage = in_array(crmSmtpResponse($socket), [250, 251], true)
                ? 'smtp-accepted-bcc' : 'smtp-accepted-bcc-rejected';
        }
        $stage = 'smtp-data';
        crmSmtpCommand($socket, 'DATA', [354]);
        $buffer = '';
        while (($line = fgets($message, 65537)) !== false) {
            if (strlen($line) > 65535) return 'smtp-long-line';
            $buffer .= ($line[0] === '.' ? '.' : '') . rtrim($line, "\r\n") . "\r\n";
            if (strlen($buffer) >= 16384) {
                crmSmtpWrite($socket, $buffer);
                $buffer = '';
            }
        }
        if ($buffer !== '') crmSmtpWrite($socket, $buffer);
        $stage = 'smtp-uncertain';
        crmSmtpWrite($socket, ".\r\n");
        $reply = crmSmtpResponse($socket);
        if ($reply === 250) return $acceptedStage;
        if ($reply >= 500) return 'smtp-refused';
        if ($reply >= 400) return 'smtp-deferred';
        return 'smtp-uncertain';
    } catch (Throwable $error) {
        return $stage;
    }
}

if (PHP_SAPI !== 'cli' || realpath($_SERVER['SCRIPT_FILENAME'] ?? '') !== __FILE__) return;

umask(0077);
$stage = 'input';
try {
    $message = tmpfile();
    if (!$message) crmForwardExit('input-spool', 75);
    $length = stream_copy_to_stream(STDIN, $message, CRM_MAX_MAIL_BYTES + 1);
    if ($length === false || $length === 0 || $length > CRM_MAX_MAIL_BYTES) crmForwardExit('input-size', 65);
    rewind($message);
    if (($argv[1] ?? '') === '--render') {
        crmForwardMessage($message, STDOUT);
        exit(0);
    }

    $stage = 'render';
    $rendered = tmpfile();
    if (!$rendered) crmForwardExit('render-spool', 75);
    crmForwardMessage($message, $rendered);
    rewind($rendered);
    $stage = 'smtp-config';
    $secret = __DIR__ . '/follow-leadz-crm-private/smtp-password';
    $permissions = @fileperms($secret);
    if ($permissions === false || ($permissions & 0777) !== 0600 || is_link($secret)) crmForwardExit($stage, 75);
    $password = @file_get_contents($secret, false, null, 0, 129);
    if (!is_string($password) || !preg_match('/^[a-zA-Z0-9_!\-]{16,128}$/D', $password)) crmForwardExit($stage, 75);
    $validationBcc = crmValidationBccEnabled(__DIR__ . '/follow-leadz-crm-private/validation-bcc-until', time());
    $stage = crmSmtpDeliver($rendered, $password, $validationBcc);
    unset($password);
    if (in_array($stage, ['smtp-accepted', 'smtp-accepted-bcc', 'smtp-accepted-bcc-rejected', 'smtp-uncertain'], true)) crmForwardExit($stage, 0);
    crmForwardExit($stage, $stage === 'smtp-refused' || $stage === 'smtp-long-line' ? 65 : 75);
} catch (Throwable $error) {
    if (($argv[1] ?? '') === '--render') exit(75);
    crmForwardExit($stage . '-exception', 75);
}
