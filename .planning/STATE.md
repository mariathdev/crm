---
gsd_state_version: '1.0'
status: executing
progress:
  total_phases: 8
  completed_phases: 4
  total_plans: 267
  completed_plans: 262
  percent: 98
---

# Estado do projeto

## Project Reference

[Follow Leadz CRM 1.8.1](PROJECT.md) · [Roteiro](ROADMAP.md) · [Diário de sessões](progress.txt)

## Current Position

Phase: 8 of 8 (Avalia??o independente e lan?amento)  
Plan: 08-20 ? verifica??o p?s-refactor e sele??o do candidato  
Last activity: 2026-12-03 ? documenta??o reconciliada com a revis?o de refer?ncia `d71252c`.

O pacote continua na vers?o **1.8.1**. A pr?via de refer?ncia usa PostgreSQL e Node 24. A homologa??o sint?tica documentada usa a imagem `273418c`, gateway `f2ce038` e PostgreSQL 18.7 no esquema 137. O checkout de refer?ncia incorpora refactors posteriores. A porcentagem mede planos com resumo, e quatro fases t?m aceite registrado. [Arquitetura](ARCHITECTURE.md) ? [Homologa??o](phases/08-lancamento/08-VERIFICATION.md)

| Plano | Pr?ximo resultado |
|---|---|
| [08-20](phases/08-lancamento/08-20-PLAN.md) ? REL-21 | Confirmar a revis?o do piloto. Para promover os refactors, registrar revis?o independente e regress?o da revis?o exata antes de promover a imagem. |
| [05-41](phases/05-qualidade/05-41-PLAN.md) ? QUAL-41 | Registrar aceite de Produto e Design por perfil e tamanho de tela. |
| [06-30](phases/06-provedores/06-30-PLAN.md) ? PROV-30 | Validar contas e escopos, atribui??o Meta CTWA e Google e modalidade de WhatsApp. |
| [07-42](phases/07-operacao/07-42-PLAN.md) ? OPS-45 | Confirmar volume, RPO, RTO, plant?o, dupla aprova??o e descarte. |
| [08-17](phases/08-lancamento/08-17-PLAN.md) ? REL-18 | Avaliar o candidato congelado, retestar achados e obter o aceite do piloto acompanhado ap?s os aceites anteriores. |

O di?rio registra tr?s execu??es bem-sucedidas do verificador PostgreSQL ap?s os ajustes de teste, com 59 blocos sem falha por execu??o. A avalia??o independente dos refactors e a verifica??o integrada na revis?o escolhida seguem no 08-20. Ensaios visuais por tela e melhorias de carregamento s?o acompanhados no 05-41 conforme o impacto nas jornadas do piloto. [Di?rio](progress.txt)

## Abrir e reproduzir localmente

| O que consultar | Na raiz da pasta do CRM |
|---|---|
| Plano e diário no navegador | `uv run ops/acompanhar.py` e abrir [o roteiro local](http://localhost:4182/roteiro). |
| Prévia local do escritor PostgreSQL | `npm start` ou `Iniciar_Follow_Leadz.cmd` no Windows. Abra o [CRM local na porta 4211](http://127.0.0.1:4211/login). O acesso sintético no Windows fica em `%LOCALAPPDATA%/FollowLeadz/ComposePostgreSQLPreview/4211/login.txt`. |
| Suíte Node isolada | `docker compose --profile test run --rm --build test`. A imagem de testes não usa o volume da prévia. |
| Teste integrado de Chromium em Linux | `docker compose --profile test run --rm --build test-browser`. O navegador e o servidor usam o loopback do contêiner, com a rede externa desativada. |
| Teste integrado de Chromium em Windows | `python tests/smoke/integration.py`, com Playwright e Chromium instalados. Para selecionar um binário, use `--chromium CAMINHO`. |
| Pausar a prévia PostgreSQL mantendo os dados | `node ops/local-postgres.mjs down`. |

Na prévia PostgreSQL nova, o arquivo privado de acesso contém a conta `demonstracao@crm.example.test`. O volume PostgreSQL conserva as gravações ao pausar ou reiniciar a prévia. A caracterização histórica usa o perfil e os volumes isolados descritos no roteiro da migração. [Prévia local](../README.md#verificar-o-banco-de-destino-em-isolamento) · [Migração](phases/04-migracao/04-VERIFICATION.md)

## Decisões de planejamento

- Preservar a interface e o monólito modular. PostgreSQL é o destino de produção. Introduzir proteção de chaves separada, RLS e execução durável com tolerância a reinícios.
- Usar Compose para a referência Linux e paridade no CI. Manter Windows no escopo de qualidade do produto atual.
- Usar Astra na revisão de arquitetura desta rodada, GSD para as fases e Ralph para uma história por sessão. Versão comercial depende de evidência externa, restauro, privacidade e reteste independente.

## Decisão de estrutura (2026-12-02)

O repositório passou a usar src, db, web, ops, tests e docs, com a raiz reduzida a configuração. Os nomes antigos estão em [MAPA-CAMINHOS.md](MAPA-CAMINHOS.md). O histórico das fases e as migrações SQL mantêm os nomes originais. A construção da imagem e as jornadas em contêiner ainda precisam passar no CI com os novos caminhos. Detalhes em [progress.txt](progress.txt).
