---
phase: 07-operacao
plan: '35'
status: complete
completed: 2026-11-29
---

# OPS-38 · Carga mista no PostgreSQL 137

A revisão `33bcc3c` completou 1.600 requisições em 30,333 s na prévia descartável. Doze operadores representaram a primeira empresa e quatro representaram a segunda. O ensaio confirmou as duas assinaturas SSE e conferiu o contexto do quadro. Cada operador fez dez rodadas de seis consultas e quatro operações de entrada, envio, repetição e métrica. Todos os cenários tiveram zero erro.

| Operação | p95 da primeira empresa | p95 da segunda empresa |
| --- | ---: | ---: |
| Quadro | 613,18 ms | 620,00 ms |
| Entrada | 200,67 ms | 252,77 ms |
| Envio simulado confirmado | 1.132,31 ms | 1.040,52 ms |
| Repetição reconhecida | 408,15 ms | 403,13 ms |
| Métricas do contato | 275,23 ms | 356,03 ms |

O ensaio usou dados sintéticos no Windows com Compose e PostgreSQL. A distribuição das sub-redes foi ajustada somente na cópia de teste. Os volumes da prévia principal foram preservados. [Carga e isolamento SSE](../../../tests/postgres-load-smoke.py)
