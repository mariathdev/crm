---
phase: 05-qualidade
plan: '30'
status: complete
completed: 2026-11-29
---

# QA-30 · Exportação individual pela ficha

O detalhe PostgreSQL indica se a ficha suporta a exportação individual para o membro. O botão valida a ficha, a sessão e o identificador retornado antes de gerar o JSON. A Central preserva o CSV e o JSON gerais. A leitura individual é abortada ao recolher ou fechar a ficha, trocar de conta ou cargo e invalidar a permissão. [Ficha](../../../public/app.js) · [Sessão](../../../public/session.js)

O Chromium a 390 px baixou um arquivo com nome numérico, uma ficha e seu IMAP. A revisão apontou a janela de transição e a ficha recolhida. O reteste simulou uma resposta tardia após recolher, fechar e iniciar a troca de empresa. Nenhuma gerou arquivo. O ensaio verificou também a reabertura da mesma ficha, corrigida para reconstruir os controles. [Jornada](../../../tests/crm-mfa-smoke.py)
