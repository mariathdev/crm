---
phase: 03-postgresql
plan: '01'
status: complete
completed: 2026-11-28
---

# PostgreSQL isolado e contexto transacional

O Compose sobe PostgreSQL 18.7 em rede privada, sem porta no host e com armazenamento descartável. O executor usa um papel sem propriedade e sem BYPASSRLS. A migração transacional repetível usa um papel próprio. O papel de backup global tem acesso de leitura para cópia lógica e deve ter custódia distinta.

O ensaio SQL direto comprovou rollback de DDL, duas chamadas concorrentes de migração, chave composta e RLS em duas empresas, inclusive com o mesmo identificador de registro. A prova Node reutilizou uma única conexão do pool com contexto local, constatou rollback sem vazamento e rejeitou relatório de sucesso quando o PostgreSQL respondeu ROLLBACK a COMMIT. Quatro testes focados provaram os caminhos da função de transação. [Procedimento](../../../storage/migrations/README.md)

São verificações da infraestrutura e do adaptador com dados sintéticos. A prévia operacional ainda usa SQLite. [Diário](../../../progress.txt)
