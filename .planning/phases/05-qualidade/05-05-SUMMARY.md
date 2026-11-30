---
phase: 05-qualidade
plan: '05'
status: complete
completed: 2026-11-29
---

# Intervenção humana na caixa PostgreSQL

As migrações 081 e 082 ligam a autoria, o horário e a mudança cifrada ao estado vigente. A caixa revalida sessão, permissão e carteira. A intervenção descarta o rascunho antigo uma única vez, inclusive quando a ação repete o estado da origem. Repetições e concorrência preservam a revisão correspondente.

Passaram 15 verificações integradas de corte e restauração e 58 testes focados na revisão independente. O restauro recuperou a intervenção, preservou o descarte do rascunho e recusou a falta do estado, do predecessor ou da revisão vigente. O Chromium confirmou abertura, encerramento e filtro da caixa em 1440 e 390 px. Automações e transportes externos permanecem pausados na prévia. [Ensaio](../../../tests/postgres-http-history.test.js)
