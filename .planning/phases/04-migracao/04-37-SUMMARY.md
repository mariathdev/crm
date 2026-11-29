---
phase: 04-migracao
plan: '37'
status: complete
requirements: [DAT-01, REU-01, CRY-01, JOB-01]
---

# MIG-35 · Carga cifrada dos recibos de transcrição

O leitor abre somente a página autenticada de recibos sob custódia. A chave original, o horário e a referência de sessão são cifrados. O vínculo confirmado exige o callback autenticado, o único trecho na sequência zero e o compromisso da mesma empresa e raiz. A migração 023 também exige sessão concluída sem autor relacional e vínculo exato do trecho. Casos órfãos, conflitos e chaves fora do limite de 300 unidades UTF-16 ficam pendentes com os efeitos pausados.

O índice do recibo usa a chave fixada para a raiz de transcrições. O reteste preservou o escopo de evento para uma chave repetida e distinguiu as mesmas chaves em empresas diferentes. O ensaio restaurou seis recibos e seis checkpoints de três empresas, incluindo uma empresa que tinha somente recibo órfão. A leitura e a repetição conferiram novamente o arquivo antes de aceitar o lote. [Procedimento](../../../storage/migrations/README.md#carga-e-restauro-dos-recibos-de-callback)

Passaram 33 testes focados no Windows, 542 no Compose Linux, cinco verificações no grupo de recibos PostgreSQL, a regressão completa e a reaplicação de 001 a 023 com 31 tabelas sob FORCE RLS. A prévia local respondeu HTTP 200. [Carga cifrada de solicitações](04-38-PLAN.md)
