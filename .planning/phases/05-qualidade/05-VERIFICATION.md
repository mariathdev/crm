---
phase: 05-qualidade
status: human_needed
verified: 2026-11-30
scope: homologacao-sintetica
---

# Fase 5 · Evidências de qualidade para Produto e Design

| Jornada | Evidência verificada |
|---|---|
| Atendimento, comercial e gerência em desktop e celular | Permissões de rota, navegação, biblioteca e paginação a 1440 e 390 px. [05-02](05-02-SUMMARY.md) · [Reteste 05-37](05-37-SUMMARY.md) |
| Inbox, funil e atribuição | Histórico, primeira resposta humana, transferência e atribuição histórica. [05-05](05-05-SUMMARY.md) · [05-06](05-06-SUMMARY.md) · [05-07](05-07-SUMMARY.md) · [05-20](05-20-SUMMARY.md) |
| Portabilidade e arquivos | Exportações individual e geral comparadas em 84 mensagens, com acentos, linha em branco e o anexo. Caixa privada preserva a fronteira de acesso na paginação e na exportação. [05-13](05-13-SUMMARY.md) · [05-38](05-38-SUMMARY.md) · [05-40](05-40-SUMMARY.md) |
| Efeitos assíncronos | Teclado, foco e estados de confirmação e incerteza. [05-21](05-21-SUMMARY.md) · [05-23](05-23-SUMMARY.md) · [05-24](05-24-SUMMARY.md) |
| Manual e navegação | Tipografia, paleta, assinatura, símbolo e contraste medidos no Chromium sobre a prévia PostgreSQL. [05-25](05-25-SUMMARY.md) |
| Leitura de e-mail após uma resposta bloqueada | O assunto recebido e o estado de bloqueio permanecem localizáveis por teclado a 390 px. [05-26](05-26-SUMMARY.md) |
| Retomada da caixa após restauro | A pessoa autorizada consulta a geração correta, confirma por teclado a 390 px e volta à consulta após o PostgreSQL aceitar a retomada. Uma leitura anterior entregue fora de ordem não altera a confirmação. [05-27](05-27-SUMMARY.md) |
| Retomada do webhook assinado | A confirmação por teclado preserva um efeito e o foco em tela de 390 px. [05-28](05-28-SUMMARY.md) |
| Troca de empresa com leitura antiga em andamento | Um 401 da origem preserva a sessão atual e o isolamento da caixa. [05-29](05-29-SUMMARY.md) |
| Exportação individual pela ficha | Teclado a 390 px, uma ficha por arquivo e cancelamento ao recolher, fechar ou trocar de empresa. [05-30](05-30-SUMMARY.md) |
| Oposição pela ficha | Confirmação e cancelamento por teclado a 390 px, foco no estado persistido, rascunho preservado e resposta antiga descartada. [05-31](05-31-SUMMARY.md) |
| Criação do contato pelo e-mail com resposta tardia | O formulário fechado recebe 201 depois de Escape, termina o tratamento com prazo e preserva a ficha fechada. [05-32](05-32-SUMMARY.md) |
| Foco em atualizações ao vivo | O cartão focado continua operável a 390 e 1440 px. A busca recebe o foco se a conversa sai do filtro. O cartão mantém o foco ao mudar de etapa. [05-33](05-33-SUMMARY.md) |
| Refluxo e atalho para o conteúdo | Caixa e pipeline a 320 e 640 pixels CSS, com ações do cabeçalho visíveis e Tab seguindo para o conteúdo. [05-34](05-34-SUMMARY.md) |
| Recusa e recuperação de envio | Chromium a 1440 e 390 px. 403, modo offline, confirmação perdida, rascunho e repetição com a mesma chave e uma gravação. [05-35](05-35-SUMMARY.md) |
| Indicadores conhecidos e assinatura no PDF | Três leads, ganho, perda, pendência, conversão de 33,33% e uma resposta humana. Download em 1440 e 390 px com assinatura oficial vetorial. [05-36](05-36-SUMMARY.md) |
| Tarefa delegada, alerta e reunião | Atendimento vê o atraso, gestão reagenda, atendimento conclui e reunião vinculada é agendada e aberta no CRM. Interface e API conferidas em 1440 e 390 px. [05-37](05-37-SUMMARY.md) |
| Login, convite e favicon | Assinatura oficial SVG com no mínimo 220 px em login e convite a 1440 e 390 px. O ICO é o favicon de abas. [05-39](05-39-SUMMARY.md) |

## Critérios do roteiro

| Critério | Evidência para revisão |
|---|---|
| Entrada e operação comercial | Duas campanhas com UTMs distintas, seleção pela primeira regra compatível, destino padrão e origem tardia preservada. Mudança de etapa e transferência humana por teclado conferidas em 1440 e 390 px. Handoff, anexo, tarefa, reunião, ganho e histórico foram conferidos no PostgreSQL. Os receptores de WhatsApp da homologação usam mídia e canais sintéticos. [Distribuição](../04-migracao/04-83-SUMMARY.md) · [Origem inicial](../04-migracao/04-84-SUMMARY.md) · [WhatsApp controlado](../06-provedores/06-19-SUMMARY.md) · [Anexo](05-03-SUMMARY.md) · [Ganho](05-04-SUMMARY.md) · [Handoff](05-05-SUMMARY.md) · [Tarefa e reunião](05-37-SUMMARY.md) |
| Indicadores e portabilidade | Três leads com resultados, conversão, origem e primeira resposta conhecidos. Filtros e exportações de indicadores sobre o escopo atual. A conversa longa preservou ordem, caracteres e anexos. A caixa privada foi testada por página e no JSON por contato. [Indicadores](05-10-SUMMARY.md) · [PDF](05-36-SUMMARY.md) · [Conversa longa](05-38-SUMMARY.md) · [Caixa privada](05-40-SUMMARY.md) |
| Marca, acesso e recuperação | Login, convite, caixa, pipeline e relatório conferidos com o manual. Teclado, foco, contraste, alteração de etapa sem arrastar, recusa, indisponibilidade e recuperação de confirmação. A prova de refluxo mede 320 e 640 pixels CSS. [Manual](../../../manual_da_marca_crm.pdf) · [Foco](05-33-SUMMARY.md) · [Refluxo](05-34-SUMMARY.md) · [Rede](05-35-SUMMARY.md) · [Marca](05-39-SUMMARY.md) |

A prévia principal está disponível em `http://127.0.0.1:4211/login` com PostgreSQL 18.7, esquema 137. As provas usaram dados sintéticos, Chromium em 1440 e 390 px e Docker Compose.

## Verificação da revisão

O corte e restauro PostgreSQL, a bateria HTTPS com Chromium e os testes de produto terminaram com código zero. A suíte Node registrou 660 testes aprovados e 68 condicionados ao ambiente nessa execução. O GitHub Actions recusou o início do job da revisão `48cd29d` por cobrança ou limite de gastos e registrou zero etapas. [Execução GitHub Actions](https://github.com/mariathdev/crm/actions/runs/46534722759)

## Aceite da fase

O roteiro exige aprovação registrada de Produto e de Design sobre a jornada por perfil e largura. As duas aprovações estão pendentes. [Critério da fase](../../ROADMAP.md#phase-5-qualidade-do-produto-e-marca) · [PRD](../../../prd_crm.pdf)

O ensaio de produto pode provisionar os papéis de atendimento, comercial e gerência por convite em um Compose PostgreSQL descartável. A reprodução cobre desktop, celular e isolamento entre duas empresas. [Execução e reprodução](../08-lancamento/08-18-SUMMARY.md)
