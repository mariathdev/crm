---
phase: 07-operacao
plan: '22'
status: complete
requirements: [OPS-01, JOB-01, PRI-01]
---

# OPS-25 · Consulta de filas no PostgreSQL

A consulta local devolve tamanho e idade da fila, pausas, reservas vencidas e tentativas incertas. Usa `crm_backup`, uma transação somente de leitura, relógio PostgreSQL e limite de quatro segundos. Os dados de origem continuam nos envelopes e a saída traz apenas agregados.

Na prévia PostgreSQL 125 a consulta retornou as categorias vazias e recusou elevação a partir do papel do aplicativo. Na massa descartável, separou uma intenção vencida de outra pausada e as três situações SMTP. A idade começou na reserva real. O ensaio focal passou 14 testes de fila e as asserções da consulta. A revisão independente conferiu limites, papel de leitura e estados de recuperação. O procedimento está documentado para uso local pela operação. [Plano](07-22-PLAN.md) · [VPS](../../../deploy/VPS.md)
