---
phase: 04-migracao
plan: '42'
status: complete
requirements: [DAT-01, CRY-01, IAG-01, MAR-01]
---

# MIG-40 · Carga cifrada dos perfis das empresas

O repositório autentica a cópia de operações sob custódia antes de ler o perfil privado. Conserva a codificação e os bytes da origem, a decisão de compartilhamento e os diagnósticos num envelope autenticado. O checkpoint e a autoria passam pela identidade importada da mesma empresa e raiz. A referência histórica ao logotipo continua cifrada até a conciliação com os materiais.

A revisão independente confirmou a leitura de uma cópia UTF-16LE com preservação dos bytes e a recusa da chave de outra empresa. O ensaio PostgreSQL recuperou três perfis e três checkpoints com as chaves históricas, incluindo um caso com autoria e logotipo pendentes. A publicação para agentes permaneceu pausada. [Procedimento](../../../storage/migrations/README.md#carga-e-restauro-cifrado-dos-perfis)

Passaram 32 testes focados no Windows, 555 no Compose Linux e a regressão PostgreSQL. A prévia local respondeu HTTP 200. [Carga cifrada dos materiais](04-43-PLAN.md)
