# Resultado da melhoria das telas internas

Follow Leadz CRM 1.8.1 · 04/12/2026 · Engenharia e homologação simulada

As 20 tarefas do plano chegaram à versão candidata local. A mudança mais importante é que o atendente vê a fila ao entrar e consegue responder ao abrir a conversa, inclusive no cenário de 320 px. O plano de execução, os critérios originais e as medições anteriores continuam disponíveis. [Plano UX-00 a UX-19](05-41-UX-UI.md)

## Revisão e ambiente

- Árvore de trabalho sobre `88b6b57`. A linha de base inclui as alterações locais anteriores à rodada. A implementação alterou 31 arquivos de interface em relação a essa linha de base. A marca, as fontes e as bibliotecas de produção existentes foram reutilizadas.
- Imagem local da prévia PostgreSQL na porta 4212, ID `sha256:8c3fc32ef242fdd64f15824820581c4d80fbda44fc60867b7e0f555c36b9cb5f`. As 61 folhas JavaScript e CSS, o HTML autenticado e o pacote CSS servidos por HTTP conferiram com o checkout por SHA-256. As 63 comparações passaram. [Abrir a prévia](http://127.0.0.1:4212/login)
- Para identificar os arquivos estáticos fora da imagem, a assinatura dos 96 arquivos de `web/` passou de `9cba02d3d78ebf418254ede5c52addcdd397fcffd26aaa95e38442821d0f741d` para `13a07365a252fc50cbb6084134e354fb655968c2b7dbb00a203f9b4de6e31bc5`. Para reproduzir, ordenar os caminhos relativos, concatenar para cada arquivo seu caminho com barras, um byte zero e os 32 bytes do SHA-256 do conteúdo, e aplicar SHA-256 ao conjunto. Nos arquivos HTML, CSS, JS, JSON, TXT e SVG, normalizar CRLF para LF antes de calcular o resumo do conteúdo.
- Dados e identidades sintéticos. O Edge local e o Chromium isolado exercitaram a interface. A prévia usou autenticação, HTTP e PostgreSQL reais. Convites, e-mails, mensagens, chamadas de provedores, mídia de conferência e eventos de publicidade usaram transportes de teste conforme o roteiro.

## Quanto mudou

Topo do elemento, em pixels CSS, na mesma jornada de referência com três contatos. Cada célula mostra a medida anterior e a medida da candidata. A leitura do campo e do botão usa a posição natural após abrir o contato.

| Elemento | Desktop 1440 × 900 | Celular 390 × 844 | Celular 320 × 640 |
| --- | ---: | ---: | ---: |
| Primeiro contato da Caixa | 604 → 270 | 883 → 326 | 995 → 361 |
| Primeiro cartão do Pipeline | 569 → 256 | 893 → 332 | 979 → 368 |
| Primeiro indicador do Dashboard | 385 → 260 | 605 → 277 | 651 → 325 |
| Primeiro gráfico do Dashboard | 562 → 495 | 1.096 → 619 | 1.162 → 667 |
| Campo de resposta | 942 → 572 | 498 → 462 | 498 → 368 |
| Botão Enviar | 1.026 → 656 | 642 → 548 | 642 → 467 |

O primeiro contato, o cartão comercial, o indicador e o compositor completo passaram nos limites de visibilidade do plano. Em 390 px, o primeiro gráfico já começa na abertura da tela. A 1024 × 768, a fila começa em 270 px, o quadro em 256 px e o botão Enviar em 622 px. O contraste do texto de etapa vazia passou de 2,34:1 para 4,83:1, medido com a cor computada do texto e o fundo efetivo da coluna. [Regressão de telas](../../../tests/smoke/screens.py)

As seis capturas usam a mesma empresa, os mesmos dados sintéticos e a rolagem natural. A referência foi servida a partir da cópia do frontend feita antes da implementação.

| Jornada | Referência | Candidata |
| --- | --- | --- |
| Caixa no celular | [Antes](evidencias-05-41/caixa-390x844-antes.png) | [Depois](evidencias-05-41/caixa-390x844-depois.png) |
| Resposta no desktop | [Antes](evidencias-05-41/conversa-1440x900-antes.png) | [Depois](evidencias-05-41/conversa-1440x900-depois.png) |
| Dashboard no celular | [Antes](evidencias-05-41/dashboard-390x844-antes.png) | [Depois](evidencias-05-41/dashboard-390x844-depois.png) |

## Entrega por tarefa

| Tarefa | Resultado na candidata | Evidência reproduzível em `tests/smoke/` |
| --- | --- | --- |
| UX-00 · Linha de base | Fixados revisão, respostas sintéticas, navegação, dimensões e referências antes/depois. | `screens.py`, `../fixtures/screens-api.json` e tabela de medidas acima |
| UX-01 · Navegação | A busca global e Ctrl/Cmd+K abrem a Caixa autorizada e focam a busca. A indicação da empresa e da tela acompanha a navegação. | `screens.py`, `ux-journeys.py` |
| UX-02 · Caixa | Fila, busca e canal precedem resumo e ações administrativas. O vazio distingue canal, acesso e filtro. Limpar o filtro recupera os contatos. | `screens.py`, `multichannel-workspace.py` |
| UX-03 · Conversa | Contato, canal, histórico e resposta dividem a primeira tela. Ações adicionais e dados de relacionamento abrem sob demanda. Voltar devolve foco ao cartão. | `screens.py`, `integration.py`, `postgres-product.py` |
| UX-04 · Pipeline | O seletor fica junto ao quadro. O celular permite ir à etapa. Há movimento pelo quadro e alteração por seletor, com estado de espera e tratamento de rejeição. | `multi-pipeline-ui.py`, `funnels-integration.py`, `ux-journeys.py` |
| UX-05 · Etiquetas do WhatsApp | Colunas nativas e filtro de tags do CRM têm rótulos próprios. Um contato em duas etiquetas mantém os dois cartões e sua contagem única. | `multi-pipeline-ui.py`, `multichannel-workspace.py` |
| UX-06 · Dashboard | Período e indicadores aparecem primeiro. Filtros adicionais, indicadores de atendimento e exportações têm controles próprios. PDF e CSV usam o recorte aplicado. | `dashboard-pdf.py`, `brand-ads-upgrade.py`, `ux-journeys.py` |
| UX-07 · Central de leads | Cadastro, importação, exportação e consulta de anúncios têm entradas distintas. A mensagem inicial é opcional e o resultado distingue cadastro concluído de falha no envio. | `lead-center-journey.py`, `integration.py`, `email-contact-create.py`, `postgres-product.py` |
| UX-08 · Campanhas | Público, mensagem e janela precedem a revisão. Perder elegibilidade recalcula o público e exige reconfirmação. Navegar entre etapas preserva o rascunho. | `campaign-journey.py`, `ux-journeys.py` |
| UX-09 · Tarefas | Lista, responsável e status precedem os filtros de prazo. Reagendar, concluir e abrir o contato vinculado foram exercitados. | `operations-integration.py`, `postgres-product.py`, `ux-journeys.py` |
| UX-10 · E-mails | Lista e leitor se alternam no celular. Voltar restaura a seleção e o foco da conversa. O canal mantém suas próprias ações de composição e anexos. | `email-contact-create.py`, `integration.py`, `mfa.py` |
| UX-11 · Agenda | Período e compromissos têm prioridade. O detalhe agrupa as ações de reunião e IA com consentimento e retorno à agenda. | `operations-integration.py`, `calendar-ai-actions-ui.py`, `meeting-capture.py` |
| UX-12 · Inteligência da empresa | A leitura e a edição foram separadas por assunto. A navegação conserva campos em edição e o salvamento informa o resultado. | `operations-integration.py`, `screens.py` |
| UX-13 · Equipe e Contas | Totais ficam nas abas. Empresa atual, identidade, convites e autenticação são identificáveis em seus contextos e perfis. | `team-invitations.py`, `mfa.py`, `postgres-product.py` |
| UX-14 · Integrações | Provedor, autorização e recurso têm estados próprios. O guia e o foco sobrevivem à atualização. Contas expiradas ou revogadas oferecem recuperação conforme a permissão. | `integration-connect-ui.py`, `integration.py` |
| UX-15 · Automações e Agentes de IA | É possível escolher e configurar um bloco pelo teclado e editar ramificações no celular. O teste de um agente preserva o estado publicado quando há uma alteração de ativação pendente. | `workflow-interactions.py`, `workflow-pipelines-ui.py`, `ai-behavior-upgrade.py` |
| UX-16 · Recursos | A biblioteca prioriza escolher uma mensagem e conserva criação, mídias, roteiros e confirmações. Os diálogos e seus retornos foram percorridos pela interface. | `screens.py`, `integration.py`, `postgres-product.py` |
| UX-17 · Tráfego e conversões | A atividade aparece primeiro. Abrir a origem diretamente pela conversa inicializa o módulo sob demanda, inclusive em sessão nova. | `brand-ads-upgrade.py`, `postgres-context.py --webauthn-browser-only` |
| UX-18 · Regressão | Navegação, permissões, persistência, mudança de empresa, teclado, falhas de conexão e repetição de envio foram exercitados. | `screens.py`, `integration.py`, `postgres-product.py` |
| UX-19 · Aceite simulado | Cinco identidades de duas empresas percorreram as tarefas do plano. Os 21 percursos terminaram com os efeitos e o foco esperados. | `ux-journeys.py` |

## O que foi verificado de ponta a ponta

- O Edge percorreu os 12 destinos da navegação, o catálogo de Automações e seis diálogos, com zero falhas. As 19 superfícies também couberam na área efetiva de 720 × 450 px, equivalente a 200% em 1440 × 900. Na simulação de teclado em 390 × 450, foi possível digitar, alcançar o botão de envio por Tab e recuperar a altura original com o rascunho intacto. O roteiro registrou zero escritas nessa sequência e gerou 58 capturas. [Teste de telas](../../../tests/smoke/screens.py)
- Na prévia com PostgreSQL, o usuário fez login, criou contato e respondeu no canal de demonstração. A resposta persistiu após recarregar e reabrir pelo celular. Com perfis de atendimento, comercial e gestão, foram exercitados escopo de empresa, reagendamento, anexos, perda de conectividade e repetição de comando após perder a resposta. A repetição resultou em uma única gravação e o arquivo baixado conservou os bytes do original. [Jornada da prévia](../../../tests/smoke/postgres-product.py)
- A integração do CRM passou em 84 verificações. Os testes de funis passaram em 23, o quadro multipipeline em 20 e o atendimento multicanal em 51. Dashboard e PDF passaram em 18, marca e conversões em 62, operações em 38, cadastro por e-mail em 25 e convites de equipe em 62. Campanhas passou em demonstração e no modo WhatsApp com transporte controlado, inclusive consentimento, perda de elegibilidade, falha recuperável e clique duplo. [Integração do CRM](../../../tests/smoke/integration.py) · [Campanhas](../../../tests/smoke/campaign-journey.py)
- A bateria de WebAuthn em Chromium com PostgreSQL terminou com código zero. Passaram a entrada direta em Conversões após autenticação, os fluxos de WhatsApp sintético, e-mail SMTP/IMAP, OAuth e Agenda, além da cópia e restauração de oito intenções e seis decisões de conversão. [Roteiro PostgreSQL](../../../tests/smoke/postgres-context.py)
- O hub de integrações passou em 29 verificações, comportamento dos agentes em 33, interações do editor em 42 e vínculo entre automações e funis em 10. O roteiro de reunião passou em 32 e as ações de IA da Agenda em 10. A entrega dos ativos passou em 9 verificações. [Integrações](../../../tests/smoke/integration-connect-ui.py) · [Editor de automações](../../../tests/smoke/workflow-interactions.py) · [Ativos](../../../tests/unit/assets-delivery.test.js)
- Por orientação do responsável, o ensaio de usabilidade usou duas identidades de atendimento e três de gestão. As cinco localizaram e responderam a um contato, mudaram a etapa sem arrastar e abriram a conversa a partir de uma tarefa atrasada. As três de gestão também exportaram o recorte de sete dias e revisaram uma campanha com consentimento pendente. O teste registra primeiro controle, número de interações e duração automatizada. Esses tempos medem a execução do roteiro. [Jornadas por perfil](../../../tests/smoke/ux-journeys.py)

## Revisão independente posterior

A revisão de QA explorou falhas e navegação assíncrona que a grade inicial não detectou. Os passos de reprodução, o impacto sobre os usuários e os retestes constam no parecer corporativo. A primeira imagem desta página identifica a entrega anterior às correções de QA. [Parecer de QA e devolutiva ao desenvolvimento](../../../docs/corporativo/12-parecer-de-qa-da-interface.docx)

## Decisão e reversão

A entrega técnica de interface está disponível para conferência na prévia 4212. O aceite institucional de Produto e Design permanece com os responsáveis em QUAL-41, e a escolha da revisão de lançamento segue REL-21. O escopo da validação foi simulado, conforme solicitado. Uso com pessoas, leitor de tela em aparelho físico e entrega pelos provedores comerciais em contas reais exigem evidência própria. [Estado do projeto](../../STATE.md)

Para comparar ou reverter a prévia, selecionar a imagem anterior do ambiente local e repetir login, Caixa, conversa, Dashboard e exportação com o mesmo conjunto sintético. A mudança de interface usa os contratos existentes de HTTP, sessão e eventos. A reversão da interface dispensa migração do banco. Preservar alterações paralelas de outros responsáveis ao selecionar os arquivos ou a imagem.
