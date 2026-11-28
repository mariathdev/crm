---
phase: 04-migracao
plan: '01'
status: complete
completed: 2026-11-28
---

# Intenção cifrada, reserva e conciliação

A migração 005 registra a intenção e a alteração de negócio na mesma transação. A intenção permite deduplicar a chave do comando por empresa e tipo. O repositório confirma que a carga anterior coincide antes de reutilizar uma intenção. As reservas usam o relógio do PostgreSQL e perdem validade antes de iniciar um efeito. A migração 006 registra autorização, motivo de bloqueio, resultado incerto e recibo cifrado. [Intenções](../../../storage/send-intents.js) · [Executor](../../../storage/manual-send-worker.js)

A autorização lê ator, capacidade, lead, destino e supressão na mesma transação que registra a tentativa. Antes de usar o executor em uma instalação migrada, os leitores reais e as rotas de revogação precisam coordenar seus locks. A tentativa iniciada nunca volta à reserva. A mesma tentativa pode confirmar um recibo tardio comprovado. Quando outro executor já registra a confirmação, o resultado do worker devolve o estado persistido.

O PostgreSQL 18.7 passou 11/11 verificações, incluindo duas empresas, rollback, disparo único após reserva vencida, reinício, revalidação do ator, recibo tardio e confirmação concorrente. O dump lógico conferiu treze intenções e seis tentativas com conteúdo e recibo protegidos. A revisão independente identificou o caso de confirmação concorrente, que passou no roteiro consolidado após a correção. [Testes](../../../tests/postgres-send-reconciliation.test.js) · [Diário](../../../progress.txt)

O envio usa transporte sintético. O corte para o banco de destino ainda precisa de leitores transacionais dos domínios reais, medição do orçamento de conexão das chaves, privacidade do canal e reconciliação por provedor.
