---
phase: 05-qualidade
plan: '36'
status: complete
completed: 2026-11-30
---

# QA-36 · Assinatura vetorial e indicadores conhecidos

O PDF usava o PNG da assinatura. O relatório agora desenha os contornos e degradês do SVG oficial, com 182 pontos de largura e Noto Sans nos textos de apoio. O conversor MIT foi fixado em versão exata e recebe somente o arquivo do repositório. A primeira renderização revelou que as dimensões internas do SVG exigiam escala explícita. A capa foi renderizada novamente e a regressão confere a escala, a presença dos degradês, a ausência de imagens e a paginação.

A prévia PostgreSQL 137 passou no Chromium a 1440 e 390 px com três contatos sintéticos, um ganho, uma perda, um aberto, conversão de 33,33% e uma amostra humana. O download manteve assinatura vetorial e indicadores sem incluir as mensagens. Passaram quatro testes específicos de PDF. [Manual](../../../manual_da_marca_crm.pdf) · [Testes](../../../dashboard-pdf.test.js) · [Conversor SVG](https://github.com/pdfmake/svg-to-pdfkit)
