---
phase: 04-migracao
plan: '98'
status: complete
completed: 2026-11-30
---

# Retomada de esperas restauradas

A migração 111 registra a confirmação autenticada por empresa, espera e geração. O ator original confirma a revisão vigente e o contato da carteira. O executor verifica novamente as permissões e o comprovante da geração antes dos efeitos. Um novo preparo da cópia gera outra pausa para uma espera ainda pendente. O preparo recusa comprovantes posteriores à geração da cópia.

O ensaio HTTP no corte PostgreSQL verificou duas preparações, recusa da geração anterior, confirmação concorrente, um recibo por geração e um efeito final. Chromium confirmou a ação por teclado, replay e uma única etiqueta. O roteiro SQL verificou RLS e repetição das migrações. Passaram 35 regressões e sondagens independentes.

A massa do primeiro ensaio referenciava um rascunho já retirado. O roteiro de corte preservou um rascunho de retomada vigente e passou a verificar essa condição no catálogo recuperado.
