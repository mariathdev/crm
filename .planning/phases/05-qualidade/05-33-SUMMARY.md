---
phase: 05-qualidade
plan: '33'
status: complete
completed: 2026-11-30
---

# QA-33 · Foco durante atualizações em tempo real

A caixa e o pipeline comercial recuperam o foco pelo identificador do cartão quando uma atualização redesenha a lista. Se o cartão sai do resultado, a busca recebe o foco. A atualização preserva o foco de controles externos à lista. A descrição da caixa passou a identificar as conversas da empresa.

O Chromium confirmou a chegada de novas mensagens com o cartão focado a 390 e 1440 px, a saída do resultado após atualizar o nome, a busca focada durante outra entrada e a mudança de etapa com foco no mesmo cartão. Uma segunda sessão fez as gravações no PostgreSQL 137 do Compose descartável. [Teste](../../../tests/postgres-card-focus-smoke.py)
