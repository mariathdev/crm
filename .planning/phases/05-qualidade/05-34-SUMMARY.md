---
phase: 05-qualidade
plan: '34'
status: complete
completed: 2026-11-30
---

# QA-34 · Refluxo e atalho para o conteúdo

No Chromium, o pipeline a 320 pixels CSS excedia a largura da janela em 5 pixels. O cabeçalho compacto agora permite quebrar o título e conserva os botões de busca, saída e conta dentro da janela. O atalho inicial leva o foco ao conteúdo principal e Tab alcança o próximo controle.

A prévia PostgreSQL 137 passou a 320 e 640 pixels CSS. O ensaio anterior de marca e contraste também passou a 390 e 1440 px. As larguras compactas exercitam o refluxo equivalente a 400% e 200% de ampliação de uma área de 1280 pixels CSS. [Teste](../../../tests/postgres-product-smoke.py)
