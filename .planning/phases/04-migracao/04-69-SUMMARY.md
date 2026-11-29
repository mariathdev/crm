---
phase: 04-migracao
plan: '69'
status: complete
requirements: [DAT-01, IDT-02, CAM-01, JOB-01, CRY-01]
---

# MIG-67 · Arquivo cifrado da configuração de canais

A migração 037 guarda configuração e seleção padrão em envelopes separados e vinculados à empresa, à identidade, ao manifesto e aos checkpoints. A seleção comprovada referencia o envelope exato do canal elegível. Dois canais com a mesma conta ativa permanecem em revisão. O arquivo preserva pausas históricas e arquivamentos, e o pareamento das sessões continua sob custódia. [Procedimento](../../../storage/migrations/README.md#arquivo-cifrado-da-configuração-dos-canais)

Uma sessão auditada cobre as duas etapas. A revisão confirmou a recusa de troca de base, ordinal incompatível e texto SQLite corrompido, além da limpeza dos buffers emprestados. O PostgreSQL ensaiou interrupção após INSERT, retomada, troca do envelope selecionado e restauro de seis canais de duas empresas, três seleções e seus checkpoints. A recuperação usou chaves históricas e manteve as conexões e os efeitos pausados.

Passaram 615 testes no Compose Linux, oito no recorte PostgreSQL com restauro e a revisão independente. O ensaio de isolamento confirmou a reversão do DDL, a aplicação repetida de 001 a 037 e FORCE RLS. A prévia local respondeu HTTP 200. [Arquivo de agentes](04-70-PLAN.md) · [Arquivo de ações](04-71-PLAN.md)
