---
phase: 07-operacao
plan: '03'
status: complete
completed: 2026-11-29
---

# Prévia PostgreSQL reproduzível

O Compose aplicou 80 migrações em um PostgreSQL 18 e inicializou a aplicação de uma imagem construída no checkout local. O PostgreSQL e a aplicação usam volumes exclusivos por projeto. O proxy TCP publica somente em `127.0.0.1`. A revisão independente verificou a seleção do daemon local, a fronteira de rede, as dependências da imagem e a preservação dos volumes.

O ensaio gravou um rascunho pela API, parou só a aplicação e confirmou o mesmo acesso e a mesma revisão após a retomada. A instância PostgreSQL permaneceu iniciada durante o ensaio. O processo retomou com zero descritores SQLite abertos e a sonda devolveu 204. O Chromium passou navegação por teclado, download e simulação no Compose em 1440 e 390 px. O ensaio de reinício integra o fluxo de CI. [Prévia local](http://127.0.0.1:4211/login) · [Procedimento](../../../README.md)
