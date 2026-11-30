---
phase: 04-migracao
plan: '104'
status: complete
requirements: [DAT-01, INB-01, IDT-02, CRY-01]
---

# MIG-102 · Configuração nativa dos canais de WhatsApp

A Central de Contas cadastra, renomeia, escolhe o padrão, pausa, retoma e arquiva canais no PostgreSQL. A configuração cifrada é vinculada à empresa. O catálogo preserva o histórico em consulta, e o pareamento continua suspenso.

Chromium conferiu cadastro por teclado, repetição concorrente, isolamento, padrão, pausa, arquivo e descarte do diálogo após atualização de permissões. O backup lógico recuperou duas configurações e reabriu ambas após autenticação. FORCE RLS e a exigência da conexão exclusiva foram verificadas. A revisão independente confirmou a cifra, a recusa de envelopes fora da empresa e o retorno idempotente. Os ensaios integrados de Chromium e de isolamento SQL encerraram com código zero. [Plano](04-104-PLAN.md)
