---
phase: 04-migracao
plan: '62'
status: complete
requirements: [DAT-01, IDT-01, AUTO-01, JOB-01, CRY-01]
---

# MIG-60 · Arquivo cifrado das definições de automação

A migração 034 conserva cada definição no escopo da empresa, do manifesto e do ordinal. O envelope inclui o grafo reconhecido pelo motor, gatilho, nome, canal e datas. Estado de habilitação, necessidade de reprovisionar o webhook e pausas são autenticados. O token antigo de entrada fica sob custódia na origem. Definições inválidas ficam pendentes por ordinal. [Procedimento](../../../storage/migrations/README.md#carga-e-restauro-das-definições-de-automação)

O ensaio restaurou quatro definições de duas empresas com IDs locais iguais. Verificou rascunhos, cabeçalhos privados cifrados, repetição concorrente, reversão do lote interrompido, recusa de papéis ou bases divergentes e recuperação com chaves históricas. A revisão independente conferiu vínculos, RLS, metadados autenticados e limpeza dos bytes emprestados.

Passaram 596 testes no Docker. O verificador confirmou reversão, reaplicação das migrações 001 a 034 e FORCE RLS. A prévia local respondeu HTTP 200. [Arquivo cifrado das execuções](04-63-PLAN.md)
