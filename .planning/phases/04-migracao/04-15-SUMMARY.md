---
phase: 04-migracao
plan: '15'
status: complete
requirements: [DAT-01, FUN-01, CRY-01]
---

# MIG-13 · Carga cifrada das regras de roteamento

A migração 010 mantém nomes, condições e IDs de origem das regras em envelopes autenticados. A tabela exige que regra e catálogo tenham checkpoints de seus respectivos domínios, com o mesmo manifesto e empresa. Uma chave composta vincula a regra à etapa, ao funil e ao lote do catálogo. A ordem de prioridade e o desempate pelo ID legado são preservados por ordinais.

O carregador confirma a projeção cifrada e o checkpoint do catálogo antes de preparar as regras. A transação revalida o catálogo, grava o lote e confere as referências e os envelopes. A reaplicação compara as coordenadas e o conteúdo decifrado. Uma empresa sem regras recebe checkpoint com contagem zero.

O ensaio restaurou cinco regras e seis checkpoints em três empresas, incluindo uma empresa sem regras. Duas empresas com IDs locais coincidentes produziram as mesmas escolhas do SQLite, inclusive com empate de prioridade e regra desativada em funil arquivado. Passaram seis verificações no PostgreSQL, 494 testes Node no Docker e a revisão independente. O ensaio de esquema confirmou rollback, reaplicação de 001 a 010 e RLS forçada. [Vínculos de leads](04-16-PLAN.md)
