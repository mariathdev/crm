---
phase: 05-qualidade
plan: '42'
status: complete
completed: 2026-12-04
---

# QUAL-42 · Navegação lateral e metodologia do Dashboard

O seletor de empresa reserva espaço para o avatar e a seta, com reticências para nomes longos. O botão do cabeçalho recolhe a lateral e devolve espaço ao conteúdo. A preferência de desktop persiste no navegador. A gaveta móvel mantém seus rótulos, o ciclo de Tab e o retorno de foco. O cabeçalho perdeu o rótulo Ambiente local.

O Dashboard agora oferece uma única ação geral, **Como calculamos**. O diálogo reúne as definições, as observações de cobertura e a data inicial do histórico quando disponível.

O QA independente verificou 320, 390, 960, 961 e 1440 px, navegação por teclado e nomes longos. A suíte Chromium percorreu 12 telas e 6 diálogos com zero falhas. A prévia PostgreSQL na porta 4213 confirmou as alterações com os dados nativos. O ambiente isolado usou sub-redes dedicadas após o Docker informar que o conjunto automático de endereços estava esgotado.
