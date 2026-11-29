---
phase: 04-migracao
plan: '66'
status: complete
requirements: [AUTO-01, JOB-01, DAT-01, CRY-01]
---

# MIG-64 · Registro de falha de webhook antes da execução

O schema versionado aceita `NULL` em `workflow_logs.run_id` desde a versão de partida. O ensaio com falha induzida reproduziu a substituição do erro original por um erro secundário de SQLite ao gravar o log. O motor agora registra a incerteza diretamente no fluxo e mantém o erro original mesmo se a gravação do diagnóstico falhar. Nesse caso, o log operacional recebe uma mensagem fixa e a reserva permanece disponível para conciliação. [Procedimento](../../../storage/migrations/README.md#conciliação-dos-recebimentos-e-efeitos-da-automação)

O ensaio abriu o mesmo banco em dois processos durante uma entrada e reabriu a base após a falha. A reserva impediu outra chamada ao adaptador, e os logs anteriores foram preservados. A conciliação usou o schema do produto para identificar falhas com e sem mensagem gravada. A jornada HTTP conferiu a resposta original, a resposta de duplicata e a leitura do histórico apenas pelo perfil autorizado.

Passaram 605 testes no Compose Linux, 56 no recorte de automação, 80 verificações Chromium e a revisão independente. A prévia local respondeu HTTP 200. [Inventário de canais](04-67-PLAN.md) · [Inventário de agentes](04-68-PLAN.md)
