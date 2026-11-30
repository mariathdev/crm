---
phase: 07-operacao
plan: '37'
status: complete
completed: 2026-11-29
---

# OPS-40 · Fontes históricas fora da prévia

A prévia usava PostgreSQL 18.7 no esquema 137 e tinha zero descritores SQLite abertos. O volume do aplicativo ainda guardava oito arquivos da migração. O TAR foi protegido pelo DPAPI da conta Windows. O ensaio abriu a cópia em tmpfs e conferiu os oito SHA-256, UID, GID, modos e horários de modificação. O primeiro ensaio por pipe com `tar --compare` falhou na comparação. A extração em tmpfs confirmou integralmente a cópia antes da retirada.

A revisão exigiu o ID imutável do contêiner, todos os escritores parados e exclusividade do volume. A operação confirmou essas condições, comparou novamente o conteúdo e retirou somente os oito nomes previstos. A prévia voltou com HTTP 204, esquema 137 e zero arquivos SQLite no volume ativo. A VPS seguiu saudável no esquema 136, com zero arquivos SQLite no seu volume. [Prévia e arquivo](../../../README.md#verificar-o-banco-de-destino-em-isolamento)

O arquivo privado `%LOCALAPPDATA%/FollowLeadz/Archive/pg-preview-4211-migration-source.tar.dpapi` tem SHA-256 `71ad0a3bfc5c755388fc7f595a49a779bcc55a2531b6e0e2cc465d8e08fcaf87`. A recuperação usa a mesma conta Windows e um destino vazio, separado da prévia.
