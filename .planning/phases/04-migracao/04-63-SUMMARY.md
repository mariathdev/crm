---
phase: 04-migracao
plan: '63'
status: complete
requirements: [DAT-01, IDT-01, AUTO-01, JOB-01, CRY-01]
---

# MIG-61 · Arquivo cifrado das execuções e pontos de espera

A migração 035 arquiva o grafo executado, a posição, o prazo e o contexto de automação. O arquivo autentica estado e disposição para recuperação e vincula cada execução à mesma empresa, identidade, manifesto e ao envelope exato da definição. A prova inclui a habilitação histórica tanto na comparação com a origem quanto na referência do PostgreSQL. Os checkpoints de automação identificam um registro por lote. Workers e efeitos permanecem pausados. [Procedimento](../../../storage/migrations/README.md#carga-e-restauro-das-execuções-de-automação)

O ensaio restaurou 26 execuções e 27 definições de duas empresas com IDs locais coincidentes e chaves históricas. Verificou esperas, cancelamento durante envio, definição alterada, definição ausente, grafo inválido, substituição de envelope, reversão e retomada concorrente. A revisão independente aprovou os vínculos, a recusa de uma definição recifrada com habilitação divergente e a limpeza de buffers privados.

Passaram 597 testes no Docker e os quatro testes PostgreSQL focados de definições e execuções. A prova confirmou reaplicação das migrações 001 a 035, reversão e FORCE RLS. A prévia local respondeu HTTP 200. [Inventário dos recebimentos e efeitos](04-64-PLAN.md)
