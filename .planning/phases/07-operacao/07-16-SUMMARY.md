---
phase: 07-operacao
plan: '16'
status: complete
completed: 2026-11-30
---

# TLS do PostgreSQL com autoridade privada

O escritor usa a autoridade configurada por arquivo PEM e confere a identidade DNS do PostgreSQL. O perfil com `CRM_REQUIRE_POSTGRES_TLS=1` exige esse arquivo. O leitor de confiança recusa symlink, autoridade inválida e arquivo gravável por grupo ou outros.

Em Compose interno, `pg_stat_ssl` confirmou TLS para as conexões do escritor, autenticação e relatórios. O PostgreSQL recusou TCP claro. O cliente recusou autoridade incorreta e hostname divergente. As chaves privadas do cenário ficaram no contêiner do banco e somente os certificados públicos chegaram à aplicação. A revisão independente passou sete regressões e repetiu as provas de cadeia, nome e inicialização.

O CI exige `python tests/postgres-context-smoke.py --transport-only`. O [procedimento da VPS](../../../deploy/VPS.md#transporte-tls-do-banco) documenta os parâmetros e a custódia a preparar no ambiente real. [TLS no PostgreSQL 18](https://www.postgresql.org/docs/18/ssl-tcp.html)
