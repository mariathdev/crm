---
phase: 04-migracao
plan: '91'
status: complete
completed: 2026-11-30
---

# Recuperação de acesso do titular por e-mail no PostgreSQL

A migração 101 registra a solicitação cifrada. O endpoint responde da mesma forma antes de consultar a identidade. A solicitação tem limite próprio para preservar login, WebAuthn e recuperação administrativa. O executor consulta a identidade após responder, conserva somente o hash do link e confirma a entrega do relay fora da transação. A fila conserva o intervalo de cinco minutos por endereço e expurga em lotes estados terminais vencidos com mais de 24 horas.

No Chromium, o titular solicitou por teclado e recebeu um único e-mail `[CRM]` pelo relay STARTTLS. O endereço desconhecido teve a mesma resposta e ficou sem entrega. O link administrativo permaneceu válido até o aceite. O link do e-mail exigiu a chave WebAuthn cadastrada. A troca de senha consumiu a solicitação, invalidou o link administrativo e revogou a sessão anterior. A senha nova iniciou WebAuthn no login.

O restauro preservou a solicitação consumida e a descartada. O teste conferiu o expurgo do terminal vencido, ausência dos endereços e links na cópia, e isolamento da tabela fora da conexão exclusiva. A revisão independente passou 52 testes Node e sondagens de transação e criptografia. A recuperação por SMTP está restrita à homologação sintética do titular. A etapa operacional 07-17 revoga as autorizações transitórias de uma cópia anterior ao consumo antes da abertura do CRM.
