---
phase: 08-lancamento
plan: '14'
status: complete
completed: 2026-11-29
---

# REL-15 · PostgreSQL 136 na VPS

O CI aprovou o commit `368af9be42a88d86fbb5160b9353ffc9dc635521` em todas as etapas obrigatórias. A publicação conferiu a identidade do arquivo Git `83b46fd151336d8928222ece1113d250e2537c1fdcf3f3680c90be604acaea3e` e da imagem Linux amd64 `sha256:0af5a43dfe4ff429688ce26b716a0442109929306197bcd98ebd747c9623f3a1`. [CI 46501539365](https://github.com/mariathdev/crm/actions/runs/46501539365)

A VPS conferiu o catálogo do backup privado pré-134 e o SHA-256 `4351d25913ab644a658381401c3a9de6fde76a2527c515de3212c2d5f2909c10`. Aplicou 135 e 136 numa transação e reabriu o Compose. PostgreSQL 18.7 confirmou TLS 1.3 na identidade e no escritor, prontidão 204, bloqueio do acesso direto 403 e zero arquivos SQLite abertos no aplicativo.

A borda confirmou redirecionamento 308, visitante 401, acesso autorizado 200 no login com HSTS e no-store, e site principal 200. A homologação usa dados sintéticos, autenticação de borda, WebAuthn para perfis privilegiados e emissores externos desativados. [Guia da VPS](../../../deploy/VPS.md)
