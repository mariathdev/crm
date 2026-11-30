---
phase: 06-provedores
plan: '26'
status: complete
completed: 2026-11-29
---

# PROV-26 · Espera recebida por webhook assinado

A entrega de validação agenda pelo comando derivado da conexão e evento. A espera cifra a prova da origem e o PostgreSQL exige a mesma origem no resultado ligado a ela. O executor revalida permissões, conexão, empresa, ator, contato e revisão. A revisão confirmou a compatibilidade com envelopes anteriores e a separação dos modos de consulta. [Esquema 136](../../../storage/migrations/136-workflow-webhook-waits.sql) · [Executor](../../../storage/demo-postgres-writer.js)

O ensaio HTTPS aplicou uma única mensagem após receber a entrega concorrente e reiniciar. A retirada de permissão bloqueou a segunda espera. O preparo manteve a terceira pausada e rejeitou uma cópia com a origem removida. A restrição SQL impediu alterar isoladamente a origem do resultado aplicado. A entrega imediata anterior passou a mesma prova HTTPS. [Jornada](../../../tests/crm-mfa-smoke.py) · [Cópias](../../../tests/postgres-context-smoke.py)
