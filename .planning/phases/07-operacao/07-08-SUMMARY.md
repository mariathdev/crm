---
phase: 07-operacao
plan: '08'
status: complete
completed: 2026-11-29
---

# Catálogo Transit e restauração

PostgreSQL persistiu 16 envelopes Transit de duas versões e oito ponteiros ativos para duas empresas. OpenBao abriu registros anteriores e posteriores à rotação. Dois comandos concorrentes com o mesmo envelope obtiveram uma publicação e um replay. O runtime teve a alteração recusada e o operador de custódia teve a leitura de contatos e a regravação de versões recusadas. A revisão independente também executou 10 testes de Transit e transações.

A cópia lógica foi reaplicada em outra base PostgreSQL. As linhas cifradas, HMACs, envelopes e ponteiros coincidiram. Uma prova separada mostrou que a abertura do envelope histórico exige a credencial Transit. A prévia Compose aplicou a migração 084 ao volume existente e voltou a responder HTTP 204. A ativação operacional do OpenBao e a emissão controlada de chaves na VPS continuam pendentes.
