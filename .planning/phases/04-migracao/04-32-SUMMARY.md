---
phase: 04-migracao
plan: '32'
status: complete
requirements: [DAT-01, AGE-01, INT-01, CRY-01, JOB-01]
---

# MIG-30 · Carga cifrada das configurações de agenda

A leitura privada autentica o marcador de origem e seleciona uma página da cópia conferida. O PostgreSQL fixa a paginação por empresa e raiz e liga cada agenda à identidade e à página e versão corretas do checkpoint. Visibilidade, atividade, capacidade de escrita e estado OAuth original ficam disponíveis na conciliação. A sincronização permanece pausada.

O envelope cifrado e autenticado guarda nome, fuso, horários originais, cabeçalhos de conector e referências de recursos nativos. A leitura técnica continua sanitizada. O registro OAuth candidato requer validação própria. A revisão independente confirmou a recusa de um checkpoint de outra página e a leitura de uma configuração legada cujo envelope ultrapassa 1 MiB.

O PostgreSQL restaurou cinco agendas, duas origens e cinco checkpoints de agendas em duas empresas. O ensaio preservou configurações privadas, compartilhadas, arquivadas e de leitura. Passaram sete verificações PostgreSQL, 530 testes no Compose Linux e a revisão independente. [Carga cifrada de compromissos](04-33-PLAN.md)
