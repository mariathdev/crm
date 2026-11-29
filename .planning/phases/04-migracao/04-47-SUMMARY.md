---
phase: 04-migracao
plan: '47'
status: complete
requirements: [DAT-01, IDT-01, INT-01, CRY-01]
---

# MIG-45 · Carga cifrada das concessões OAuth

A carga autentica o cofre da empresa, seleciona um ordinal e verifica a titularidade na mesma raiz. O destino cifra os identificadores, credenciais e referências e autentica o status e a classificação do conteúdo. A chave estrangeira exige a prova exata do aplicativo na base da concessão, incluindo versão, revisão, data e SHA-256 do envelope.

O ensaio restaurou cinco concessões e dois aplicativos em duas empresas, incluindo titular inativo, revisão divergente, desconexão e conteúdo incompleto. A revisão independente confirmou a recusa de uma prova de outra base com cifrado diferente, de uma data de origem alterada e de titular fora da empresa. Renovação e recursos ficaram pausados. [Procedimento](../../../storage/migrations/README.md#carga-e-restauro-das-concessões-oauth)

Passaram 51 testes focados no Windows, 569 no Compose Linux e a regressão PostgreSQL. A prévia local respondeu HTTP 200. [Conciliação da carga OAuth](04-48-PLAN.md)
