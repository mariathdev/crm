---
phase: 04-migracao
plan: '36'
status: complete
requirements: [DAT-01, REU-01, AGE-01, CRY-01]
---

# MIG-34 · Carga cifrada de sessões e trechos das reuniões

A origem abre páginas de até 16 registros da cópia verificada sob custódia. Títulos, texto, identificadores legados e instantes originais são preservados com cifra autenticada. A gravação de sessões e trechos usa checkpoints separados e verifica os compromissos e as sessões citados na página. O PostgreSQL exige a cadeia de planos derivada do manifesto e exige que o contato confirmado seja o contato do próprio compromisso. As referências históricas pendentes continuam recuperáveis no envelope e todos os efeitos permanecem pausados.

O ensaio restaurou quatro sessões, cinco trechos, dois vínculos de chave e nove checkpoints em duas empresas. Um callback gerou texto válido acima de 1 MiB. A restauração em ordem inversa conferiu a FK de sessão adiada até o commit, com as demais relações verificadas no destino. A revisão independente confirmou os limites de escopo e o reteste incluiu rollback, repetição concorrente, rotação, lead incompatível, plano forjado e alteração nos dados autenticados. [Procedimento de restauro](../../../storage/migrations/README.md#carga-e-restauro-de-sessões-e-trechos)

Passaram 41 testes focados no Windows, 540 no Compose Linux, cinco verificações no grupo de carga e restauro PostgreSQL, a regressão completa e o ensaio de reaplicação de 001 a 022 com 30 tabelas sob FORCE RLS. A prévia local respondeu HTTP 200. [Carga cifrada de recibos](04-37-PLAN.md)
