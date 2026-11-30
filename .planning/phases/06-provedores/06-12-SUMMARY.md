---
phase: 06-provedores
plan: '12'
status: complete
requirements: [INT-01, DAT-01, IDT-02, JOB-01, CRY-01]
---

# PROV-12 · Estado de autorização OAuth no PostgreSQL

A migração 123 cifra o verificador PKCE e o código de retorno. Um estado com prazo de dez minutos vincula empresa, emissor, aplicativo e sessão. O consumo confere novamente titular, permissões e revisão do aplicativo. O código sai do banco e só é entregue à porta interna de troca uma vez.

O ensaio isolado reproduziu retorno concorrente, troca após reabrir a conexão PostgreSQL, recusa de emissor, empresa e sessão divergentes, revogação e expiração. Uma cópia lógica preservou quatro estados cifrados em duas empresas. O preparo cancelou os três estados ativos e apagou o material transitório. A limpeza periódica usa o índice de vencimento por empresa. A revisão independente, o perfil PostgreSQL, Chromium e FORCE RLS passaram. [Plano](06-12-PLAN.md)
