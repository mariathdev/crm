---
phase: 05-qualidade
plan: '28'
status: complete
completed: 2026-11-29
---

# QA-28 · Espera do webhook no editor

O detalhe do rascunho permite a consulta quando empresa, ator, fluxo, revisão, carteira e perfil de validação coincidem. O editor reutiliza os controles de consulta e confirmação em modo webhook. A revisão independente conferiu os campos e a preservação dos modos manual e caixa. [Editor](../../../public/workflows.js) · [Escopo no escritor](../../../storage/demo-postgres-writer.js)

Em 390 px, o Chromium confirmou o webhook restaurado pelo teclado, verificou o corpo do PATCH, devolveu o foco à consulta e reconheceu a repetição concorrente. O servidor manteve uma saída da entrega e o mesmo recibo após reiniciar. Sem o perfil, o detalhe omitiu o indicador e a consulta foi recusada. [Prova HTTPS e PostgreSQL](../../../tests/crm-mfa-smoke.py)
