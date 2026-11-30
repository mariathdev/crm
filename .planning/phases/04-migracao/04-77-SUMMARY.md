---
phase: 04-migracao
plan: '77'
status: complete
completed: 2026-11-30
---

# Automação de etiqueta e etapa do funil

Um rascunho manual pode avançar uma conversa de demonstração na etapa do funil atual. O operador precisa da permissão de cada efeito. Etiquetas, mudança de etapa e recibo são confirmados na mesma transação. Uma etapa já satisfeita mantém a sessão de atendimento e devolve um resultado repetível.

O corte PostgreSQL passou 15 verificações, incluindo mudança com e sem etiquetas, rollback quando a etapa é inválida, concorrência, revogação de permissão e replay depois de retirar o rascunho. O restauro recusou a cópia sem a movimentação e a cópia com movimentação sem o recibo correspondente. Os recibos de etiquetas da migração 085 mantiveram o mesmo contrato.

Chromium em 1440 e 390 px confirmou o atalho de teclado, o mesmo comando após perda da resposta e uma única etapa e etiqueta persistidas. A revisão independente passou 57 testes Node e oito provas de replay autenticado. Gatilhos automáticos, esperas e efeitos externos continuam nas histórias seguintes. [Ensaio](../../../tests/postgres-workflow-stage-smoke.py)
