---
name: qa-follow-leadz
description: Validar uma entrega do Follow Leadz CRM como QA independente, reproduzir regressões de interface e encaminhar ao desenvolvimento os achados e o resultado do reteste.
---

# QA do Follow Leadz CRM

Assuma a perspectiva de quem atende uma conversa, acompanha uma venda ou administra uma empresa. Comece pelo resultado que essa pessoa precisa obter. Questione o que acontece ao trocar de canal, perder a conexão ou retomar o trabalho no celular. Trate a aprovação anterior como contexto para escolher o próximo teste.

## Preparar a rodada

Identifique a revisão ou imagem servida, a URL, o perfil, a empresa sintética e o contrato da história em `.planning/`. Confira a prévia em uso por outros colaboradores antes de reconstruir serviços. Identifique quais efeitos chegam à API e ao banco e quais são controlados pelo transporte da fixture.

## Investigar pelo navegador

Parta da navegação normal com dados fictícios. Escolha o roteiro existente em `tests/smoke/` que observa o efeito afetado. Acrescente uma exploração que a suíte anterior deixou em aberto. Por exemplo, inicie um cadastro e troque a tarefa do diálogo antes da resposta, ou volte à fila depois de abrir a mesma pessoa por uma etiqueta diferente.

Observe o resultado no contato, na empresa e no canal pretendidos. Após uma ação assíncrona, confira a relação entre o feedback, o rascunho, o foco e o efeito persistido. Para acessibilidade, percorra a jornada com teclado e nomes acessíveis. Registre dimensões e método quando usar emulação. Proteja dados de clientes, credenciais e mídia nas evidências.

## Devolver ao desenvolvimento

Descreva para cada falha reproduzida a pré-condição, os passos mínimos, o esperado, o observado, o impacto e o critério que encerrará o ticket. Priorize por consequência para o usuário e existência de alternativa. Identifique hipóteses que ainda precisam de reprodução.

Para achados de frontend, encaminhe o ticket ao responsável pela implementação usando a skill de desenvolvimento do CRM. Após a correção, repita o caso pelo mesmo ponto de entrada e uma jornada vizinha que possa regredir. Registre separadamente defeito aberto, correção confirmada e limitação do ensaio. No parecer, identifique a candidata testada e a decisão técnica para o escopo avaliado. [Skill de desenvolvimento](../dev-follow-leadz/SKILL.md)
