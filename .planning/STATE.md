---
gsd_state_version: '1.0'
status: executing
progress:
  total_phases: 8
  completed_phases: 3
  total_plans: 92
  completed_plans: 91
  percent: 99
---

# Estado do projeto

## Project Reference

[Follow Leadz CRM 1.8.1](PROJECT.md) · [Roteiro](ROADMAP.md) · [Diário de sessões](../progress.txt)

## Current Position

Phase: 4 of 8 (Migração dos domínios e execução das filas)  
Plan: 04-75 · ensaio integrado de migração e reversão

Status: Três das oito fases foram aceitas. A porcentagem acima acompanha os planos escritos até a fase 4. A execução prioriza o ensaio integrado e a transferência de escrita. As verificações sintéticas de marca e funis da fase 5 avançam em paralelo.

Last activity: 2026-11-29 — verificou vínculos cifrados de e-mail com contatos e a leitura do arquivo na prévia PostgreSQL.

## Próxima sessão

O escritor de demonstração passou as jornadas cobertas com abertura de SQLite bloqueada. O segundo PostgreSQL recuperou estado e objetos, preservou a autorização por empresa e exigiu novo login com a chave WebAuthn existente. A migração 065 autentica vínculos corroborados de e-mail e verifica a carteira antes de carregar o corpo. A próxima ação é disponibilizar anexos históricos somente na mesma caixa e conversa autorizadas, com autenticação dos bytes e orçamento independente. Os provedores, os demais fluxos operacionais e o corte da VPS continuam pendentes. [Plano integrado](phases/04-migracao/04-75-PLAN.md) · [Histórias](../prd.json)

A homologação externa em `https://crm.followleadz.com.br` roda na VPS em volume próprio, com autenticação de borda e WebAuthn obrigatório para contas privilegiadas. Dados reais dependem de aceite de finalidade, retenção, fornecedores, recuperação operacional e avaliação independente. [VPS](../deploy/VPS.md) · [Domínio e e-mail](../deploy/CRM-DOMINIO-E-EMAIL.md)

## Abrir e reproduzir localmente

| O que consultar | Na raiz da pasta do CRM |
|---|---|
| Plano e diário no navegador | `uv run doc/acompanhar.py` e abrir [o roteiro local](http://localhost:4182/roteiro). |
| Prévia da aplicação em Linux | `docker compose up -d --build preview` e abrir [o CRM local](http://127.0.0.1:4183/login). A prévia tem seu próprio volume. |
| Prévia local do escritor PostgreSQL | [CRM local na porta 4186](http://127.0.0.1:4186/login). Usa uma base de validação separada com as 65 migrações. Abra E-mails na empresa padrão para ler a mensagem fictícia arquivada. O acesso está em `%LOCALAPPDATA%/FollowLeadz/PostgreSQL-Preview/preview-065-login.txt`. A prévia anterior continua na porta 4185. |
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
