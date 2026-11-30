---
phase: 07-operacao
plan: '29'
status: complete
completed: 2026-11-29
---

# OPS-32 · Tarefas do contato na exportação individual

A seleção PostgreSQL reutiliza os leitores de tarefas atuais e arquivadas. Aplicam-se carteira, permissão de tarefas e regras de propriedade, atribuição e equipe. O JSON inclui título, descrição, estado e datas da tarefa. A saída geral conserva seus campos. A revisão conferiu a recusa de um conjunto acima de mil tarefas, inclusive quando a soma vem de leitores diferentes, e o limite de bytes. [Exportação](../../../storage/inbox-contact-export.js)

O Chromium registrou tarefas em dois contatos e encontrou somente a tarefa correspondente em cada recorte. Um operador sem carteira recebeu 404, sem permissão de tarefas ficou sem esse campo e, com a permissão, recebeu apenas a tarefa delegada. O ensaio de arquivo leu o mesmo registro cifrado vinculado no destino restaurado. As duas verificações terminaram com código zero. [Chromium](../../../tests/crm-mfa-smoke.py) · [Tarefas arquivadas](../../../tests/postgres-legacy-operation-tasks.test.js)
