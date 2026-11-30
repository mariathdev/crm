---
phase: 04-migracao
plan: '106'
status: complete
requirements: [DAT-01, INB-01, JOB-01, CRY-01]
---

# MIG-104 · Adaptador com sessão PostgreSQL

O adaptador aceita a sessão PostgreSQL no formato nativo de Baileys. A conexão suspensa libera a autorização e preserva as credenciais válidas. Uma autorização vencida bloqueia envio, consulta de identificador e recepção antes de chamar o transporte ou o consumidor. O socket é encerrado mesmo com uma gravação pendente.

O ensaio integrado reabriu credenciais e chaves no PostgreSQL com transporte simulado, conferiu a reconexão e rejeitou operações do adaptador substituído. As 14 regressões locais passaram. A revisão independente reproduziu e verificou as correções de falhas de inicialização, parada durante gravação, cancelamento de reconexão e perda de autorização entre o teste e a chamada. O pareamento comercial segue suspenso. [Plano](04-106-PLAN.md)
