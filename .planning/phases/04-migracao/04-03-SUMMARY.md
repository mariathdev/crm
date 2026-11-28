---
phase: 04-migracao
plan: '03'
status: complete
completed: 2026-11-28
requirements: [DAT-01, OPS-01, SEC-01]
---

# Checkpoints de migração por empresa e domínio

A migração 007 cria `crm.import_batches` com RLS forçada. O checkpoint guarda a empresa, o ID do lote, o domínio, a ordem, a versão da transformação, o SHA-256 do manifesto, a quantidade e o horário de registro. O executor recebe acesso de leitura e inserção no próprio escopo. O backup lê os metadados de todas as empresas. [Migração](../../../storage/migrations/007-import-batches.sql)

`applyImportBatch` grava o checkpoint e executa as escritas do domínio na mesma transação. O callback recebe a transação e confirma a quantidade reconciliada. Uma falha reverte as duas operações. Em `READ COMMITTED`, os concorrentes que recebem conflito no `INSERT` consultam o checkpoint da transação vencedora. A reaplicação exige que todos os metadados coincidam. Outro ID para a mesma posição do manifesto também é recusado. [Execução](../../../storage/import-batches.js)

O ensaio consolidado no PostgreSQL 18.7 passou 7/7 verificações de importação. Um processo Node foi encerrado após escrever e antes do commit, e outro retomou o mesmo lote. A disputa entre dois processos executou o callback uma vez e devolveu o mesmo checkpoint. Os testes também verificaram divergência de quantidade, escopo cruzado, recusa de alteração e metadados divergentes. A cópia lógica incluiu quatro checkpoints de duas empresas sem os marcadores de conteúdo. As migrações 001 a 007 passaram no roteiro SQL com aplicação repetível, rollback de DDL e RLS forçada. O GSD validou a estrutura do plano sem avisos. [Testes](../../../tests/postgres-import-batches.test.js) · [Roteiro](../../../tests/postgres-context-smoke.py)

A suíte Node passou 453 testes no Windows e no Docker Linux. Os seis testes condicionais de banco foram executados no ensaio consolidado.

O contrato depende da preparação do manifesto e da reconciliação de contagem por domínio. A revisão independente conferiu a transação, o índice único, a consulta após disputa de inserção, RLS e a ausência de privilégio para editar checkpoints. Os ensaios usaram dados sintéticos e mantiveram o CRM ativo fora da migração. [Operação e reversão](../../../storage/migrations/README.md)
