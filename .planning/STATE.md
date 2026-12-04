---
gsd_state_version: '1.0'
status: executing
progress:
  total_phases: 8
  completed_phases: 4
  total_plans: 270
  completed_plans: 264
  percent: 98
---

# Estado do projeto

## Project Reference

[Follow Leadz CRM 1.8.1](PROJECT.md) · [Roteiro](ROADMAP.md) · [Diário de sessões](progress.txt)

## Current Position

Phase: 8 of 8 (Avaliação independente e lançamento)
Plan: 08-20 · seleção e verificação do candidato
Last activity: 2026-12-04 · Convite por link preservado. Troca de senha com código por e-mail verificada no PostgreSQL 138 local. A VPS segue com 308dda1 e o transporte real de contas está no 08-22.

O pacote continua em **1.8.1**. A homologação sintética documentada usa a revisão `308dda1` e PostgreSQL 18.7 no esquema 137. O CI exato 47369116808, o restauro privado e o Chromium sustentam a publicação sintética. [Evidências da VPS](phases/08-lancamento/08-21-SUMMARY.md) Há 264 de 270 planos com resumo. Quatro fases têm aceite formal. A Fase 5 é a primeira fase aberta no GSD. A execução técnica avançou para a Fase 8 com autorização registrada. [Arquitetura](ARCHITECTURE.md) · [Matriz de lançamento](phases/08-lancamento/08-VERIFICATION.md)

| Plano | Resultado pendente |
|---|---|
| [08-22](phases/08-lancamento/08-22-PLAN.md) · REL-23 | Convites e recuperação para membros reais. A recuperação existente é exclusiva do titular sintético com WebAuthn. |
| [08-20](phases/08-lancamento/08-20-PLAN.md) · REL-21 | Definir a revisão do piloto. Se incluir os refactors, revisar as áreas sensíveis e verificar a revisão exata. |
| [05-41](phases/05-qualidade/05-41-PLAN.md) · QUAL-41 | Obter o aceite de Produto e Design nas jornadas e na marca. |
| [06-30](phases/06-provedores/06-30-PLAN.md) · PROV-30 | Validar contas, escopos, atribuição Meta CTWA e Google e decidir a modalidade de WhatsApp. |
| [07-42](phases/07-operacao/07-42-PLAN.md) · OPS-45 | Validar volume, RPO, RTO, plantão, dupla aprovação e descarte. |
| [08-17](phases/08-lancamento/08-17-PLAN.md) · REL-18 | Avaliar o candidato congelado, retestar os achados e liberar o piloto acompanhado após os demais aceites. |

O diário registra três execuções consecutivas do verificador PostgreSQL com 59 blocos sem falha após os ajustes de teste. Revisão independente e regressão integrada na revisão escolhida continuam no 08-20. [Diário](progress.txt)

## Interface interna após os refactors

Em 04/12/2026, foram entregues UX-00 a UX-19. A fila, o quadro, os indicadores e o compositor passaram nas metas de visibilidade em 1440, 390 e 320 px. Foram verificados 13 destinos internos, seis diálogos, cinco perfis simulados com 21 percursos e jornadas com persistência real no PostgreSQL. A prévia da rodada está na porta 4212. O aceite formal da revisão candidata cabe a Produto e Design em QUAL-41. [Resultados e revisão da imagem](phases/05-qualidade/05-41-UX-RESULTADOS.md) · [Prévia local](http://127.0.0.1:4212/login) · [Diário](progress.txt)

O QA independente reproduziu cinco regressões e confirmou as cinco correções. A imagem corrigida na porta 4212 tem ID `sha256:9954596110f2ecb666413f405e9148775d7bcaa9f93458ee6e2b714fce47c997`. A equipe de desenvolvimento recebeu o parecer técnico com reprodução, impacto e reteste. [Parecer Word](../docs/corporativo/12-parecer-de-qa-da-interface.docx) · [Skill de QA do projeto](../.agents/skills/qa-follow-leadz/SKILL.md)

## Abrir e reproduzir localmente

| O que consultar | Na raiz da pasta do CRM |
|---|---|
| Plano e diário no navegador | `uv run ops/acompanhar.py` e abrir [o roteiro local](http://localhost:4182/roteiro). |
| Prévia local do escritor PostgreSQL | `npm start` ou `ops/iniciar.cmd` no Windows. Abra o [CRM local na porta 4211](http://127.0.0.1:4211/login). O acesso sintético no Windows fica em `%LOCALAPPDATA%/FollowLeadz/ComposePostgreSQLPreview/4211/login.txt`. |
| Suíte Node isolada | `docker compose --profile test run --rm --build test`. A imagem de testes não usa o volume da prévia. |
| Teste integrado de Chromium em Linux | `docker compose --profile test run --rm --build test-browser`. O navegador e o servidor usam o loopback do contêiner, com a rede externa desativada. |
| Teste integrado de Chromium em Windows | `python tests/smoke/integration.py`, com Playwright e Chromium instalados. Para selecionar um binário, use `--chromium CAMINHO`. |
| Pausar a prévia PostgreSQL mantendo os dados | `node ops/local-postgres.mjs down`. |

Na prévia PostgreSQL nova, o arquivo privado de acesso contém a conta `demonstracao@crm.example.test`. O volume PostgreSQL conserva as gravações ao pausar ou reiniciar a prévia. A caracterização histórica usa o perfil e os volumes isolados descritos no roteiro da migração. [Prévia local](../README.md#verificar-o-banco-de-destino-em-isolamento) · [Migração](phases/04-migracao/04-VERIFICATION.md)

## Decisões de planejamento

- Preservar a interface e o monólito modular. PostgreSQL é o destino de produção. Introduzir proteção de chaves separada, RLS e execução durável com tolerância a reinícios.
- Usar Compose para a referência Linux e paridade no CI. Manter Windows no escopo de qualidade do produto atual.
- Usar Astra na revisão de arquitetura desta rodada, GSD para as fases e Ralph para uma história por sessão. Versão comercial depende de evidência externa, restauro, privacidade e reteste independente.
