# Follow Leadz CRM | Plano de produção

**3 de dezembro de 2026 · Pacote 1.8.1 · Fases 1 a 4 aceitas em homologação sintética.**

O primeiro cliente deve conseguir receber um contato, responder pelo canal correto, transferir o atendimento, agendar uma reunião e registrar uma venda. A equipe precisa recuperar essa jornada após uma falha e demonstrar exatamente quem teve acesso aos dados. Esse percurso, repetido em duas empresas com permissões diferentes, orienta o aceite das oito fases.

| Para consultar | Documento |
|---|---|
| Produto atual, áreas do código, marca e acessibilidade | [Inventário do produto](PROJECT.md) |
| Contratos da versão 1.8.1 e homologação por provedor | [Requisitos e matriz de aceite](REQUIREMENTS.md) |
| Desenho técnico, PostgreSQL, migração e decisões | [Arquitetura](ARCHITECTURE.md) |
| Dados, chaves, privacidade e avaliação independente | [Segurança](SECURITY.md) |
| Sessão mais recente, próxima história e regras de trabalho | [Diário](progress.txt) · [Estado GSD](STATE.md) · [Fila Ralph](prd.json) · [Convenções](../AGENTS.md) |

## Caminho até o piloto

1. Escolher a revisão do piloto. Se incluir os refactors, obter revisão independente nas áreas sensíveis e verificar a revisão exata. [08-20](phases/08-lancamento/08-20-PLAN.md)
2. Concluir em paralelo o aceite de Produto e Design, a homologação externa e o exercício de Operação e Privacidade. [05-41](phases/05-qualidade/05-41-PLAN.md) · [06-30](phases/06-provedores/06-30-PLAN.md) · [07-42](phases/07-operacao/07-42-PLAN.md)
3. Avaliar o candidato congelado, retestar as correções e liberar por empresa e funcionalidade com acompanhamento e critérios de parada. [08-17](phases/08-lancamento/08-17-PLAN.md)

A imagem publicada documentada é `273418c` no esquema 137, com gateway `f2ce038`. A referência local inclui mudanças posteriores. [Estado](STATE.md) · [Matriz de lançamento](phases/08-lancamento/08-VERIFICATION.md)

## Phases

- [x] **Phase 1: Linha de base reproduzível** — embalagem, Docker Compose, execução Windows/Linux e procedência da versão.
- [x] **Phase 2: Identidade, isolamento e privacidade** — autorização, fronteiras de confiança e inventário verificados em homologação local.
- [x] **Phase 3: PostgreSQL e proteção criptográfica** — primeira fatia vertical validada e recuperada com dados sintéticos.
- [x] **Phase 4: Migração dos domínios e execução das filas** — ensaio completo com efeitos externos controlados.
- [ ] **Phase 5: Qualidade do produto e marca** — jornada comercial, acessibilidade, concorrência e portabilidade.
- [ ] **Phase 6: Homologação dos provedores** — evidência externa por conta, finalidade e recurso contratado.
- [ ] **Phase 7: Operação e recuperação** — carga, restauração, direitos dos titulares e resposta a incidentes.
- [ ] **Phase 8: Avaliação independente e lançamento** — reteste, piloto acompanhado e expansão por evidência.

## Phase Details

### Phase 1: Linha de base reproduzível

**Goal**: Engenharia e QA conseguem reproduzir uma distribuição identificável e explicar qualquer resultado divergente.  
**Depends on**: Insumos entregues.  
**Requirements**: ENG-01.

1. Registrar a origem desta cópia, recuperar a referência do repositório canônico ou estabelecer uma linha de base identificada por hashes. Inventariar lockfile, Node, FFmpeg e Chromium. Guardar uma cópia verificável dos ativos da marca.
2. Usar Compose para Linux, imagem versionada, instalação pelo lockfile, processo de aplicação sem root, volume exclusivo de prévia e credenciais fictícias. Separar o serviço de teste e o de demonstração. Manter uma jornada nativa Windows para o iniciador e ACLs. O Linux do contêiner pode ser usado em CI no mesmo comando.
3. Investigar os 26 erros de limpeza e as oito expectativas de permissão da execução Windows. Tornar portátil o teste integrado e revisar os demais smokes por módulo. Registrar avisos de dependências com impacto, mitigação, responsável e data.

**Aceite** — Engenharia e QA identificam a revisão, reproduzem as suítes e anexam os resultados por sistema. Testes de proteção verificam acesso efetivo no sistema alvo. O perfil de demonstração parte de dados isolados. O [primeiro plano executável](phases/01-baseline/01-01-PLAN.md) contém as três histórias iniciais.

### Phase 2: Identidade, isolamento e privacidade

**Goal**: Toda operação sensível tem ator, empresa e recurso identificados, inclusive após uma troca de conta.  
**Depends on**: Phase 1.  
**Requirements**: IDT-01, IDT-02, CRM-01, SEC-01, PRI-01.

1. Remover o proprietário fixo do provisionamento de novas instalações e preservar o legítimo proprietário nas existentes. Modelar recuperação, MFA privilegiada, separação entre suporte, operador de infraestrutura e administrador de cliente, revogação de sessão e trilha de acesso privilegiado.
2. Produzir matriz dos sete perfis ajustáveis, incluindo conta global, empresa, lead, caixa, agenda, arquivo, relatório e histórico. Resolver com Produto a distinção entre criar e editar um contato via formulário, importação e e-mail. Revisar Host/origem de confiança na borda, limite por empresa e revalidação de tarefas adiadas.
3. Subir staging local restrito com TLS, proxy compatível com SSE, segredos separados por ambiente, transportes simulados e duas empresas sintéticas. Inventariar dados, destinos, cópias, retenção atual e lacunas de privacidade. A publicação externa depende da fase 6. As decisões sobre finalidades, retenção e fornecedores do piloto dependem da fase 7.

**Aceite local** — Demonstrar operações permitidas e negadas com duas empresas, um usuário membro de ambas, um gestor e um atendente restrito, inclusive download, exportação, duas abas, SSE e revogação durante trabalho pendente. Exercitar cadastro WebAuthn, segunda chave, revogação e recuperação de senha com registro de auditoria. O ensaio de recuperação conjunta por perda de todos os fatores depende da custódia operacional da fase 7.

O [primeiro plano da fase 2](phases/02-identidade/02-01-PLAN.md) detalha o provisionamento e a privacidade no login.
O [segundo plano](phases/02-identidade/02-02-PLAN.md) detalha a matriz de permissões e o cadastro na Central de Leads.
O [terceiro plano](phases/02-identidade/02-03-PLAN.md) cobre a origem de confiança da plataforma e o ensaio TLS no Compose.
Os planos de [envios adiados](phases/02-identidade/02-04-PLAN.md) e [MFA e recuperação](phases/02-identidade/02-05-PLAN.md) aprofundam o aceite de autorização e identidade.
O [inventário](phases/02-identidade/INVENTARIO-DE-DADOS.md) descreve a situação técnica de privacidade. O [plano WebAuthn](phases/02-identidade/02-07-PLAN.md) cobre implementação e verificações locais.
O [relatório de verificação](phases/02-identidade/02-VERIFICATION.md) registra o aceite local. O [plano SMTP](phases/02-identidade/02-08-PLAN.md) cobre o limite de rede aplicado aos convites.

### Phase 3: PostgreSQL e proteção criptográfica

**Goal**: Gravar, ler e recuperar de forma autorizada um contato e sua primeira mensagem no armazenamento de destino.  
**Depends on**: Phase 2.  
**Requirements**: DAT-01, CRY-01, IDT-02, CRM-01, INB-01.

1. Adicionar PostgreSQL ao Compose e à CI como dependência real do adaptador. Definir papéis da aplicação, migração e backup, chaves compostas com empresa, RLS e transações. Implementar a primeira fatia pelos pontos de entrada existentes. Usar versões suportadas e fixar a versão e o digest homologados.
2. Implementar os adaptadores de persistência e criptografia descritos no desenho. Importar uma amostra legada com ids coincidentes, nomes com acentos, telefone e e-mail normalizados e anexo. Medir custo de busca, ordenação e exportação no escopo permitido.
3. Separar chaves dos dados e proteger banco, mídia, temporários, cópias e comunicação. Ensaiar rotação e restauração, queda do serviço de chaves, indisponibilidade de banco e interrupção entre o upload de um anexo e o commit da referência. Validar versões dos objetos, referências e download autorizado no restauro.

**Aceite** — Duas empresas completam a fatia vertical com resultados equivalentes aos da 1.8.1. O relatório reconcilia conteúdo e escopo, mede o custo da busca e confirma que um backup isolado sem autorização de chave não revela o texto de teste protegido. O ensaio cobre também recuperação com as chaves autorizadas.

O [primeiro plano da fase 3](phases/03-postgresql/03-01-PLAN.md) descreve o banco isolado, os papéis e a prova de contexto transacional por empresa.
As etapas de [contato e mensagem](phases/03-postgresql/03-02-SUMMARY.md), [cópia legada](phases/03-postgresql/03-03-SUMMARY.md), [anexos](phases/03-postgresql/03-04-SUMMARY.md), [custódia de chaves](phases/03-postgresql/03-05-SUMMARY.md) e [paginação](phases/03-postgresql/03-06-SUMMARY.md) registram resultados em ambientes sintéticos.
O [relatório de verificação](phases/03-postgresql/03-VERIFICATION.md) reúne a prova das rotas, a comparação do histórico e a recuperação.

### Phase 4: Migração dos domínios e execução das filas

**Goal**: Migrar uma instalação completa preservando continuidade, permissões e histórico de efeitos.  
**Depends on**: Phase 3.  
**Requirements**: DAT-01, JOB-01, CAM-01, AUTO-01, FUN-01, INT-01, EML-01, AGE-01, REU-01, ADS-01.

1. Migrar por lote de domínio com inventário e versão de esquema. Abranger a empresa legada, as demais empresas, vínculos globais de identidade/OAuth, arquivos, mídias, perfis, recursos privados, cursores de sincronização, automações, compromissos e conversões.
2. Separar o ciclo HTTP do executor. Persistir a intenção de cada efeito na mesma transação da mudança de negócio. Usar reserva temporária do trabalho, chave estável de deduplicação e reconciliação de resultado incerto. Reservar um executor por sessão ativa do WhatsApp. Levar o contexto de autorização até a execução.
3. Ensaiar congelamento de escrita, pausa dos workers, importação reiniciável, comparação e reversão. Executar o ensaio com saída externa bloqueada antes de iniciar a cópia. Tratar gravações feitas depois do corte conforme o procedimento de reversão.

**Aceite** — Engenharia e Operações demonstram contagens, vínculos, arquivos e relatórios reconciliados por empresa, cursor/espera retomados e um efeito de negócio para cada comando confirmado. Simular falha antes e depois do envio, reinício e dois workers disputando uma reserva expirada enquanto o provedor sem idempotência demora a responder. Comprovar um único envio nesse cenário. Uma confirmação inconclusiva fica disponível para reconciliação.

O [plano da fila durável](phases/04-migracao/04-01-PLAN.md) descreve a primeira fatia de reserva e reconciliação de envio.
Os planos de [inventário do legado](phases/04-migracao/04-02-PLAN.md), [pontos de retomada](phases/04-migracao/04-03-PLAN.md) e [reconciliação de identidade](phases/04-migracao/04-04-PLAN.md) preparam a migração e a comparação por empresa.

A [verificação da fase](phases/04-migracao/04-VERIFICATION.md) registra a reabertura e a continuidade da mesma cópia PostgreSQL de duas empresas.

### Phase 5: Qualidade do produto e marca

**Goal**: Atendente, comercial e gerente concluem a jornada principal em desktop e celular, com os dados e as ações liberados para cada perfil.  
**Depends on**: Phase 4.  
**Requirements**: CRM-01, INB-01, FUN-01, IAG-01, AUTO-01, TAR-01, IND-01, MAR-01.

1. Exercitar entrada B2B/B2C, canal escolhido e offline, prioridade de roteamento, mensagens consecutivas, anexo autorizado, transferência humana, tarefa vencida, reunião e ganho comercial. Em cada transição, comparar tela, API, histórico e persistência. Conferir que o simulador mantém os dados de teste privados.
2. Usar uma massa com indicadores conhecidos para verificar origem, ganhos, tempo da primeira resposta humana, percentuais e filtros. Validar exportação de conversa longa, linhas em branco, acentos e dados de caixa privada, inclusive durante paginação.
3. Design valida componentes existentes, paleta, tipografia, ícone, assinatura e PDF frente ao manual. Conferir foco, teclado, contraste, zoom, leitura de rótulos, alternativas ao arrastar e operação com rede lenta ou indisponível.

**Aceite** — Produto e Design aprovam a jornada por perfil e por tamanho de tela com evidência sintética. QA registra os critérios de acessibilidade, regressões e resultados da matriz. Os estados de erro informam ao atendente se uma ação foi aceita, recusada ou precisa de conferência.

A [transferência entre funis](phases/05-qualidade/05-07-SUMMARY.md) registra a jornada PostgreSQL em desktop e celular. O [indicador da conversa](phases/05-qualidade/05-06-SUMMARY.md) verifica os períodos e as amostras de resposta humana preservados no destino.
O [relatório de qualidade](phases/05-qualidade/05-VERIFICATION.md) reúne a evidência técnica para a revisão de Produto e Design.

### Phase 6: Homologação dos provedores

**Goal**: Cada capacidade comercial anunciada tem evidência de ponta a ponta no provedor correspondente.  
**Depends on**: Phase 5.  
**Requirements**: INB-01, CAM-01, IAG-01, AUTO-01, INT-01, EML-01, AGE-01, REU-01, ADS-01.

1. Executar a [matriz de homologação](REQUIREMENTS.md) em staging HTTPS com contas de teste. Conferir QR e entrega em dois aparelhos, convites, autorização/renovação/revogação Google/Microsoft/Meta, caixas privadas, agenda e conflitos, gravação informada, três provedores de IA e conectores HTTPS ofertados.
2. Acompanhar dois percursos de anúncio até venda, um CTWA e um Google, com valor e moeda conhecidos. Registrar identificador de teste, recebimento da API, correspondência e atribuição final, cada qual com sua evidência.
3. Produto decide o suporte comercial ao Baileys e a necessidade da plataforma oficial. Para um provedor pendente, definir o recurso realmente liberado, prazo e responsável antes de divulgá-lo ao cliente.

**Aceite** — Responsáveis técnicos e comerciais assinam por provedor, tipo de conta e cenário. Duplicatas e revogações ficam reconciliadas, participantes informados e evidências sanitizadas. Disponibilidade, custos e aprovações de terceiros constam no inventário de lançamento.

A [jornada HTTPS em Chromium](phases/06-provedores/06-04-SUMMARY.md) verifica cadastro e recuperação WebAuthn com identidade nativa PostgreSQL em ambiente sintético.
Os ensaios de [resposta na caixa](phases/06-provedores/06-20-SUMMARY.md) e [gatilho HTTPS de entrada](phases/06-provedores/06-21-SUMMARY.md) verificam a conservação dos vínculos, a execução única e a retirada de permissão no PostgreSQL. A [matriz da Fase 6](phases/06-provedores/06-VERIFICATION.md) reúne os cenários para aceite por provedor e tipo de conta.

### Phase 7: Operação e recuperação

**Goal**: A equipe suporta o volume contratado, protege o ciclo de vida dos dados e restaura a operação dentro de limites acordados.  
**Depends on**: Phase 6.  
**Requirements**: OPS-01, PRI-01, CRY-01, JOB-01, IND-01.

1. Produto fornece empresas simultâneas, operadores, pico de mensagens, tamanho de históricos e exportações e limites de mídia. Engenharia usa essa curva para medir latência p95, erros, conexões SSE, atraso e idade da fila, memória e disco sob carga mista, incluindo um cliente muito ativo.
2. Ensaiar falha e recuperação de banco, chaves, volume e provedor com tráfego externo contido. Conferir um restauro completo e a recuperação seletiva de uma empresa, backups cifrados, logs de transação, versões de objetos e chaves. Exercitar a recuperação privilegiada após perda de todos os fatores, com custódia definida e dupla aprovação para o proprietário. Propostas iniciais de RPO ≤ 15 min e RTO ≤ 4 h dependem de acordo e ensaio cronometrado.
3. Implementar observabilidade sem conteúdo pessoal, escala de plantão, alertas com destinatário, resposta a incidentes e pedidos de titulares. Fazer um exercício de descarte e reaplicar exclusões/revogações após recuperação.

**Aceite** — Operações entrega relatórios de carga e restauro, alertas recebidos, reconciliação sem repetição de efeitos e registro do exercício de incidente. Produto e responsável por privacidade aprovam finalidades, avisos, retenção, contratos e o caso de titular demonstrado.

A [prévia PostgreSQL reproduzível](phases/07-operacao/07-03-SUMMARY.md) confirma a retenção de escritas e o retorno da prontidão após reiniciar o processo da aplicação em Compose.
A [carga mista sintética](phases/07-operacao/07-06-SUMMARY.md) mede leitura, escrita, repetição de recibo e cálculo de resposta durante operações concorrentes.
O [ensaio de recuperação pontual](phases/07-operacao/07-14-SUMMARY.md) valida a cópia física, o arquivo WAL e a recuperação do cluster PostgreSQL até um ponto nomeado.
O [repositório cifrado de ensaio](phases/07-operacao/07-15-SUMMARY.md) repete o restauro pontual a partir da base e do WAL cifrados com pgBackRest.
A [verificação de transporte PostgreSQL](phases/07-operacao/07-16-SUMMARY.md) confirma TLS e identidade DNS nas conexões de escrita, autenticação e relatórios.
O [diário do observador](phases/07-operacao/07-24-SUMMARY.md) preserva a identidade do incidente quando o processo reinicia.
O [ensaio de oposição posterior ao backup](phases/07-operacao/07-25-SUMMARY.md) confirma o bloqueio do contato antes de abrir o destino restaurado. A [matriz da Fase 7](phases/07-operacao/07-VERIFICATION.md) reúne as medições e as condições de aceite operacional.

### Phase 8: Avaliação independente e lançamento

**Goal**: Liberar a revisão efetivamente avaliada para um piloto acompanhado e ampliar com critérios observáveis.  
**Depends on**: Phase 7.  
**Requirements**: REL-01, SEC-01, OPS-01, PRI-01.

1. Congelar o candidato, identificar artefato e configuração, fornecer à equipe independente escopo acordado, duas empresas e perfis sintéticos, limites de fornecedores, janela, contato e condições de parada. Incluir acesso, isolamento, integrações, exportações, fila e caminhos administrativos. O [plano de segurança](SECURITY.md) define o dossiê e o tratamento de achados.
2. Corrigir achados, ligar cada correção a regressão e obter reteste na versão a liberar. Critérios propostos para o primeiro cliente incluem zero críticos/altos abertos, tenant isolation demonstrado, recuperação medida e pendências menores com dono, prazo e decisão escrita.
3. Promover o mesmo artefato pelo pipeline com migração revisada, backup verificado e aprovação registrada. Habilitar primeiro uma empresa, observar entrega, erros, latência, filas e acessos. Suspender entradas/efeitos externos em caso de incidente de isolamento ou repetição de envio. Acionar o procedimento de recuperação e reconciliar antes da retomada.

**Aceite** — Produto, Segurança, Privacidade e Operações registram a decisão de liberar por funcionalidade e empresa. A expansão depende da janela de observação e dos limites acordados na fase 7. Cada pendência tem responsável, data e critério de encerramento.

O [dossiê da homologação PostgreSQL](phases/08-lancamento/08-07-SUMMARY.md) identifica a revisão publicada e reúne as evidências de publicação, isolamento e recuperação para a avaliação independente.
A [atualização da homologação na VPS](phases/08-lancamento/08-11-SUMMARY.md) registra a imagem aprovada, a transação das migrações e as sondas de borda.
O [ensaio de publicação no esquema 132](phases/08-lancamento/08-12-SUMMARY.md) registra a atualização de inbox e restauro na mesma VPS. A [matriz da Fase 8](phases/08-lancamento/08-VERIFICATION.md) identifica o candidato publicado no esquema 137 e os aceites do piloto.

## Dependências que afetam o calendário

A disponibilidade de contas e escopos externos condiciona o 06-30. As metas e os responsáveis de Operações e Privacidade condicionam o 07-42. Produto e Design podem concluir o 05-41 enquanto Engenharia prepara o candidato. O aceite final do 08-17 depende dos quatro planos listados no caminho até o piloto.
