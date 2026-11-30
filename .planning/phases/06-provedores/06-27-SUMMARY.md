---
phase: 06-provedores
plan: '27'
status: complete
completed: 2026-11-29
---

# PROV-27 · Retomada da espera de webhook restaurada

A consulta e a confirmação identificam a origem da espera. A transação autentica a empresa, a carteira, a revisão, o ator e o perfil de validação. O recibo cifrado vincula a geração e a entrega assinada. A revisão independente confirmou que um reenvio do webhook não cria a confirmação. [Comando](../../../storage/operation-workflow-drafts.js) · [Executor](../../../storage/operation-workflow-local-waits.js)

O Chromium usou WebAuthn no destino PostgreSQL. O reenvio assinado preservou a pausa. Modos misturados, geração incorreta e retirada do perfil foram recusados. Dois comandos concorrentes confirmaram a mesma espera, com uma repetição e uma mensagem. O reinício preservou o resultado. O ensaio de corte do esquema 136 também recuperou os dados de duas empresas. [Jornada](../../../tests/crm-mfa-smoke.py) · [Corte](../../../tests/postgres-cutover-rehearsal.test.js)
