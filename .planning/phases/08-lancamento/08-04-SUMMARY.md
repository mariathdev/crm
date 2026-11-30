---
phase: 08-lancamento
plan: '04'
status: complete
completed: 2026-11-30
---

# Manifesto de lançamento com a evidência do CI

O comando vinculou o TAR de `5be5869` à tentativa 1 do CI privado `46343895753` e conferiu oito etapas aprovadas. A consulta exige o hash do workflow revisado, os dados do repositório de origem, o evento de push em `main`, SHA, tentativa e job. O CI cancelado, o CI de outro commit e o hash divergente foram recusados no ensaio. A referência Git local de substituição também foi ignorada, e o TAR produzido com o objeto substituto foi recusado.

A revisão independente passou 20 verificações sintéticas e releu o procedimento de lançamento. O manifesto registra os metadados da tentativa consultada. A distribuição e o aceite do candidato continuam no procedimento próprio. [Verificador](../../../deploy/release-fingerprint.py) · [VPS](../../../deploy/VPS.md)
