---
phase: 04-migracao
plan: '107'
status: complete
requirements: [DAT-01, INB-01, JOB-01, CRY-01]
---

# MIG-105 · Recibo de recepção de WhatsApp no PostgreSQL

O PostgreSQL grava a recepção de texto na transação que valida a sessão e o número conferido da conta. O recibo cifra endereço, texto e identificador do provedor. O índice HMAC reconhece a mesma mensagem após reconexão e pareamento do mesmo número. A prova do identificador alternativo permite reconhecer reentrega PN/LID. Sem evidência de correspondência, a recepção pede conciliação.

O ensaio restaurou três recibos em duas empresas e recusou uma cópia que omitiu um recibo. O teste confirmou chegada pelo adaptador real com transporte simulado, duas entregas concorrentes, reversão de lote, seleção de texto antes de paginar e revogação entre lotes. A revisão independente confirmou a leitura do protobuf do QR, o isolamento e a deduplicação. O perfil PostgreSQL e FORCE RLS terminaram com código zero.

A próxima etapa projeta o recibo no Inbox e valida vínculo, autoria, carteira e efeitos. A conexão comercial permanece suspensa. [Plano](04-107-PLAN.md)
