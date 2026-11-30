---
phase: 05-qualidade
plan: '02'
status: complete
completed: 2026-11-29
---

# Papéis comerciais no produto

Atendimento, comercial e gerência passaram no Chromium em 1440 e 390 px com uma base PostgreSQL sintética. O ensaio comparou as permissões das rotas e a navegação. Confirmou acesso de consulta e paginação para atendimento, ausência da biblioteca e das automações no perfil comercial do ensaio, e administração da biblioteca e leitura de automações no perfil de gerência.

A verificação encontrou dois problemas na interface. A regra que selecionava o último botão de cada linha ocultava a paginação para atendentes. A navegação da gerência dependia de um controle do compositor, mesmo quando o gerente podia administrar a biblioteca. Os botões de retirada agora declaram a capacidade requerida e a navegação usa a mesma entrada da biblioteca. A confirmação no Chromium usou os ativos atualizados da árvore de trabalho e o servidor PostgreSQL local. [Teste](../../../tests/postgres-product-smoke.py)
