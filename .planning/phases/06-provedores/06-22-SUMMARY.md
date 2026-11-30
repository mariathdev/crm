---
phase: 06-provedores
plan: '22'
status: complete
completed: 2026-11-29
---

# PROV-22 · Primeira mensagem e palavra-chave

As duas modalidades usam o recebimento PostgreSQL da conversa sintética e a normalização do motor existente. A palavra-chave tem precedência na primeira entrada. Cada efeito guarda a referência autenticada da entrada e a FK verifica empresa, contato e mensagem. O perfil local fixa o ator e as revisões autorizadas. [Migração](../../../storage/migrations/133-workflow-inbox-triggers.sql) · [Executor](../../../storage/operation-workflow-drafts.js)

No Chromium, os gatilhos conservaram a precedência após normalização, recusaram efeito em oposição e handoff, e respeitaram a troca de empresa e de revisão. Retirar `inbox.reply` de um membro que ainda gerenciava automações preservou a entrada HTTP 201 e bloqueou a saída. Após reiniciar, os históricos conservaram os resultados. O SQL confirmou três execuções em uma empresa e dois fluxos e recusou trocar o vínculo para outro contato. A revisão independente passou. A repetição do POST entra no recorte 06-23. [Teste](../../../tests/crm-mfa-smoke.py)
