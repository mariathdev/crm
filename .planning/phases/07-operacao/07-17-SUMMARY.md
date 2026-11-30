---
phase: 07-operacao
plan: '17'
status: complete
completed: 2026-11-30
---

# Preparação da autenticação após restauro

A migração 102 adiciona a preparação offline do banco restaurado. O comando exige a conexão exclusiva do escritor e revoga, na mesma transação, sessões, desafios WebAuthn, links administrativos, recuperações por e-mail e convites ainda utilizáveis. A revogação de convites grava novo envelope e conserva o comprovante SMTP.

A prova clonou o PostgreSQL antes do titular usar a recuperação, com sessão, desafio, dois links de recuperação e convite entregue. Uma conexão sem a trava recebeu recusa. O comando removeu duas solicitações na primeira execução, incluindo uma entrada que aguardava na fila. A segunda execução encontrou zero solicitações ou convites. O Chromium recusou as autorizações da cópia, abriu nova sessão com a senha e a credencial WebAuthn preservadas e confirmou ausência de novos e-mails. O banco de origem completou a recuperação em seguida.

O ensaio de corte passou 16 testes. A revisão independente passou 39 testes Node e sondagens de rollback, operação idempotente e comprovante SMTP. A decisão operacional aplica-se ao destino isolado antes de liberar o gateway. [Procedimento de restauração](../../../deploy/VPS.md#autenticação-após-restauro)
