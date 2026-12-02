---
gsd_state_version: '1.0'
status: executing
progress:
  total_phases: 8
  completed_phases: 4
  total_plans: 265
  completed_plans: 262
  percent: 99
---

# Estado do projeto

## Project Reference

[Follow Leadz CRM 1.8.1](PROJECT.md) · [Roteiro](ROADMAP.md) · [Diário de sessões](progress.txt)

## Current Position

Phase: 8 of 8 (Avaliação independente e lançamento)
Plan: 08-17 · avaliação independente e aceite do piloto

Status: Quatro das oito fases foram aceitas em homologação sintética. A porcentagem acima acompanha os planos escritos. Os recortes 05-01 a 05-40, 06-01 a 06-29, 07-01 a 07-41 e 08-01 a 08-16 têm verificação registrada. A Fase 5 reúne a evidência técnica no relatório 05-VERIFICATION. As aprovações de Produto e Design estão pendentes. O avanço técnico à Fase 8 foi autorizado. A homologação do 137 está publicada. Avaliação independente e liberação do piloto estão pendentes no 08-17. As evidências e os aceites operacionais estão na matriz 07-VERIFICATION. O aceite externo permanece pendente com os responsáveis do [plano 06-30](phases/06-provedores/06-30-PLAN.md).

Last activity: 2026-12-01 — Concluído o plano 08-19. O gateway f2ce038 abre diretamente a interface HTTPS e o Chromium confirmou o formulário em desktop e celular. A imagem do candidato 273418c e o PostgreSQL 137 foram preservados. A avaliação independente e os aceites anteriores continuam pendentes.

## Aceites que definem o encerramento

| Fase | Evidência disponível | Decisão ou resultado pendente |
|---|---|---|
| 5 · Qualidade do produto e marca | Jornada sintética por perfil e tamanho de tela, exportação, recuperação de envio e materiais. [Matriz](phases/05-qualidade/05-VERIFICATION.md) | Produto e Design registram o aceite da jornada e da marca. |
| 6 · Homologação dos provedores | Implementações e cenário controlado verificados. [Matriz](phases/06-provedores/06-VERIFICATION.md) | Aprovar ambiente, contas e escopos de teste, modalidade de WhatsApp e resultados por provedor. Confirmar a atribuição CTWA e Google. [PROV-30](phases/06-provedores/06-30-PLAN.md) |
| 7 · Operação e recuperação | Carga de duas empresas, restauro lógico e físico, alerta e exercício sintético de titular. [Matriz](phases/07-operacao/07-VERIFICATION.md) | Acordar volume, RPO, RTO, plantão e dupla aprovação. Aprovar e demonstrar retenção e descarte por categoria e fornecedor. [OPS-45](phases/07-operacao/07-42-PLAN.md) |
| 8 · Avaliação independente e lançamento | Candidato `273418c` publicado em homologação, com CI e verificação posterior ao corte. [Matriz](phases/08-lancamento/08-VERIFICATION.md) | Avaliação independente, correções e reteste, liberação por revisão, empresa e funcionalidade e janela de observação do piloto. [REL-18](phases/08-lancamento/08-17-PLAN.md) |

## Próxima sessão

O plano 04-94 preservou as campanhas históricas no PostgreSQL com seus estados originais. O plano 04-95 confirmou o retorno entre destinos PostgreSQL com escritas posteriores ao corte e pausa das filas recuperadas. A fase 4 tem aceite técnico registrado no 04-75. Os planos 06-08, 07-18 e 08-06 concluíram o perfil TLS, o primeiro acesso e a publicação sintética inicial. O plano 05-20 levou o histórico à tela com verificação de carteira. O 07-19 verificou custódia, rotação e recuperação com OpenBao. Os planos 04-96 e 04-97 confirmaram o envio sintético e seu processamento independente do HTTP. O dossiê 08-07 reuniu evidências e o 08-08 confirmou a atualização para 19a48b8. O 04-98 confirmou a retomada da espera restaurada pelo ator original. O 04-99 preservou a conversão com o primeiro ganho. O 06-09 põe o payload em trânsito no HTTPS de validação e confirma o recibo.

O escritor de demonstração provisiona a primeira instalação diretamente no PostgreSQL e recupera estado e objetos em outro banco. O funil grava resultado e transferência, consulta o histórico e distribui novas entradas conforme a revisão ativada por empresa e a primeira origem fornecida pela Central. A automação manual aplica etiquetas, movimenta a etapa e registra texto imediatamente ou após a espera, com reavaliação do estado e do acesso. O editor também reutiliza texto da biblioteca. A fase 5 permite conferir a configuração histórica de conversões. A migração 097 preserva a origem e o valor da primeira venda por funil. A ficha mostra o comprovante e as entregas históricas a quem tem acesso ao contato. A fase 6 verificou o download iCalendar de um compromisso PostgreSQL. O arquivo da agenda PostgreSQL segue o período exibido e o acesso ao contato. A migração 098 importa iCalendar em uma transação nativa e preserva o UID. A migração 099 grava e consome convites de equipe com a sessão ou o desafio WebAuthn na mesma transação. O plano 06-07 confirmou STARTTLS, preservou tentativas após reinício e reabriu a cópia cifrada no PostgreSQL. A migração 101 recupera a senha do titular após confirmação SMTP e chave WebAuthn. A migração 102 prepara uma cópia anterior ao aceite e preserva a chave WebAuthn e o histórico dos convites. O próximo recorte grava rascunhos de campanha por empresa e carteira. O dashboard usa eventos, respostas e sessões nativas. A operação verificou carga de duas empresas com SSE e quadros isolados, restauro seletivo da caixa e recuperação pontual pelo WAL cifrado. A caixa de e-mail preserva vínculos manuais, cria contatos de mensagens arquivadas e reconstrói múltiplos lotes do índice canônico. A Central mostra o catálogo histórico do WhatsApp com conexões pausadas. O Chromium passou a prova de WebAuthn PostgreSQL por TLS local. O corte da VPS foi verificado com PostgreSQL e dados sintéticos. A caixa confirmou o STARTTLS sintético. O aceite dos efeitos externos e dos provedores comerciais continua pendente. [Plano integrado](phases/04-migracao/04-75-PLAN.md) · [Histórias](prd.json)

A homologação externa em `https://crm.followleadz.com.br` roda a revisão 273418c na VPS, com PostgreSQL 18.7 no esquema 137, volume próprio, login na interface do CRM e WebAuthn obrigatório para contas privilegiadas. Dados reais dependem de aceite de finalidade, retenção, fornecedores, recuperação operacional e avaliação independente. [VPS](../ops/vps.md) · [Domínio e e-mail](../ops/dominio-email.md)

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
