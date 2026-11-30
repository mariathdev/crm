---
phase: 08-lancamento
plan: '05'
status: complete
completed: 2026-11-30
---

# Prévia PostgreSQL e versão histórica explícita

A composição raiz usa um perfil e um serviço chamados `legacy-preview` para a caracterização documentada da instalação anterior. A configuração padrão confirmou zero serviços selecionados. Os perfis PostgreSQL e HTTPS histórico selecionaram somente suas dependências de teste.

O iniciador abriu a revisão `91e5aa1` na porta 4211, com login HTTP 200, prontidão PostgreSQL HTTP 204, migração 091 e a imagem própria da porta. A inspeção do processo encontrou zero descritores abertos para bancos legados. A prévia histórica antiga da porta 4183 foi parada com seu volume preservado.
