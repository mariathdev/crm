---
phase: 04-migracao
plan: '29'
status: complete
requirements: [DAT-01, TAR-01, CRY-01, JOB-01]
---

# MIG-27 · Carga cifrada de alertas

A leitura seleciona uma página da cópia autenticada de operações. O destino consulta contagens de checkpoints e abre somente os envelopes das tarefas referenciadas. O PostgreSQL vincula cada alerta à empresa, à raiz, à tarefa e ao destinatário. A unicidade vale entre páginas para a combinação de tarefa, versão e tipo.

O envelope guarda os identificadores, a mensagem, as datas originais e a referência de prazo. A carga preserva a leitura e os destinatários inativos. Ela distingue alerta vigente, superado, ligado a tarefa encerrada e de versão futura. Versões futuras ficam disponíveis para conciliação. Todos os efeitos permanecem pausados.

O PostgreSQL restaurou seis alertas, quatro tarefas e quatro checkpoints de alertas de duas empresas. As verificações cobriram rollback, repetição concorrente, rotação, unicidade entre páginas, troca de vínculo, leitura adulterada e isolamento. Passaram sete verificações da história no PostgreSQL, 522 testes no Compose Linux e a revisão independente. [Conciliação da carga](04-30-PLAN.md)
