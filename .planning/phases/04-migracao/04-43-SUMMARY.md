---
phase: 04-migracao
plan: '43'
status: complete
requirements: [DAT-01, CRY-01, IAG-01, MAR-01]
---

# MIG-41 · Carga cifrada dos materiais das empresas

O leitor autentica a empresa e a raiz, abre o ordinal selecionado e recalcula o SHA-256 dos bytes. Os materiais verificados recebem envelope autenticado e checkpoint na mesma transação. Arquivos divergentes ficam sob custódia da origem com diagnóstico por ordinal. Documentos válidos podem ser migrados mesmo quando a empresa não tem perfil.

O ensaio restaurou cinco materiais e cinco checkpoints em duas empresas com IDs locais coincidentes. Verificou bytes e extração, arquivo de 8 MiB, imagem com extração vazia, logotipo selecionado e logotipo anterior. A revisão independente confirmou a leitura de uma cópia UTF-16BE e a recusa de chave de outra empresa. A publicação ficou pausada. [Procedimento](../../../storage/migrations/README.md#carga-e-restauro-cifrado-dos-materiais)

Passaram 35 testes focados no Windows, 558 no Compose Linux e a regressão PostgreSQL. A prévia local respondeu HTTP 200. [Conciliação de perfis e materiais](04-44-PLAN.md)
