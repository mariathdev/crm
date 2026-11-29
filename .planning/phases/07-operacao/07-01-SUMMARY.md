---
phase: 07-operacao
plan: '01'
status: complete
completed: 2026-11-29
---

# Linha de base de leitura PostgreSQL

A primeira medição usou a prévia via Docker Desktop, a migração 079, uma sessão sintética, seis conexões concorrentes e 48 leituras por rota. Foram 288 respostas HTTP 200 em 2,280 s.

| Rota | Mediana | p95 | Maior resposta |
|---|---:|---:|---:|
| Quadro | 83,30 ms | 107,87 ms | 3.050 bytes |
| Biblioteca, primeira página | 36,41 ms | 61,03 ms | 6.657 bytes |
| Biblioteca, segunda página | 41,16 ms | 55,63 ms | 304 bytes |
| Catálogo de automações | 34,95 ms | 49,67 ms | 845 bytes |
| Agenda | 40,79 ms | 59,56 ms | 559 bytes |
| Perfil da empresa | 39,64 ms | 56,09 ms | 812 bytes |

O resultado é uma linha de base local. O ensaio de capacidade do piloto ainda requer volume e critérios acordados, concorrência entre empresas, mutações, SSE, filas e medição de recursos. [Comando de medição](../../../tests/postgres-load-smoke.py)
