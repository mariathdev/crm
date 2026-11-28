---
phase: 04-migracao
plan: '13'
status: complete
requirements: [DAT-01, FUN-01, CRY-01]
---

# MIG-12 · Carga cifrada do catálogo de funis

A migração 009 cria o catálogo e suas etapas sob RLS forçada. Os IDs legados, nomes e metadados privados ficam no envelope. Ordinais locais mantêm os vínculos por chave composta da mesma empresa e do mesmo checkpoint. A cifra autentica as coordenadas do registro, com chaves por empresa e finalidade. O catálogo histórico usa as etapas do CRM e registra datas desconhecidas quando ausentes na origem.

O leitor entrega o conteúdo da empresa escolhida após conferir a cópia e o manifesto. A preparação verifica a disponibilidade da chave para leitura antes de obter conexão. O checkpoint, as gravações e a conferência dos envelopes persistidos ficam na mesma transação. A reaplicação confronta as coordenadas e o conteúdo decifrado com a projeção aceita. A revisão confirmou que chaves retornadas depois do fechamento ficam indisponíveis para a cifra do lote.

O ensaio restaura três funis, nove etapas e dois checkpoints de duas empresas. A cópia lógica feita com o papel de backup ficou livre dos marcadores em nomes, descrições e em um ID de origem controlado por usuário. Sete verificações passaram no PostgreSQL descartável, incluindo concorrência, rollback e recusa de referências cruzadas. A migração foi repetida sem alteração e o teste de DDL confirmou rollback e RLS forçada. Passaram 485 testes Node no Compose Linux e o ensaio de rotação com OpenBao. [Repositório](../../../storage/pipeline-catalog.js) · [Próximo plano](04-14-PLAN.md)
