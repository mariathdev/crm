---
phase: 03-postgresql
plan: '07'
status: complete
completed: 2026-11-28
requirements: [DAT-01, CRY-01, CRM-01]
---

# Busca exata por índice protegido

A migração 004 grava identificadores HMAC-SHA-256 em uma tabela com RLS e referência composta. A criação do índice e do primeiro histórico compartilha a transação. O repositório exige escopo de contatos explícito, limita a página a 50 resultados e confere o identificador normalizado no envelope autenticado. E-mails repetidos continuam como resultados distintos. A normalização da Central e a busca compartilham as regras de telefone e e-mail. Um identificador local do WhatsApp permanece ligado ao canal e à conta originais. [Repositório](../../../storage/contact-messages.js) · [Migração 004](../../../storage/migrations/004-contact-identifiers.sql)

A chave do índice tem finalidade própria. A lista de leitura admite até quatro versões e precisa incluir a ativa. O ensaio publica primeiro as duas versões, escreve com a chave nova e confirma a leitura dos registros antigos. A reindexação por ID é repetível. Após reindexar as duas empresas, o ensaio recusa a chave de busca antiga sem perda dos resultados. Cada página consulta uma vez cada chave de conteúdo usada nela. Na cópia, o índice permite observar repetições dentro de uma empresa e versão. [Procedimento de carga e rotação](../../../storage/migrations/README.md)

| Verificação | Resultado |
|---|---|
| Node no Windows | 448 aprovações, zero falhas e duas provas de banco executadas separadamente no Compose. |
| PostgreSQL 18.7 no Compose | Quatro verificações executadas. Duas empresas, autorização de candidato, duplicatas, adulteração, chave ausente, rollback e exclusão em cascata. `pg_dump` com papel de backup trouxe 250 HMACs sem os identificadores sintéticos em texto ou representação hexadecimal. |
| Isolamento SQL | Migrações 001 a 004 repetidas sem alteração, DDL revertido na transação induzida e RLS forçada no papel proprietário. |
| Custódia real | PostgreSQL e OpenBao 2.7.3 confirmaram separação de empresa e finalidade, rotação, reindexação e recusa durante indisponibilidade. O dump trouxe três pares e quatro HMACs em duas versões. |
| Medição local | 21 buscas em 240 contatos, com mediana 3,27 ms e p95 5,70 ms com chaves em memória. O ensaio OpenBao, com massa menor e duas versões, mediu mediana 5,53 ms e p95 10,35 ms em 21 buscas. |
| GSD | O validador de estrutura confirmou uma tarefa e zero avisos. |

Os roteiros `python -X utf8 tests/postgres-context-smoke.py` e `python -X utf8 tests/openbao-key-smoke.py` usam redes internas descartáveis. A primeira carga precisa de reindexação e comparação de cobertura. A comparação pelo CRM e a medição em volumes representativos seguem na integração. A prévia usa SQLite. [Fixture PostgreSQL](../../../tests/postgres-contact-identifiers.test.js) · [Fixture OpenBao](../../../tests/openbao-key-check.mjs)

SHA-256 da revisão local do módulo de índice `d985c8eb5f8ba948f9183803c6b22e573dbcd9799d9000c144890c6108e5fea5` e da migração `70910ad3ed3f1bd5b074167da637a1853ab8cb5c1ec11853532ec1bed10567a3`.
