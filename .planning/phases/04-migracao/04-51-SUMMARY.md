---
phase: 04-migracao
plan: '51'
status: complete
requirements: [DAT-01, IDT-01, EML-01, CRY-01]
---

# MIG-49 · Arquivo cifrado dos cursores de e-mail

A carga seleciona o cursor no manifesto congelado e verifica a titularidade no escopo da empresa. O PostgreSQL revalida a prova da caixa na transação do cursor. A chave estrangeira vincula a raiz, a identidade, o checkpoint, o corpo cifrado e os metadados autenticados. O envelope do cursor protege pasta, UIDVALIDITY, números IMAP e valor nativo. [Procedimento](../../../storage/migrations/README.md#carga-e-restauro-dos-cursores-de-e-mail)

A revisão independente confirmou a recusa de titular de outra empresa, a unicidade da caixa no SQLite legado, o encerramento da paginação com valor vazio e a obtenção de chaves fora da transação. O PostgreSQL restaurou cinco cursores, quatro caixas e seus checkpoints, com replay sob chaves históricas. UIDVALIDITY desconhecida foi preservada para revisão. Cursores sem caixa, de formato incompatível ou com destino nativo inválido ficaram pendentes.

Passaram 53 testes focados no Windows, 578 no Compose Linux e a regressão PostgreSQL. O ensaio de isolamento validou reversão e reaplicação até a migração 031. A prévia local respondeu HTTP 200. [Arquivo cifrado das mensagens](04-52-PLAN.md)
