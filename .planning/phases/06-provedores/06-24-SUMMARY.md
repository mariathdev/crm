---
phase: 06-provedores
plan: '24'
status: complete
completed: 2026-11-29
---

# PROV-24 · Espera da automação disparada pela caixa

O PostgreSQL 135 vincula a espera e seu resultado à entrada autenticada. A FK entre espera e resultado usa uma coordenada obrigatória, inclusive para a origem manual. A rotina verifica o perfil, a revisão, o ator, a carteira, a oposição e o handoff antes de aplicar o efeito. [Migração](../../../storage/migrations/135-workflow-inbox-waits.sql)

O Chromium admitiu as entradas, reiniciou o escritor e confirmou uma saída. Handoff e retirada do perfil bloquearam duas esperas. O preparo de uma cópia preservou a quarta como pendente e o executor recusou a reserva com o relógio de teste após o vencimento. A prova SQL recusou retirar a origem do resultado já aplicado. A revisão independente conferiu a compatibilidade das esperas manuais. [Teste](../../../tests/crm-mfa-smoke.py)
