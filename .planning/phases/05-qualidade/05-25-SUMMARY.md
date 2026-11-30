---
phase: 05-qualidade
plan: '25'
status: complete
completed: 2026-11-29
---

# QA-25 · Marca e navegação no PostgreSQL

O Chromium conferiu a prévia PostgreSQL 130 a 1440 e 390 px. Carregou a Noto Sans, usou a assinatura horizontal a partir de 220 px e mostrou o símbolo na navegação estreita. Em ambas as larguras, o indicador de foco atingiu 11,62:1, o texto do item ativo atingiu 5,04:1 e a navegação por teclado passou. [Manual](../../../manual_da_marca_crm.pdf) · [Contraste de texto](https://www.w3.org/WAI/WCAG22/Understanding/contrast-minimum.html) · [Contraste de controles](https://www.w3.org/WAI/WCAG22/Understanding/non-text-contrast.html)

O verificador ganhou `--brand-only` para repetir a leitura sem alterar a prévia. O ensaio completo também passou na biblioteca, paginação, download e prévia da automação. O perfil de atendimento, comercial e gerência tem evidência anterior no 05-02. O aceite formal permanece com Produto e Design. [Teste](../../../tests/postgres-product-smoke.py) · [Papéis](05-02-SUMMARY.md)
