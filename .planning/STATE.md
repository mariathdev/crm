---
gsd_state_version: '1.0'
status: executing
progress:
  total_phases: 8
  completed_phases: 4
  total_plans: 234
  completed_plans: 232
  percent: 99
---

# Estado do projeto

## Project Reference

[Follow Leadz CRM 1.8.1](PROJECT.md) · [Roteiro](ROADMAP.md) · [Diário de sessões](../progress.txt)

## Current Position

Phase: 7 of 8 (Operação e recuperação)
Plan: 07-29 · tarefas na portabilidade individual

Status: Quatro das oito fases foram aceitas em homologação sintética. A porcentagem acima acompanha os planos escritos. Os recortes 05-01 a 05-30, 06-01 a 06-27, 07-01 a 07-28 e 08-01 a 08-13 têm verificação registrada. O relatório 05-VERIFICATION reúne a evidência para o aceite de Produto e Design.

Last activity: 2026-11-29 — O esquema PostgreSQL 136 verificou a confirmação da espera restaurada. A VPS roda o esquema 134 aprovado. A prévia local 910744b roda o PostgreSQL 136. O Chromium confirmou o download da ficha e descartou as respostas após recolher, fechar ou iniciar outra empresa. O CI 46494525626 confirmou PostgreSQL, WebAuthn e a jornada integrada, e atingiu o limite de tempo no teste final de convites.

## Próxima sessão

O plano 04-94 preservou as campanhas históricas no PostgreSQL com seus estados originais. O plano 04-95 confirmou o retorno entre destinos PostgreSQL com escritas posteriores ao corte e pausa das filas recuperadas. A fase 4 tem aceite técnico registrado no 04-75. Os planos 06-08, 07-18 e 08-06 concluíram o perfil TLS, o primeiro acesso e a publicação sintética inicial. O plano 05-20 levou o histórico à tela com verificação de carteira. O 07-19 verificou custódia, rotação e recuperação com OpenBao. Os planos 04-96 e 04-97 confirmaram o envio sintético e seu processamento independente do HTTP. O dossiê 08-07 reuniu evidências e o 08-08 confirmou a atualização para 19a48b8. O 04-98 confirmou a retomada da espera restaurada pelo ator original. O 04-99 preservou a conversão com o primeiro ganho. O 06-09 põe o payload em trânsito no HTTPS de validação e confirma o recibo.

O escritor de demonstração provisiona a primeira instalação diretamente no PostgreSQL e recupera estado e objetos em outro banco. O funil grava resultado e transferência, consulta o histórico e distribui novas entradas conforme a revisão ativada por empresa e a primeira origem fornecida pela Central. A automação manual aplica etiquetas, movimenta a etapa e registra texto imediatamente ou após a espera, com reavaliação do estado e do acesso. O editor também reutiliza texto da biblioteca. A fase 5 permite conferir a configuração histórica de conversões. A migração 097 preserva a origem e o valor da primeira venda por funil. A ficha mostra o comprovante e as entregas históricas a quem tem acesso ao contato. A fase 6 verificou o download iCalendar de um compromisso PostgreSQL. O arquivo da agenda PostgreSQL segue o período exibido e o acesso ao contato. A migração 098 importa iCalendar em uma transação nativa e preserva o UID. A migração 099 grava e consome convites de equipe com a sessão ou o desafio WebAuthn na mesma transação. O plano 06-07 confirmou STARTTLS, preservou tentativas após reinício e reabriu a cópia cifrada no PostgreSQL. A migração 101 recupera a senha do titular após confirmação SMTP e chave WebAuthn. A migração 102 prepara uma cópia anterior ao aceite e preserva a chave WebAuthn e o histórico dos convites. O próximo recorte grava rascunhos de campanha por empresa e carteira. O dashboard usa eventos, respostas e sessões nativas. A operação verificou carga de duas empresas com SSE e quadros isolados, restauro seletivo da caixa e recuperação pontual pelo WAL cifrado. A caixa de e-mail preserva vínculos manuais, cria contatos de mensagens arquivadas e reconstrói múltiplos lotes do índice canônico. A Central mostra o catálogo histórico do WhatsApp com conexões pausadas. O Chromium passou a prova de WebAuthn PostgreSQL por TLS local. O corte da VPS foi verificado com PostgreSQL e dados sintéticos. A caixa confirmou o STARTTLS sintético. O aceite dos efeitos externos e dos provedores comerciais continua pendente. [Plano integrado](phases/04-migracao/04-75-PLAN.md) · [Histórias](../prd.json)

A homologação externa em `https://crm.followleadz.com.br` roda a revisão 28b7d80 na VPS, com PostgreSQL 18.7 no esquema 134, volume próprio, autenticação de borda e WebAuthn obrigatório para contas privilegiadas. Dados reais dependem de aceite de finalidade, retenção, fornecedores, recuperação operacional e avaliação independente. [VPS](../deploy/VPS.md) · [Domínio e e-mail](../deploy/CRM-DOMINIO-E-EMAIL.md)

## Abrir e reproduzir localmente

| O que consultar | Na raiz da pasta do CRM |
|---|---|
| Plano e diário no navegador | `uv run doc/acompanhar.py` e abrir [o roteiro local](http://localhost:4182/roteiro). |
| Prévia local do escritor PostgreSQL | `npm start` ou `Iniciar_Follow_Leadz.cmd` no Windows. Abra o [CRM local na porta 4211](http://127.0.0.1:4211/login). O acesso sintético no Windows fica em `%LOCALAPPDATA%/FollowLeadz/ComposePostgreSQLPreview/4211/login.txt`. |
| Instalação histórica de caracterização | `docker compose --profile legacy-preview up -d --build legacy-preview` e abrir [a porta 4183](http://127.0.0.1:4183/login). Use o volume de teste separado. |
| Suíte Node isolada | `docker compose --profile test run --rm --build test`. A imagem de testes não usa o volume da prévia. |
| Teste integrado de Chromium em Linux | `docker compose --profile test run --rm --build test-browser`. O navegador e o servidor usam o loopback do contêiner, com a rede externa desativada. |
| Teste integrado de Chromium em Windows | `python tests/crm-16-integration-smoke.py`, com Playwright e Chromium instalados. Para selecionar um binário, use `--chromium CAMINHO`. |
| Pausar a prévia PostgreSQL mantendo os dados | `node deploy/local-postgres.mjs down`. |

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
