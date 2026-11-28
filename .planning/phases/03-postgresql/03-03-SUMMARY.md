---
phase: 03-postgresql
plan: '03'
status: complete
completed: 2026-11-28
---

# Primeira carga de uma cópia SQLite

A leitura abre a cópia em modo somente leitura e escolhe a primeira mensagem na ordem persistida. A carga preserva canal, endereço, entidades e horário. Reexecutar a carga de uma empresa só é aceito quando os campos no destino são iguais à cópia. Um conflito que difere exige reconciliação. A versão de ensaio identifica linhas que dependem de migração de anexos.

Os três casos de unidade e a gravação real em PostgreSQL passaram. Duas cópias SQLite tinham os mesmos IDs locais e valores distintos. As cargas ficaram isoladas e a repetição foi aceita sem duplicar. Os hashes dos bancos de origem permaneceram iguais. [Diário](../../../progress.txt)
