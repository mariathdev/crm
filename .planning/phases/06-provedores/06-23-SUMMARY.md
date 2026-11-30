---
phase: 06-provedores
plan: '23'
status: complete
completed: 2026-11-29
---

# PROV-23 · Repetir uma entrada HTTP com segurança

O PostgreSQL 134 usa a chave da tentativa no comprovante cifrado da entrada. O replay autentica o ator, os valores normalizados e a mesma conversa antes de responder. O Chromium enviou duas solicitações concorrentes com uma chave e confirmou um HTTP 201, um HTTP 200 e uma única saída. O formulário manteve a chave após perda da resposta, fechamento do modal e abertura de outra conversa. Depois de reiniciar o escritor, os replays devolveram o mesmo contato. [Migração](../../../storage/migrations/134-inbox-inbound-commands.sql) · [Teste](../../../tests/crm-mfa-smoke.py)

Um pedido alterado ou repetido por outro ator recebeu 409. O ator original perdeu `leads.create` e obteve 403. A mesma chave numa segunda empresa criou sua própria entrada. O preparo da cópia autenticou todos os comprovantes nativos e recusou a prova que perdeu as duas coordenadas de repetição. A revisão independente confirmou as correções e o teste focal em Docker terminou com código zero. [Preparo](../../../storage/inbox-contact-authority.js)
