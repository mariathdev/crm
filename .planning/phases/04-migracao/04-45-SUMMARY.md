---
phase: 04-migracao
plan: '45'
status: complete
requirements: [DAT-01, IDT-01, INT-01, CRY-01]
---

# MIG-43 · Inventário da integração OAuth

O inventário usa o manifesto congelado e a identidade reconciliada para distinguir aplicativos centrais, aplicativos locais legados e concessões pessoais. Registra revisão, estado, titularidade e configurações candidatas por ordinal. Os estados temporários são agregados por fase para descarte no corte. A forma Base64 é conferida na ausência das chaves.

O ensaio classificou quatro aplicativos, quatro concessões e cinco estados transitórios de três provedores em dois cofres de empresa e um da instalação. Também conferiu metadados antigos, titulares fora da empresa, ausência de aplicativo, bases trocadas e duplicatas. A revisão independente verificou que um erro de acesso ao diretório local precisa de mensagem fixa. O reteste confirmou a omissão do caminho e dos demais detalhes. [Procedimento](../../../storage/migrations/README.md#inventário-da-integração-oauth)

Passaram 64 testes focados no Windows, 564 no Compose Linux e a regressão PostgreSQL. A prévia local respondeu HTTP 200. [Carga cifrada de aplicativos](04-46-PLAN.md)
