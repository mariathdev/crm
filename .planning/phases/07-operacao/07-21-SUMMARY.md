---
phase: 07-operacao
plan: '21'
status: complete
completed: 2026-11-30
---

# Seleção PostgreSQL na execução e na recuperação

O servidor e o comando de recuperação selecionam PostgreSQL por padrão. A opção de caracterização SQLite é explícita nos ensaios e incompatível com os perfis que exigem PostgreSQL, TLS ou publicação na VPS. O mesmo seletor valida as opções antes de operar a base. O login dirige o titular ao operador e o procedimento usa o ID conferido da imagem publicada.

Dezesseis testes passaram em Windows e Linux. A partida e a recuperação sem configuração PostgreSQL foram recusadas sem criar SQLite. A revisão independente confirmou que uma opção inválida de PostgreSQL também deixa intacta uma cópia histórica. Chromium conferiu o perfil histórico explícito e a jornada PostgreSQL. O corte integrado final passou 16 testes e encerrou com código zero.

As fixtures históricas continuam disponíveis para caracterização das bases de origem, e o runtime padrão pede o escritor PostgreSQL. [Procedimento de recuperação](../../../deploy/VPS.md#recuperação-do-titular)
