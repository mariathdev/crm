---
phase: 02-identidade
plan: '02'
status: complete
completed: 2026-11-28
---

# Matriz de acesso e Central de Leads

A [matriz](MATRIZ-DE-ACESSO.md) descreve os sete perfis persistidos e o escopo de leitura e ação por empresa e recurso. A Central exige criação mais leitura no cadastro e no lote, inclusive após receber o corpo da requisição. Duplicatas sem autorização devolvem um erro genérico por linha. Perfis personalizados precisam de revisão prévia quando possuem edição e leitura sem criação.

As verificações passaram em Windows e Linux: 424/424 na suíte Node e 74/74 no Chromium. As verificações de navegador incluem formulário, importação, contraste, teclado, duas empresas, exportação e revogação durante upload. [Diário](../../../progress.txt)
