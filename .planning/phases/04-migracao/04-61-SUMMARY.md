---
phase: 04-migracao
plan: '61'
status: complete
requirements: [DAT-01, IDT-01, AUTO-01, JOB-01, CRY-01]
---

# MIG-59 · Inventário das execuções legadas de automação

O inventário confere definições, execuções e registros do motor junto da caixa de entrada e do catálogo de canais da mesma empresa. Distingue encerramento, espera corroborada, efeito incerto e pendências. Os relatórios usam ordinais e códigos técnicos. Os workers e efeitos seguem pausados. [Procedimento](../../../storage/migrations/README.md#inventário-das-execuções-legadas-de-automação)

O ensaio usa 14 execuções do motor por empresa, com IDs locais iguais e dependências diferentes. A prova verificou temporizador, menu, ausência de histórico, mudança de definição, duplicidade de canal, rota de LID, cancelamento em espera e cancelamento durante envio. O último caso foi congelado enquanto o transporte sintético aguardava, com os bytes de origem preservados durante as leituras. Reservas de webhook sem execução exigem conciliação específica antes da retomada.

Passaram 595 testes no Docker, 41 no recorte do motor e da migração, a regressão PostgreSQL e a revisão independente. A prévia local respondeu HTTP 200. [Arquivo cifrado das definições de automação](04-62-PLAN.md)
