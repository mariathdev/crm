---
phase: 06-provedores
plan: '19'
status: complete
requirements: [EML-01, INT-01, JOB-01, IDT-02]
---

# PROV-19 · IMAP e SMTP na mesma caixa

O perfil privado usa o cadastro IMAP autorizado e fixa o relay SMTP ao loopback e ao certificado configurado. O SMTP sobe com STARTTLS. O CRM revalida a autorização na própria conexão antes de transmitir o envelope. O assunto conserva um prefixo [CRM] e o remetente corresponde à caixa vista no compositor.

Chromium enviou pelo teclado a 390 px. O receptor e o PostgreSQL confirmaram o mesmo identificador da mensagem. A troca do destinatário durante STARTTLS bloqueou o envio sem MAIL FROM. A perda de ACK ficou incerta após reiniciar e a outra empresa ficou isolada. O perfil integrado de WebAuthn, caixas, WhatsApp, agenda, automação e restauro concluiu com código zero. [Plano](06-19-PLAN.md) · [Nodemailer SMTPConnection](https://nodemailer.com/extras/smtp-connection)
