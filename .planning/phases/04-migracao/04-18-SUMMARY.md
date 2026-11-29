---
phase: 04-migracao
plan: '18'
status: complete
requirements: [DAT-01, FUN-01, IND-01, ADS-01, CRY-01]
---

# MIG-16 · Toques de atribuição cifrados

A seleção usa o plano do histórico e lê somente os sinais da página escolhida. Campos opcionais ausentes são projetados como nulos, e o ID externo vazio permanece distinguível de um nulo. A lista de sinais é compartilhada com o CRM. A migração usa milissegundos UTC inteiros para representar a ordem do legado, inclusive datas estendidas, e preserva a representação original do horário no envelope.

Campanha, canal, URLs e identificadores de evento e clique ficam cifrados. O envelope autentica empresa, lead, toque, manifesto, posição e horário. A chave composta exige que o lead pertença à mesma empresa e raiz. A reaplicação confere os registros decifrados e suas coordenadas com o checkpoint.

O ensaio restaurou cinco toques, dois leads e nove checkpoints de duas empresas. Confirmou falta de chave, rollback, retomada concorrente, rejeição de referência cruzada e autenticação do horário. O papel de backup exportou a cópia cifrada. Passaram seis verificações no PostgreSQL, 501 testes Node no Compose Linux e a revisão independente. [Eventos comerciais](04-19-PLAN.md)
