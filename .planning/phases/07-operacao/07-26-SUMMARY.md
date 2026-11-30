---
phase: 07-operacao
plan: '26'
status: complete
completed: 2026-11-29
---

# OPS-29 · Consultas da autoridade de contato

A leitura sob RLS usa a mesma transação para ler o contato e identificar a marca restaurada de oposição. A marca continua autenticada antes de entrar na decisão. A revisão independente verificou a chave por empresa e contato, a cardinalidade e a trava compartilhada com o preparo do restauro. [Leitura da autoridade](../../../storage/inbox-contact-authority.js)

O ensaio integrado de corte terminou com código zero e preservou os efeitos da oposição na empresa correta. Na prévia PostgreSQL 135, quatro clientes fizeram cinco rodadas em seis rotas de leitura. As 120 respostas passaram em 5,562 s, com p95 do quadro de 1.161,73 ms nesse ensaio curto. A consulta a menos foi conferida no código. [Corte integrado](../../../tests/postgres-cutover-rehearsal.test.js)
