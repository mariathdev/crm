---
phase: 07-operacao
plan: '33'
status: complete
completed: 2026-11-29
---

# OPS-36 · Oposição registrada pelo operador

A migração 137 guarda o primeiro comprovante cifrado de oposição vinculado à empresa e ao contato. A transação exige sessão ativa, edição e carteira. O escritor serializa o registro com a autorização de envio. Uma repetição autentica a prova original. O preparo da restauração reabre as provas e o utilitário de retorno histórico recusa uma cópia que perderia o bloqueio. [Migração](../../../storage/migrations/137-inbox-contact-oppositions.sql) · [Autoridade do contato](../../../storage/inbox-contact-authority.js)

A jornada PostgreSQL registrou a oposição durante STARTTLS. A tentativa ficou bloqueada e o relay sintético recebeu zero comandos MAIL FROM adicionais. Uma nova tentativa recebeu 409. O teste recusou outra empresa, um atendente sem edição e uma tentativa de desmarcar. Confirmou o bloqueio após reiniciar e releu as mensagens anteriores. O envio que já cruzou seu último ponto de autorização permanece sujeito à confirmação ou conciliação do transporte. [Jornada SMTP](../../../tests/crm-mfa-smoke.py)

A cópia PostgreSQL conservou o mesmo envelope e RLS. O preparo aceitou a prova íntegra e recusou um destino isolado com a etiqueta criptográfica alterada. A jornada focada terminou com código zero. [Verificação do restauro](../../../tests/postgres-context-smoke.py)
