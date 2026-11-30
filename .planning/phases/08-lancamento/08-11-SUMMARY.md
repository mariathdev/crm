---
phase: 08-lancamento
plan: '11'
status: complete
completed: 2026-11-29
---

# REL-12 · PostgreSQL 130 publicado na VPS

A revisão `55a71bdbc8510b780901bf9bfa3ae2bf3436f786` passou na execução `46475422453`. O arquivo Git obteve SHA-256 `11d282182754a951b3d1b2a40a25a370660babcac5b106c3d4939957521ee319`. Na VPS, a imagem amd64 `sha256:0028831b221746e1e738afe245905233be74e8cfe7e43bd346986bebe867beb6` apresentou os mesmos metadados e os módulos estavam legíveis pelo usuário da aplicação. [CI](https://github.com/mariathdev/crm/actions/runs/46475422453/attempts/1)

O backup anterior, com modo `0600` e catálogo verificado, obteve SHA-256 `6cbb24499a8cdec097ec914eaa59a03ee2b493366d11eadcc0ed2c256b10f22d`. O banco passou do esquema 122 ao 130 por uma transação. O escritor e a identidade usaram TLS 1.3. A prontidão privada respondeu 204 e o acesso direto recebeu 403. Nenhum arquivo SQLite ficou aberto no processo e os relays de validação continuaram desativados na VPS.

A borda respondeu 308 no HTTP, 401 no HTTPS anônimo e 200 no HTTPS autorizado, com HSTS e `no-store`. O site principal respondeu 200 e WebAuthn permaneceu obrigatório para acesso privilegiado. A sessão administrativa foi encerrada. O aceite do piloto comercial permanece dependente da avaliação independente e das aprovações de operação e privacidade. [Runbook](../../../deploy/VPS.md) · [Homologação](https://crm.followleadz.com.br/login)
