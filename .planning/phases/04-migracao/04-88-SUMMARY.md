---
phase: 04-migracao
plan: '88'
status: complete
completed: 2026-11-30
---

# Primeira venda nativa por contato e funil

A migração 097 grava o primeiro ganho e seu comprovante na mesma transação PostgreSQL. O envelope preserva valor, etapa, momento, primeiro e último toque. A referência usa empresa, contato, funil, revisão e identificador da venda. A venda permanece sem despacho.

Reabertura, repetição concorrente e retorno ao mesmo funil preservam a primeira venda. Um novo ganho em outro funil registra outro comprovante. Ganhos anteriores à migração são identificados pelo histórico autenticado. A verificação de um histórico sem comprovante percorre até 50 registros por consulta sob o escritor e seu tempo total varia com a quantidade de revisões.

O ensaio abriu os dois envelopes pelo escopo correto e confirmou recusa na outra empresa. As duas falhas de restauro removeram separadamente o comprovante e a revisão que o originou. A prova anterior de automações também removeu separadamente uma revisão ligada apenas ao recibo do fluxo. O Chromium em 1440 e 390 px registrou uma venda pelo teclado após atualizar o Compose de 096 para 097, com dados e acesso preservados. A revisão independente passou 57 testes e sondagens de integridade e continuidade.
