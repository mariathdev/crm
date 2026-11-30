---
phase: 08-lancamento
plan: '08'
status: complete
completed: 2026-11-30
---

# Homologação atualizada com PostgreSQL 110

A revisão `19a48b883b255fd3edaaca1f8293745787d96829` foi publicada com PostgreSQL 18.7, esquema 110, e a imagem amd64 `sha256:d16fd4ef9df34ef222b771001b6dc48bbfdc10e7a478b26978e7fc4be5dcf8a9`. O TAR recebido conferiu SHA-256 `90770867a42e688e1a6cb304efb18b9551a06f9487f308cb0b141953a6ad6b9e`. A tentativa 1 do CI 46406029179 concluiu as 12 verificações. [CI](https://github.com/mariathdev/crm/actions/runs/46406029179/attempts/1)

A atualização guardou uma cópia lógica privada do PostgreSQL antes do DDL. A tabela de conteúdo foi verificada com `pg_restore --list` e o SHA-256 foi `8147cb718612e9437d51110478ecedb9d228d538e17017bd3e4cf94f8aabefee`. As migrações 108 a 110 aplicaram em uma transação. O primeiro verificador perdeu o cabeçalho Host da sonda interna e acionou o retorno à imagem anterior no mesmo PostgreSQL. A sonda HTTP com Host explícito confirmou a borda e a segunda promoção passou.

Na revisão publicada, a prontidão interna retornou 204, o login direto 403, a borda pública anônima 401 e o login autorizado 200 com HSTS. O site principal respondeu 200. Escritor e identidade usaram TLS 1.3, banco e aplicativo mantiveram zero portas publicadas, e o servidor abriu zero arquivos SQLite. A configuração mantém WebAuthn obrigatório para privilégios e o relay sintético desabilitado. [Procedimento e acesso](../../../deploy/VPS.md)
