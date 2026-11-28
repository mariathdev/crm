---
phase: 04-migracao
plan: '17'
status: complete
requirements: [DAT-01, FUN-01, IND-01, ADS-01]
---

# MIG-15 · Inventário do histórico comercial

O histórico de eventos, toques e sessões é conferido contra o manifesto, os leads e o catálogo da mesma empresa. A reconciliação de identidade verifica quem praticou o evento e quem recebeu a atribuição de lead. Os lotes usam UTC e o ID de 64 bits para desempate. A projeção preserva o ganho no funil de origem e liga a mudança de etapa às posições que existiam no momento de cada transição.

O CRM mantém os eventos de leads mesclados e deduplica os toques com o mesmo ID externo. A projeção indica vínculo exato quando há uma única ocorrência compatível pelo horário. Nos demais casos, registra a referência técnica ao toque sobrevivente e mantém a ambiguidade. Uma sessão com horários invertidos preserva as datas da origem e é sinalizada para conciliação. O relatório omite nomes, motivos, IDs externos e metadados privados de campanha.

Passaram 44 testes focados no Windows e 500 testes Node no Docker Linux. A revisão independente reproduziu e confirmou as correções da mesclagem no CRM com horários iguais e diferentes. O próximo lote grava os toques com cifragem antes de ligar os eventos que os referenciam. [Toques de atribuição](04-18-PLAN.md)
