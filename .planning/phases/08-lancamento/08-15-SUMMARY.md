---
phase: 08-lancamento
plan: '15'
status: complete
completed: 2026-12-01
---

# REL-16 · PostgreSQL 137 publicado na homologação

O CI aprovou a revisão `273418ccb48675965b452337ea9e1f5de0a954be` em todas as etapas. O pacote Git `75c4c2dd29f9a23e73c529acba0aa7d579fb81d92adbc8555a5e0fe9f44a2fac` foi transferido, conferido e extraído na VPS. A imagem Linux amd64 executada tem ID `sha256:69e83ad003406b12e8744cd24087122eb4b7a01f7722bf893224d1cbdb767387`. [CI](https://github.com/mariathdev/crm/actions/runs/46756823870)

Com o gateway e o aplicativo fechados, o PostgreSQL produziu um dump privado de modo `0600`. O SHA-256 da cópia é `0ccb2984674ce3ae3c908bd8dae1cc0d6bb9cf359a95c510065c3bb6dbb8c5a7`. O restauro consumiu o mesmo dump em um contêiner sem rede, portas ou volume da instalação. Levou 1,439 s até terminar o `pg_restore`. A verificação comparou esquema 136, contagem, envelopes de identidade e FORCE RLS com a origem. A mesma sessão PostgreSQL manteve a trava de escrita no backup e na transação da migração 137. A revisão independente pediu a trava contínua, a confirmação do commit e a conferência da imagem anterior e do volume em caso de retorno.

A VPS confirmou PostgreSQL 18.7 e esquema 137, prontidão privada 204, HTTP direto 403, TLS 1.3 em identidade e escrita e zero descritores SQLite no processo do CRM. A borda redirecionou HTTP com 308, recusou visitante com 401 e entregou login 200 com HSTS e no-store a quem apresentou a credencial de borda. A API de sessão exigiu login no CRM. O site principal respondeu 200. A guarda de retorno recusou com o escritor ativo. O CI exercitou a guarda também com o escritor parado e oposição sintética. [VPS](../../../deploy/VPS.md) · [Guarda](../../../deploy/postgres-check-rollback-136.sql)
