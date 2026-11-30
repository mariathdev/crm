---
phase: 07-operacao
plan: '28'
status: complete
completed: 2026-11-29
---

# OPS-31 · Portabilidade de envios SMTP confirmados

A seleção individual junta o IMAP e os envios aceitos da caixa autorizada. A consulta filtra empresa, caixa, contato e estado antes de abrir os envelopes. Cada lote verifica a permissão atual e compartilha o limite de tamanho da exportação. Se a autenticação do envelope falhar, a exportação responde 409. [Leitor SMTP](../../../storage/email-outbound.js)

O Chromium comprovou o assunto com `[CRM]`, o texto enviado, a exclusão da tentativa bloqueada e da tentativa com confirmação incerta e a separação de dois contatos. A mesma exportação foi recuperada após desligar o relay. O PostgreSQL restaurado devolveu apenas o envio confirmado e recusou a abertura com uma chave incompatível. Os dois ensaios terminaram com código zero e a revisão confirmou o tratamento de integridade. [Chromium](../../../tests/crm-mfa-smoke.py) · [Cópia PostgreSQL](../../../tests/postgres-provisioned-email-outbound.test.js)
