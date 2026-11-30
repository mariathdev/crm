---
phase: 06-provedores
plan: '08'
status: complete
completed: 2026-11-30
---

# Perfil PostgreSQL para homologação na VPS

A migração 107 libera a origem canônica no registro WebAuthn. O perfil exige Linux, loopback, TLS PostgreSQL, autenticação WebAuthn e proprietário sintético. A aplicação recusa HTTP direto fora da sonda privada, domínios alternativos e a configuração de transportes externos.

O ensaio Docker confirmou o desafio WebAuthn no domínio canônico, TLS com validação de nome e autoridade para escritor, autenticação e relatórios. A composição foi conferida sem portas publicadas. Um Caddy real compartilhou o namespace da aplicação em duas redes isoladas. A borda respondeu HTTP 401 e a interface do banco recusou TCP no mesmo endereço da porta do gateway. A revisão independente passou sete testes de origem e configuração.

A consulta administrativa remota confirmou que a instalação anterior está saudável e contém apenas o titular sintético ainda sem senha, sem contatos, mensagens ou campanhas. A troca pública depende do primeiro acesso PostgreSQL e da revisão de distribuição aprovada. A custódia TLS foi preparada em diretório isolado da VPS.
