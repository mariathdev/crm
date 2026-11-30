---
phase: 04-migracao
plan: '83'
status: complete
completed: 2026-11-30
---

# Ativação das regras de entrada PostgreSQL

A migração 093 guarda a cadeia autenticada de ativações e pausas. Cada nova entrada consulta a revisão ativa e grava o destino e a regra na mesma transação do contato. A revisão em uso continua vinculada à seleção original quando outro rascunho é salvo. A criação explícita pela caixa arquivada conserva o funil que a pessoa escolheu.

O corte integrado passou 15 testes. Conferiu duas empresas com destinos diferentes, repetição do comando, pausa concorrente com a entrada, destino padrão, restauração do recibo e recusa da cópia que perdeu a referência de ativação. O Chromium passou em 1440 e 390 px, incluindo repetição após a perda da resposta e atribuição de nova entrada antes e depois da pausa. A revisão independente verificou autorização, autenticação dos envelopes e compatibilidade dos registros anteriores.

A primeira origem de campanha capturada pela Central segue no plano 04-84. O aceite integrado de produção continua no plano 04-75.
