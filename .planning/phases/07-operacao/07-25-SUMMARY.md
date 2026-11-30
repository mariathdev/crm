---
phase: 07-operacao
plan: '25'
status: complete
completed: 2026-11-29
---

# OPS-28 · Oposição posterior ao backup

O comando local confirma a oposição no PostgreSQL de origem e gera um comprovante cifrado. O preparo aplica a marca em transação, valida a empresa e o índice autenticado do contato e mantém a marca como parte da autoridade de envio. O arquivo tem acesso privado. O backup seguinte conserva a marca e o preparo autentica as marcas existentes. [Migração](../../../storage/migrations/132-inbox-restore-suppressions.sql) · [Runbook](../../../deploy/VPS.md)

O ensaio integrado capturou e reaplicou pelo CLI uma oposição posterior à cópia. Os contatos tinham a mesma coordenada em duas empresas. O destino manteve uma marca após repetir o preparo, bloqueou o envio na empresa selecionada e preservou o acesso da segunda. A prova recusou troca de empresa, argumentos ambíguos, gravação sobre arquivo existente e uma marca persistida com autenticação corrompida. O restauro seletivo sob RLS recuperou o comprovante cifrado e recusou a cópia que omitia o índice. O procedimento de retorno histórico recusa cópias com essa marca. O ensaio cobre oposição a contato no perfil sintético local. [Teste](../../../tests/postgres-cutover-rehearsal.test.js)
