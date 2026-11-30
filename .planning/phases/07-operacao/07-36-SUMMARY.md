---
phase: 07-operacao
plan: '36'
status: complete
completed: 2026-11-29
---

# OPS-39 · Recusa do PITR sem o WAL do alvo

A prova anterior interpretava o retorno bem-sucedido de partida do `pg_ctl` como aceitação do destino. O novo ensaio exige o erro FATAL que indica alvo de recuperação inalcançável e falha se o banco atende uma consulta. A revisão acrescentou prazos da conexão, do SQL e do processo de sondagem. Três execuções isoladas na VPS confirmaram o alvo íntegro, a recusa sem o segmento e as duas empresas isoladas. [Ensaio PITR](../../../tests/postgres-point-in-time.sh)

A jornada HTTP integral atingiu 260 s no primeiro ensaio da VPS. A janela dessa jornada passou a 340 s e as asserções foram preservadas. O corte local terminou com código zero. A jornada HTTP principal durou 220,210 s. A mesma execução conferiu a cópia de duas empresas, anexos cifrados, importação de WebAuthn, o bloqueio restaurado e 14 verificações de fila e conciliação. [Jornada HTTP](../../../tests/postgres-http-history.test.js)
