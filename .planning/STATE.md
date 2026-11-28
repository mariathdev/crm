---
gsd_state_version: '1.0'
status: executing
progress:
  total_phases: 8
  completed_phases: 3
  total_plans: 21
  completed_plans: 20
  percent: 95
---

# Estado do projeto

## Project Reference

[Follow Leadz CRM 1.8.1](PROJECT.md) · [Roteiro](ROADMAP.md) · [Diário de sessões](../progress.txt)

## Current Position

Phase: 4 of 8 (Migração dos domínios e execução das filas)  
Plan: 04-04 · a próxima história  
Status: Intenções, reserva, recibos, inventário SQLite e checkpoints verificados. Reconciliação de identidades e vínculos preparada como próxima história.  
Last activity: 2026-11-28 — fila 11/11 e checkpoints 7/7 em PostgreSQL. Inventário 11/11 em Windows/Linux. Encaminhamento [CRM] confirmado no Gmail com anexo e cópia oculta temporária registrada no cPanel.

## Próxima sessão

O diário e a fila de [histórias](../prd.json) indicam a próxima verificação de identidade. [Aceite local de identidade](phases/02-identidade/02-VERIFICATION.md) · [Fatia PostgreSQL](phases/03-postgresql/03-VERIFICATION.md) · [Fila durável](phases/04-migracao/04-01-SUMMARY.md) · [Próxima história](phases/04-migracao/04-04-PLAN.md)

A homologação do aplicativo permanece nesta máquina. O nome do CRM foi reservado no Cloudflare e as caixas dedicadas foram configuradas no cPanel. O destino HTTPS externo depende de uma rota protegida. Dados reais dependem de aceite de finalidade, retenção, fornecedores, recuperação operacional e avaliação independente. [Domínio e e-mail](../deploy/CRM-DOMINIO-E-EMAIL.md)

## Abrir e reproduzir localmente

| O que consultar | Na raiz da pasta do CRM |
|---|---|
| Plano e diário no navegador | `uv run doc/acompanhar.py` e abrir [o roteiro local](http://localhost:4182/roteiro). |
| Prévia da aplicação em Linux | `docker compose up -d --build preview` e abrir [o CRM local](http://127.0.0.1:4183/login). A prévia tem seu próprio volume. |
| Suíte Node isolada | `docker compose --profile test run --rm --build test`. A imagem de testes não usa o volume da prévia. |
| Teste integrado de Chromium em Linux | `docker compose --profile test run --rm --build test-browser`. O navegador e o servidor usam o loopback do contêiner, com a rede externa desativada. |
| Teste integrado de Chromium em Windows | `python tests/crm-16-integration-smoke.py`, com Playwright e Chromium instalados. Para selecionar um binário, use `--chromium CAMINHO`. |
| Pausar a prévia mantendo os dados | `docker compose stop preview`. |

Na instalação Docker nova, o proprietário de teste é `proprietario@example.test`. Um volume de demonstração existente mantém o e-mail de sua instalação original. No PowerShell, o comando abaixo abre o link temporário para definir a senha sem imprimi-lo. Ele vale por 30 minutos. Se expirar, execute `docker compose restart preview`, aguarde o serviço ficar saudável e use o comando de novo. Após criar a senha, use o endereço normal de login.

```powershell
$linkDeAcesso = docker compose exec -T preview cat /tmp/follow-leadz-first-access
if ($LASTEXITCODE -eq 0 -and $linkDeAcesso -cmatch '^http://127\.0\.0\.1:4183/login#setup=[A-Za-z0-9_-]{43}$') {
    Start-Process -FilePath explorer.exe -ArgumentList $linkDeAcesso
}
```

## Decisões de planejamento

- Preservar a interface e o monólito modular. PostgreSQL é o destino de produção. Introduzir proteção de chaves separada, RLS e execução durável com tolerância a reinícios.
- Usar Compose para a referência Linux e paridade no CI. Manter Windows no escopo de qualidade do produto atual.
- Usar Astra na revisão de arquitetura desta rodada, GSD para as fases e Ralph para uma história por sessão. Versão comercial depende de evidência externa, restauro, privacidade e reteste independente.
