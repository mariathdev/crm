# Follow Leadz CRM 1.8.1

CRM para atendimento e operação comercial com WhatsApp Business com acesso por e-mail e senha, caixa de entrada, pipeline, agentes de IA e automações visuais. A conexão WhatsApp Web usa Baileys, uma integração não oficial.

A prévia de referência usa PostgreSQL. Consulte o [estado do projeto](.planning/STATE.md) para a revisão publicada em homologação e os aceites restantes do piloto.

## Estrutura

| Pasta | Conteúdo |
| --- | --- |
| `src/` | Servidor e regras de negócio, agrupados por domínio (`src/auth`, `src/email`, `src/workflow` e outros). `src/server.js` é a entrada. |
| `src/db/` | Persistência PostgreSQL, também agrupada por domínio. `src/db/legacy` guarda a importação do histórico. |
| `db/migrations/` | Migrações SQL, com os nomes originais preservados. |
| `web/` | Interface servida pelo navegador. As URLs publicadas não mudam. |
| `ops/` | Implantação, prévia local (`iniciar.cmd`) e leitor do planejamento (`acompanhar.py`). |
| `tests/` | `unit/` e `db/` rodam com `npm test`; `smoke/` reúne jornadas e verificações em contêiner; `fixtures/` guarda apoio de teste. |
| `docs/` | PRD, manual da marca, prévias e [mapa de processos BPMN](docs/processos/index.html). |
| `.planning/` | Roteiro, estado, fila `prd.json`, `progress.txt` e `MAPA-CAMINHOS.md` (nomes antigos e novos). |

`npm run rotas` sobe o servidor isolado com dados sintéticos e compara status, formato e mensagens de 560 chamadas HTTP com `tests/fixtures/rotas-retrato.json`. Use antes e depois de mexer em `src/server.js` ou nas rotas. `npm run rotas:gravar` regrava o retrato, e só deve ser usado quando a mudança de comportamento for intencional.

## Documentação corporativa

- [Manual de operação e recuperação](docs/corporativo/01-manual-de-operacao-e-recuperacao.docx)
- [Dossiê de homologação e piloto](docs/corporativo/02-dossie-de-homologacao-e-piloto.docx)
- [Guia de implantação e integrações](docs/corporativo/03-guia-de-implantacao-e-integracoes.docx)
- [Manual de uso por perfil](docs/corporativo/04-manual-de-uso-por-perfil.docx)
- [Registro de dados e privacidade](docs/corporativo/05-registro-de-dados-e-privacidade.docx)
- [Catálogo de capacidades e integrações](docs/corporativo/06-catalogo-de-capacidades-e-integracoes.docx)
- [Contrato de integração](docs/corporativo/07-contrato-de-integracao.docx)
- [Registro de decisões de arquitetura](docs/corporativo/08-registro-de-decisoes-de-arquitetura.docx)
- [Termo de piloto](docs/corporativo/09-termo-de-piloto.docx)

## Verificação de mudanças

O GitHub Actions executa a suíte Node, os ensaios de PostgreSQL e OpenBao, as jornadas Chromium e a prova do encaminhador de e-mail a cada push em `main` e em pull requests para essa branch. O fluxo usa contêineres e dados sintéticos. Os comandos de execução local estão em [Estado do projeto](.planning/STATE.md) e no [procedimento de domínio e e-mail](ops/dominio-email.md).

## Iniciar a prévia PostgreSQL

Com Node.js 24 e Docker Compose disponíveis, execute `npm start`. No Windows, `ops/iniciar.cmd` também abre o navegador. A [prévia local](http://127.0.0.1:4211/login) usa uma conta sintética, um PostgreSQL privado e volumes próprios. O iniciador imprime o caminho do arquivo de acesso. [Configuração e reinício](#verificar-o-banco-de-destino-em-isolamento)

Em um volume novo, a identidade, os funis, os contatos e a biblioteca são preparados diretamente no PostgreSQL. Se a preparação for interrompida, o mesmo comando retoma a carga antes de publicar o acesso.

A composição raiz reúne os ensaios. Para reproduzir a versão histórica em um volume sintético de caracterização, execute `docker compose --profile legacy-preview up -d --build legacy-preview`.

A entrada direta do servidor exige a configuração PostgreSQL. A caracterização da instalação histórica usa a opção explícita `CRM_LEGACY_SQLITE_CHARACTERIZATION=1` nas fixtures e nos perfis locais do Compose.

## Identidade da instalação 1.8.1

Na instalação histórica, `CRM_OWNER_EMAIL` define o e-mail usado para a criação inicial de uma conta. O link temporário desse modo vale 30 minutos e exige uma senha de pelo menos 12 caracteres. O procedimento de implantação e recuperação da hospedagem está na documentação da VPS. [Procedimento da VPS](ops/vps.md)

Ao atualizar uma instalação 1.8.1, mantenha o mesmo `DATA_DIR`, incluindo `auth.sqlite` e os demais dados. O proprietário cadastrado, suas empresas e as sessões ainda válidas são preservados. `CRM_OWNER_EMAIL` se aplica somente no cadastro inicial. A prévia do Docker Compose usa `proprietario@example.test` em um volume novo. Com um volume existente, use o e-mail já cadastrado.

Depois, o acesso normal exige e-mail e senha em `/login`. **Sair** encerra a sessão deste navegador. As sessões expiram em 12 horas. Não existe senha universal incluída no ZIP. O usuário pode participar de várias empresas e conectar outras identidades no mesmo navegador. Cada empresa possui equipe, dados, chaves de IA e números de WhatsApp próprios. O responsável pode convidar pessoas e configurar funções e permissões em **Equipe e permissões**.

Para recuperar o acesso de uma instalação PostgreSQL, siga o procedimento do operador na mesma revisão do aplicativo. O processo gera um link privado, preserva os dados e exige a chave de acesso quando o perfil usa WebAuthn. Para caracterizar a recuperação de uma cópia histórica, use o volume sintético separado e a opção explícita do perfil. [Recuperação do titular](ops/vps.md#recuperação-do-titular)

## Ensaio HTTPS da versão histórica

O operador define `CRM_PUBLIC_ORIGIN` com a origem HTTPS da instalação quando há proxy TLS. O backend escuta em loopback. O proxy preserva o `Host` e define `X-Forwarded-Proto` segundo a requisição TLS que recebeu. Configurações de convites, webhooks e OAuth continuam definindo URLs dos recursos. Para uma instalação já publicada, configure a origem no ambiente antes da atualização e confira se os links existentes usam esse domínio. O acesso HTTP de manutenção permanece no loopback do backend.

O perfil `staging` do Compose publica apenas `https://localhost:4483`. O Caddy emite um certificado pela CA privada do ensaio. A aplicação usa seu próprio volume, WhatsApp desligado e a identidade sintética `proprietario@example.test`. Use um nome de projeto de teste novo para repetir o primeiro acesso:

```powershell
docker compose -p follow-leadz-staging-qa --profile staging up -d --build --wait staging-proxy
python tests/smoke/staging-tls.py --project follow-leadz-staging-qa
docker compose -p follow-leadz-staging-qa --profile staging stop staging-proxy staging-app
```

O roteiro lê a parte pública da CA do contêiner, verifica a cadeia TLS, conclui o primeiro acesso no volume de teste e confere o cookie e o encerramento do SSE ao trocar de empresa ou revogar a sessão. Com HTTPS configurado, a aplicação grava o link temporário em `DATA_DIR/setup-private/first-access.txt` com acesso dedicado ao operador. O arquivo é apagado após definir a senha ou quando o prazo de 30 minutos termina. Operações precisa provisionar e verificar as ACLs efetivas quando o servidor hospeda em Windows. Para hospedar staging, configure DNS, certificado e restrição de entrada no ambiente escolhido.

## Acesso privilegiado com WebAuthn

Em uma instalação HTTPS, `CRM_REQUIRE_PRIVILEGED_MFA=1` exige senha e confirmação em um autenticador para proprietários e pessoas com as capacidades administrativas cobertas pela política. Use a origem HTTPS canônica da instalação. Depois da ativação, a origem e a exigência ficam vinculadas à base de autenticação. Em uma instalação já usada, coordene a primeira inscrição de cada pessoa privilegiada em uma janela verificada. Cadastre uma segunda chave em **Contas conectadas** e confirme que ela abre a conta antes de revogar uma chave antiga.

A recuperação local por senha continua exigindo uma chave cadastrada. Perda de todas as chaves requer um procedimento registrado de custódia e aprovação. O [contrato operacional](.planning/phases/02-identidade/MFA-E-RECUPERACAO.md) detalha as transições e a evidência exigida. Use `python tests/smoke/mfa.py` com Playwright, Chromium e OpenSSL instalados ou execute `docker compose --profile test run --rm --build test-browser /opt/crm-browser/bin/python /app/tests/smoke/mfa.py` para verificar em Linux.

## Permissões da Central de Leads e agendamentos ao atualizar

Para cadastrar ou importar na Central, a pessoa precisa de **Criar leads** e acesso a leads ou conversas. Edição, resposta e exportação têm permissões próprias. Revise os perfis personalizados que receberam **Editar leads e etapas** sem **Criar leads**. Os perfis iniciais do catálogo já incluem criação.

Agendamentos e roteiros manuais levam o responsável até o envio. O CRM revalida o acesso à empresa, ao lead e à resposta antes de enviar. Agendamentos antigos sem responsável verificável aparecem como bloqueados para revisão, com conteúdo preservado. Um operador com acesso à conversa pode cancelar o agendamento bloqueado e, após conferir o histórico, criar outro. Um envio marcado sem confirmação exige conferência antes de repetir.

As colunas de agendamento são aditivas. Se precisar voltar à versão anterior, pare o executor e revise os envios manuais pendentes antes de reativá-lo. A versão anterior não revalida o responsável na hora do envio.

## SMTP de convites

Validação, mensagem de teste e convites exigem um destino SMTP com endereços públicos permitidos e certificado verificado. Ao atualizar uma instalação que usa um destino privado, revise a configuração do relay antes de enviar. O ensaio automatizado pode definir `CRM_SMTP_LOCAL_TEST_PORT` para autorizar o transporte sintético somente nessa porta de `127.0.0.1`. Mantenha a variável ausente nos ambientes operacionais.

Os assuntos de convites e mensagens de teste começam com `[CRM]`. Os endereços dedicados, o SMTP autenticado e o encaminhamento estão registrados no [procedimento de domínio e e-mail](ops/dominio-email.md).

## Verificar o banco de destino em isolamento

Execute `node ops/local-postgres.mjs up` com Docker Compose e Node.js 24 para abrir a [prévia PostgreSQL local](http://127.0.0.1:4211/login). O iniciador imprime o caminho do arquivo de acesso sintético dentro do perfil do usuário. O banco e a configuração da aplicação ficam em volumes separados e persistem em `down` e `restart-app`. Cada porta selecionada com `CRM_PREVIEW_PORT` tem projeto e volumes próprios. No Windows, mantenha a ACL privada do perfil que contém `%LOCALAPPDATA%`. A prévia publica apenas a porta de loopback e trabalha com dados fictícios.

As fontes históricas que acompanhavam a prévia 4211 foram arquivadas em `%LOCALAPPDATA%/FollowLeadz/Archive/pg-preview-4211-migration-source.tar.dpapi`. A mesma conta Windows pode abrir o TAR com `ProtectedData.Unprotect` no escopo `CurrentUser`. Para um ensaio histórico, extraia o TAR em um destino vazio e isolado com UID e GID 1000, preservando modos e horários e recusando sobrescrita. Compare os hashes antes de usar as fontes. O ensaio preservou os oito arquivos antes de liberar a prévia PostgreSQL. [Verificação do arquivo](.planning/phases/07-operacao/07-37-SUMMARY.md)

O perfil `test-postgres` sobe PostgreSQL 18.7 em rede privada, com armazenamento temporário. Execute `python tests/smoke/postgres-context.py` para aplicar as migrações e verificar isolamento, restauro de anexos, busca exata e equivalência das rotas de histórico e download. A prova HTTP compara duas empresas sintéticas. `python tests/smoke/openbao-key.py` verifica custódia, rotação e indisponibilidade de chaves no OpenBao. Os [testes SQL diretos](db/migrations/README.md) conferem papéis e migração repetível. O arquivo SQLite usado para preparar os exemplos é fechado antes de aceitar requisições.

A rota de detalhes limita as respostas de histórico a 4 MiB. A exportação da Central de Leads limita a resposta a 32 MiB. Ao exceder o limite, a API informa o erro e preserva os dados. A operação com volumes maiores requer exportação em fluxo ou em lotes na fase de migração.

## Correção da versão 1.7.3 — memória completa do atendimento

O teste individual do agente agora mantém uma conversa no servidor, identificada por usuário, agente e empresa. Cada mensagem recebe todas as interações desde o início daquele atendimento, em ordem, incluindo respostas e identificação dos arquivos enviados. O navegador envia o identificador da sessão, em vez de montar ou recortar o histórico. A conversa é armazenada criptografada e pode ser restaurada ao recarregar a página no mesmo navegador, inclusive após reiniciar o servidor.

O botão **Novo atendimento** encerra a sessão anterior e começa outra memória. Transferência para uma pessoa ou conclusão por sucesso/perda encerra o teste individual; o histórico permanece disponível para revisão. A memória de outro usuário, agente ou empresa não pode ser consultada pelo identificador. Respostas com erro não apagam o histórico nem gravam uma interação incompleta. Encerrar uma sessão durante a geração impede que uma resposta atrasada a reabra.

Nos atendimentos reais, o CRM passa ao modelo o histórico integral do lead no número de WhatsApp utilizado, com o texto completo e os nomes/tipos dos anexos registrados. Foi removido o recorte das últimas 12 mensagens e de mil caracteres por mensagem. A reunião de mensagens consecutivas também conserva a sequência inteira. O teste de automação utiliza todo o histórico de sua sessão isolada, sem apagar as primeiras mensagens conforme o teste avança. O limite de entradas do simulador continua impedindo novas entradas ao ser alcançado, preservando o histórico já existente.

O contexto completo pode consumir mais tokens conforme a conversa cresce. A capacidade máxima depende do modelo escolhido: se o provedor recusar por limite de contexto, o teste informa o motivo e mantém a memória, sem descartar silenciosamente mensagens antigas. Escolha um modelo com janela maior ou encaminhe para a equipe. Na execução de produção, uma falha do agente mantém o histórico do CRM e segue a transferência configurada.

As verificações incluem respostas curtas como “A imagem”, mais de 12 interações, mensagens longas, arquivos anteriores, recarga do navegador, reinício do servidor, encerramento e isolamento entre usuários. Foram usados provedores e transportes simulados, sem chamadas reais a clientes.

## Correção da versão 1.7.2 — arquivos autorizados no teste do agente

O teste individual em **Agentes de IA → Teste** passa a fornecer ao modelo o catálogo real de arquivos liberados em **Envios**, respeitando a seleção do agente e a empresa atual. Antes, esse teste recebia um catálogo vazio, mesmo com os arquivos marcados, e a IA podia dizer que não conseguia enviá-los.

A instrução dos provedores OpenAI, Anthropic e Gemini esclarece que o CRM realiza o envio de fotos, vídeos ou documentos escolhidos no catálogo. O modelo seleciona um arquivo autorizado; não precisa gerar imagens nem operar o WhatsApp. A escolha continua dependendo da adequação do material ao pedido e das instruções do agente.

Quando um arquivo é escolhido, a conversa de teste mostra o nome e uma prévia de imagem/vídeo ou um link autenticado para abrir o documento. O envio é identificado como simulado e não dispara mensagens para clientes. A disponibilidade e a permissão são verificadas novamente antes de apresentar o resultado. Arquivos de conhecimento não viram anexos de envio automaticamente.

Para testar: cadastre a foto nas mensagens salvas, marque-a na aba **Envios** do agente e pergunte em **Teste**: “Consegue me mandar uma foto?”. Alterações pendentes são salvas pelo próprio botão de teste. Os envios reais e os testes de automação mantêm o catálogo autorizado; a versão foi verificada com transportes simulados, sem usar chaves ou contatos reais.

## Correção da versão 1.7.1 — continuidade após a saída da IA

Quando um agente de IA transfere o atendimento para uma pessoa, o CRM envia o aviso configurado, ativa o atendimento humano e segue a saída conectada do bloco de IA. Mensagens, mídias, tags, movimentações de funil, condições, webhooks, temporizadores e perguntas seguintes continuam executando no mesmo fluxo e número de WhatsApp, inclusive após reiniciar o servidor. O ambiente de testes segue o mesmo comportamento e permanece disponível enquanto houver próximos passos.

Em uma condição, escolha **Resultado do agente de IA → Transferência para atendimento humano** (`handoff`) para criar um caminho específico. Sucesso (`success`) e perda (`lost`) também continuam pela saída conectada. Sem saída, o fluxo conclui normalmente. Revise condições que só distinguem sucesso/perda: uma transferência seguirá a comparação configurada e não será convertida automaticamente em sucesso.

Depois da transferência, outros blocos de IA são ignorados para preservar o atendimento humano; os demais blocos conectados continuam. O bloco explícito **Atendimento humano** permanece uma instrução de encerramento. Cancelamento manual, saída do cliente, fluxo desativado e bloqueios do canal continuam sendo respeitados.

## Novidades da versão 1.7 — provedores administrados pela Follow Leadz

O cadastro OAuth de Google, Microsoft e Meta agora é central nesta instalação: um aplicativo por provedor atende todas as empresas. Em **Integrações → Administração Follow Leadz**, somente o proprietário da plataforma configura client ID, segredo, domínio HTTPS e parâmetros do provedor. Administradores das empresas continuam gerenciando suas próprias conexões, sem acesso à configuração global.

A equipe Follow Leadz registra os aplicativos nos provedores, habilita as APIs e obtém as aprovações exigidas. Cadastre os endereços de retorno mostrados no painel: `https://SEU-DOMINIO/oauth/callback/google`, `/oauth/callback/microsoft` e `/oauth/callback/meta`. Para Microsoft, o cadastro precisa permitir as organizações pretendidas; `common` por si só não altera as opções do aplicativo no provedor. A homologação externa e as credenciais reais não são fornecidas pelo ZIP.

Depois dessa preparação, cada cliente apenas escolhe o serviço, autoriza sua conta na página do provedor e seleciona suas caixas, agendas ou destinos de anúncios. Autorizações, recursos, histórico e permissões permanecem separados por empresa e usuário. Compartilhar o cadastro do aplicativo não compartilha contas nem dados entre clientes.

### Atualização e migração

Pare o servidor e faça uma cópia segura da pasta `data` antes de substituir os arquivos do programa. Preserve essa pasta e suas chaves. Na primeira inicialização, o cadastro antigo da empresa original é importado uma única vez para o cofre central `data/platform-oauth`; cadastros centrais existentes não são substituídos. A conta proprietária já existente passa a administrar os provedores.

Adicione os novos endereços de retorno no console de cada provedor antes de iniciar novas conexões. Os endereços antigos continuam aceitos pelo servidor para autorizações em andamento. Autorizações antigas mantêm o cadastro e as credenciais da empresa que as originou; novas autorizações usam o cadastro central. Para migrar uma conta antiga, reconecte-a e revise os recursos escolhidos. Mantenha os aplicativos antigos disponíveis enquanto houver autorizações dependentes deles.

Alterar client ID, segredo ou diretório Microsoft do aplicativo central exige renovar as autorizações vinculadas; o CRM bloqueia seu uso e pausa destinos de anúncios associados antes do próximo ciclo de envio. O cofre guarda segredos criptografados no servidor e não os devolve ao navegador. Instalações independentes continuam precisando da própria configuração central; este ZIP não cria uma infraestrutura SaaS compartilhada entre servidores.

## Novidades da versão 1.6 — teste interativo, IA contínua e conexões autorizadas

### Testar a conversa inteira da automação

Abra o fluxo e clique em **Testar**. O novo ambiente mantém uma sessão privada de conversa e executa o mesmo motor das automações, com o grafo que está no editor, inclusive alterações ainda não salvas. Troque mensagens, escolha alternativas, veja a etapa atual e consulte o registro dos blocos. Temporizadores acompanham o tempo real; o controle de avanço permite acelerar a espera no teste. Etiquetas, etapas, condições, mídias e respostas de integrações aparecem no diagnóstico da sessão.

Escolha **IA configurada** para usar o agente, o modelo, os arquivos e a credencial já cadastrados no CRM. Esse modo consome tokens/créditos do provedor e informa quando a chave ou o acesso estiverem ausentes. Não cria outra chave. No modo **IA roteirizada**, você fornece as respostas e o resultado do agente para reproduzir caminhos de forma determinística; a tela identifica essa simulação.

As mensagens do teste não vão ao WhatsApp, os leads comerciais não são alterados e ações externas ficam simuladas. Um bloco HTTP permite testar respostas de sucesso ou falha sem chamar o destino. Ferramentas da IA validam seus argumentos em modo de prévia e não reservam horários nem registram compras reais. Para homologar um serviço externo, use também o teste da conexão correspondente e uma conta de teste autorizada no provedor.

A sessão é isolada por usuário e empresa, tem limites de entrada e expira em duas horas. Ao revogar os acessos do responsável, chamadas futuras e resultados atrasados são interrompidos. Fechar/reiniciar o teste libera a sessão. **Prévia dos caminhos** conserva a visualização resumida da versão anterior como opção secundária.

### O agente permanece no atendimento

Um bloco de IA passa a manter a conversa entre as mensagens do cliente. Uma resposta comum, inclusive quando não faz uma pergunta, não faz o fluxo avançar.

Em **Agentes de IA → Comportamento**, configure **Condição de sucesso** e **Condição de perda**. Exemplos: dados necessários confirmados e qualificação concluída; ou cliente declara que o serviço não atende à necessidade. O agente só pode finalizar por um resultado configurado, com justificativa. Sem esses critérios, continua atendendo até transferência ou saída explícita. Um agradecimento isolado não equivale a uma venda.

Um pedido claro de falar com uma pessoa gera o aviso de transferência e transfere para atendimento humano imediatamente, liberando a saída conectada do bloco de IA, inclusive durante uma resposta em geração ou uma janela de espera. Negação, citação e perguntas hipotéticas não são tratadas como pedido direto por simples correspondência de uma palavra.

Após a conclusão, uma condição do fluxo pode consultar **Resultado do agente de IA** (`success` ou `lost`) e a justificativa. Sucesso do atendimento não muda automaticamente o resultado comercial para Ganho: qualificar um contato ou marcar uma reunião não deve registrar uma compra. Acrescente explicitamente o bloco de movimentação de etapa quando a regra comercial justificar isso.

### Conectar contas em poucos passos

**Integrações** agora abre a central de conexões. O caminho normal é escolher **Google**, **Microsoft** ou **Meta**, selecionar o serviço, autorizar no provedor e escolher o recurso que entrará no CRM. Caixas de e-mail e agendas começam privadas; compartilhar com a equipe exige escolha explícita e continua respeitando as permissões de cada pessoa.

| Serviço | Autorização e uso no CRM |
| --- | --- |
| Gmail e Outlook/Microsoft 365 | A pessoa autoriza leitura e envio. O CRM recebe o histórico e envia mensagens pela API oficial da conta, sem pedir senha nem servidores IMAP/SMTP. |
| Google Agenda e calendários Microsoft | A pessoa escolhe a agenda. Compromissos podem ser consultados, criados, alterados e cancelados conforme as permissões do recurso. Convites e links Meet/Teams dependem dos recursos anunciados pela conta. |
| Meta Ads | A pessoa autoriza a conta e escolhe o conjunto de dados/pixel retornado pelo provedor. O destino é criado pausado; revise as regras e ative as conversões. |
| Google Ads | A autorização usa Data Manager. Com catálogo habilitado pelo administrador, selecione conta/ação; quando o catálogo não estiver disponível, informe os IDs da conta e da ação uma vez. Tokens não são pedidos ao cliente nesse caminho. |
| Ações da IA em agendas | Escolha uma agenda já conectada e crie as ferramentas de consulta e agendamento, depois libere-as no agente. |

Na versão 1.7, essa preparação fica centralizada em **Administração Follow Leadz**, conforme as instruções acima. A versão 1.6 usava um cadastro por empresa; as autorizações antigas permanecem compatíveis durante a migração.

Google, Microsoft e Meta podem exigir verificação do aplicativo, análise de permissões ou aprovação do administrador da conta. Acesso a e-mail do Gmail usa escopos restritos e pode exigir verificações adicionais para publicação. No Microsoft, políticas do tenant podem exigir consentimento administrativo. Essa preparação não pode ser substituída por um botão dentro do CRM. Depois de preparada, o usuário autoriza sua própria conta pelo provedor.

O CRM guarda e renova autorizações no servidor quando o provedor permite. Token expirado, permissão retirada ou alteração das credenciais do aplicativo pedem reconexão. Desconectar preserva o histórico local e remove o acesso no CRM; o provedor também permite revogar o aplicativo em sua página de permissões. Retirar o integrante da empresa bloqueia o uso das suas autorizações e pausa os destinos de conversão associados.

Gmail/Microsoft usam as APIs nativas nesta conexão; o caminho **Configuração avançada** continua oferecendo IMAP/SMTP e conectores para outros fornecedores. Aplicativos externos sem um conector nativo continuam dependendo de uma API/webhook ou de um integrador. Uma autorização Google não é enviada para URLs arbitrárias nem disponibilizada à IA como texto.

### A IA usa a agenda já conectada

Em **Ações e integrações**, use **Agenda conectada** para escolher o calendário e criar **Consultar horários** e/ou **Agendar reunião**. Não é necessário montar uma URL, corpo JSON ou cabeçalho de autenticação para essas duas ações. A consulta sincroniza o intervalo solicitado e devolve somente disponibilidade/horários ocupados, sem expor outros leads.

O agendamento valida início, fim e fuso, consulta conflitos, pede confirmação explícita em outra mensagem e vincula o compromisso ao lead. Responsável, permissões, agenda e contexto são revalidados antes da execução. A mesma operação mantém uma identidade estável para evitar duplicação; respostas incertas exigem revisão. Testes do agente e da automação simulam a ferramenta. Agendas locais arquivam o compromisso no CRM; agendas Google/Microsoft conectadas enviam a operação ao provedor.

### Percentuais e PDF no dashboard

O dashboard acrescenta gráficos de rosca para o **estoque atual por etapa** e a **origem dos leads recebidos no período**, com quantidades, percentuais e denominadores explícitos. As origens menores podem ser agrupadas em Outras. A distribuição do estoque não é apresentada como conversão histórica de uma coorte; cada gráfico explica sua base.

**Exportar PDF** baixa um documento com a marca oficial, período, filtros, KPIs, gráficos, funil, atendentes e origens. Tabelas extensas são paginadas; o arquivo informa seus limites. O servidor monta o PDF somente com os registros autorizados do usuário, usando fontes locais e sem enviar dados a um serviço de gráficos externo. A permissão de exportar é a mesma do CSV, que continua disponível.

### Revisão de segurança e confiabilidade

A revisão reforçou os controles existentes e usou referências OWASP de validação de entrada e exportação, além das recomendações dos provedores para OAuth:

- Retorno OAuth com estado de uso único, expiração, PKCE nos provedores compatíveis e vínculo à sessão, usuário e empresa. O retorno passa por uma página do próprio CRM para preservar os cookies SameSite Strict; códigos e tokens não são expostos ao editor de agentes.
- Autorizações e segredos cifrados, acessos revalidados e destino dos adaptadores nativos fixado no servidor. Saídas HTTP continuam exigindo HTTPS público, validação/pinagem de DNS e bloqueio de redirecionamentos.
- Limites de login por identidade e conexão, com teto agregado separado, reduzindo bloqueios coletivos de equipes atrás de um proxy. Cabeçalhos de IP fornecidos pelo cliente não são confiados automaticamente.
- Reforço da exportação CSV contra prefixos de fórmulas e do iCalendar contra quebra de propriedades; codificação dos participantes preserva nomes com caracteres especiais.
- Cabeçalhos de navegador com CSP, bloqueio de incorporação e formulários externos, restrições de recursos e HSTS apenas após validar a origem HTTPS configurada.
- Testes de isolamento de empresa, usuário, agenda, lead, simulação e revogação de permissões. Dependências verificadas por `npm audit` no fechamento da versão.

A revisão e os testes não equivalem a um pentest externo ou a uma garantia de ausência de falhas. O servidor continua sendo uma instalação local/piloto: publicação com domínio, proxy HTTPS, atualização de dependências, backup e homologação com contas de teste reais são responsabilidades da operação antes de ampliar o uso comercial.

Para atualizar, pare o servidor e preserve **`data` e `.env`** com backup. O iniciador instala também a dependência de PDF. Os novos testes usam transportes injetados e contas fictícias; não enviaram e-mails, conversões ou reuniões nas suas contas reais.

Referências de autorização e segurança: [OAuth para aplicativos web Google](https://developers.google.com/identity/protocols/oauth2/web-server), [fluxo de código Microsoft](https://learn.microsoft.com/en-us/entra/identity-platform/v2-oauth2-auth-code-flow), [boas práticas OAuth — RFC 9700](https://www.rfc-editor.org/rfc/rfc9700.html) e [orientações OWASP para CSV](https://owasp.org/www-community/attacks/CSV_Injection).

## Novidades da versão 1.5 — marca oficial e conversões de venda

### Identidade visual do Follow Leadz CRM

A interface usa os arquivos oficiais do [kit de identidade visual do CRM](https://drive.google.com/drive/folders/1AtpWIDSI1obL3zuoVVTGNBsAa5og1wPx), incluindo assinaturas em SVG, símbolo do produto, favicon e ícones de aplicativo. A tipografia de apoio é Noto Sans, servida localmente. Azul-marinho `#0C1738`, azul principal `#2463F4`, azul de apoio `#A6D8FF` e azul claro `#D7E9FF` seguem o manual específico do CRM.

Login, convites, caixa de entrada, Kanban, dashboards, agentes, automações, e-mails, agendas, tarefas, inteligência e administração compartilham padrões de campos, botões, foco, espaçamento e estados. Os ativos oficiais preservam o desenho do F, as proporções e as cores da marca.

### Vendas devolvidas às plataformas de tráfego

Abra **Tráfego e conversões** para configurar conexões da empresa com **Meta Ads**, **Google Ads** ou um **conector HTTPS**. As credenciais ficam cifradas no diretório de dados da empresa; não são incluídas no ZIP nem guardadas no navegador. Cada empresa pode cadastrar várias conexões, com destino, moeda e atribuição por primeiro ou último toque próprios.

Na Meta, informe o conjunto de dados/pixel e o token da API de Conversões. Esse conjunto precisa estar associado à conta de anúncios correta no Gerenciador de Eventos. O evento enviado é `Purchase`, com valor, moeda e identificador estável. O ID da conta de anúncios serve para identificar a configuração; a API recebe o evento pelo conjunto de dados, não por uma seleção arbitrária de conta.

A integração nativa da Meta cobre vendas offline com origem outra, chat, e-mail, telefone, loja física ou pagamento/renovação automática. **Chat/WhatsApp** identifica uma venda concluída por conversa; não configura a API especializada de anúncios Click-to-WhatsApp. Eventos `business_messaging`, de aplicativo ou de site que exijam contexto adicional precisam de um conector próprio. `system_generated` representa pagamento/renovação automática, e não o simples fato de o CRM emitir o evento. URLs completas da página de entrada não são enviadas no evento offline; os parâmetros de atribuição permanecem no CRM.

No Google, a integração nova usa **Data Manager API**, com a conta e ação de conversão, além da autorização OAuth. Habilite a API e as condições de importação/conversões otimizadas na sua conta. A conexão renova o access token usando client ID, client secret e refresh token fornecidos pelo responsável pela integração. O caminho antigo Google Ads API fica disponível para contas habilitadas; os requisitos e a disponibilidade desse caminho dependem do Google. O formulário documenta os campos de cada modo.

Use **Testar conexão** para verificar o acesso sem registrar uma venda. Depois configure as regras e a prévia, ative a conexão e habilite o envio automático. As regras são ordenadas: a primeira que corresponder escolhe um único destino. Podem combinar funil, canal, origem, número de WhatsApp/caixa de e-mail e UTMs. Sem uma regra, o roteamento automático só escolhe uma conexão quando a plataforma da origem tem um único destino elegível. Havendo várias contas compatíveis, a venda aguarda uma regra; nenhuma conta é escolhida por suposição.

O gatilho é o **resultado Ganho** do lead, registrado no card ou ao mover para uma etapa marcada como ganha. A etapa pode se chamar “Venda concluída”, “Convertido” ou outro nome: configure seu resultado como **Ganho** no editor de etapas. O valor registrado no lead acompanha a conversão, na moeda definida pela conexão. A fila é verificada automaticamente; os envios são processados em ciclos de aproximadamente trinta segundos enquanto o servidor está em execução.

Atribuição não depende apenas de UTMs. Preserve também os identificadores de clique/cookie fornecidos pela plataforma (`gclid`, `gbraid`, `wbraid`, `fbclid`, `fbc`, `fbp`) no formulário ou integrador de captura. Eles podem chegar no JSON ou nos parâmetros da página de entrada. UTMs escolhem regras/origens; sozinhas não garantem que a plataforma consiga reconhecer uma venda atribuída ao anúncio. O WhatsApp não entrega esses parâmetros automaticamente.

Se o mesmo toque trouxer identificadores Google conflitantes, o CRM aguarda revisão dos campos, em vez de escolher um clique arbitrariamente.

E-mail e telefone são normalizados e transformados em SHA-256 conforme o formato exigido pelo destino. Nome, endereço de e-mail e telefone em texto aberto não são enviados nos eventos desses adaptadores. No Google, configure o estado aplicável de uso de dados de clientes e personalização; os identificadores de cliente só são incluídos quando o uso de dados está autorizado. Não são inventados IP, cookies, IDs de anúncio ou cliques ausentes.

### Fila, confirmação e correções

O histórico informa fila, envio em andamento, aceitação, dados pendentes, falha, resultado incerto e cancelamento. **Aceita pela API** indica recebimento/processamento; a atribuição, elegibilidade e contabilização final são decididas pela plataforma. O Google Data Manager processa solicitações de forma assíncrona. Confira também seus diagnósticos e o Gerenciador de Eventos.

Vendas antigas e vendas registradas antes de habilitar a integração não são exportadas retroativamente. Cada lead/funil representa uma venda nesta versão: reabrir e ganhar novamente preserva o mesmo evento e não gera outra compra. Novas oportunidades recorrentes precisam de outro lead/funil; o CRM ainda não modela vários pedidos independentes dentro do mesmo lead. Alterar o valor depois de uma conversão aceita não envia ajuste financeiro, estorno ou nova compra automaticamente.

Se a venda ainda não foi tentada e faltava valor ou um identificador, completar os dados libera o envio automaticamente. Corrigir regras ou conexões de uma venda bloqueada permite uma nova tentativa explícita. O destino de um envio já tentado não pode ser trocado silenciosamente. Reabrir ou mover a venda antes de iniciar o envio cancela o item pendente.

A fila e os identificadores sobrevivem ao reinício. Limites de requisição conhecidos recebem espera progressiva; falhas ambíguas de rede e respostas sem confirmação ficam para revisão, sem repetição automática. Em **Tentar novamente**, confirme a revisão de um resultado incerto. O evento e o valor da tentativa original são preservados para não transformar uma falha em outra compra.

Conectores HTTPS recebem JSON com `event: "Purchase"`, `event_id`, `event_time`, `value`, `currency`, identificadores SHA-256, IDs internos do lead/funil e atribuição. Devem respeitar o cabeçalho `Idempotency-Key` e responder com uma confirmação como `{"success":true,"conversionId":"id-no-destino"}` somente após aceitar a conversão. No teste, recebem `{"operation":"validate","validate_only":true,"source":"follow_leadz_crm"}` e devem responder `{"validated":true}` sem registrar uma venda. Plataformas adicionais podem ser ligadas por esse contrato, usando um integrador que adapte sua API.

As novas permissões **Visualizar conversões de tráfego** e **Gerenciar conversões de tráfego** elevam o catálogo para **46 permissões**. Alterar conexões, regras, ativação e reenvios exige também **Gerenciar integrações**. Histórico, contagens e prévias respeitam separadamente o acesso aos leads. O proprietário protegido recebe os novos recursos na migração; a gestão decide quais outros usuários terão acesso.

Para atualizar, pare o servidor, faça backup e preserve **`data` e `.env`**. A migração mantém leads, eventos, funis e atribuição existentes. Configure e valide as contas reais antes de habilitar o envio automático. Os testes de desenvolvimento usam transportes injetados e dados fictícios; não registram conversões nas suas contas de anúncios.

Referências técnicas das conversões: [envio de eventos de vendas ao Google Ads pelo Data Manager](https://developers.google.com/data-manager/api/devguides/events/google-ads/offline/send-events), [events.ingest](https://developers.google.com/data-manager/api/reference/rest/v1/events/ingest), [migração das importações Google Ads](https://developers.google.com/google-ads/api/docs/conversions/upload-clicks) e [parâmetros de eventos da Meta](https://developers.facebook.com/docs/marketing-api/conversions-api/parameters/server-event/).

## Novidades da versão 1.4 — operação comercial completa

### Múltiplos funis e entrada por origem

Em **Pipeline comercial**, escolha o funil no seletor ou abra **Gerenciar funis** para criar áreas como B2B e B2C. Cada funil tem suas etapas e a indicação de etapa aberta, ganha ou perdida. A atualização migra os dados anteriores para o **Funil principal**, preservando IDs, histórico e etapas. A caixa de entrada pode continuar mostrando todos os funis e todos os números de WhatsApp juntos; o Kanban mostra o funil selecionado.

Em **Regras de entrada**, escolha o funil/etapa de destino e as condições de canal, número de WhatsApp, caixa de e-mail, origem e UTMs (`utm_source`, `utm_medium`, `utm_campaign`, `utm_content`, `utm_term`, `utm_id`), referência e página de entrada. As regras são verificadas em ordem de prioridade; a primeira que satisfaz todas as condições vence. Sem correspondência, o contato entra no funil padrão. A prévia permite conferir um exemplo antes de ativar a configuração.

As UTMs precisam chegar pelo formulário, página, URL de captura ou integrador; o WhatsApp não fornece os parâmetros do anúncio por conta própria. Uma primeira origem recebida com atraso pode classificar um lead ainda sem atendimento. Leads já trabalhados ou movimentados manualmente não são trocados silenciosamente de funil por novas UTMs. No card, edite nome/e-mail e mova o contato para outro funil quando necessário. A transferência preserva o histórico anterior e define o resultado conforme a etapa de destino. As métricas mantêm os eventos no funil em que ocorreram.

Os blocos **Mover no funil** das automações permitem escolher um destino explícito; as condições também podem verificar o funil atual. Sem destino explícito, uma etapa só pode ser aplicada ao funil atual do lead. Revise os fluxos ao começar a atender áreas com etapas diferentes.

### E-mails no histórico do lead

Abra **E-mails → Contas** para conectar uma ou mais caixas usando IMAP e SMTP. Os modelos Gmail, Microsoft 365 e personalizado ajudam a preencher os servidores. A conexão e a autenticação são verificadas antes de salvar, com TLS e credenciais cifradas. Valores protegidos ficam vazios na edição para preservá-los; mudar o servidor exige informar a credencial novamente. Caixas podem ser privadas ou compartilhadas dentro da empresa.

A integração funciona com provedores que disponibilizem esses protocolos e a autenticação permitida pela conta. Gmail/Workspace podem exigir senha de aplicativo; contas Microsoft e outros serviços podem exigir OAuth2. O formulário aceita access tokens OAuth2, mas não inclui uma autorização e renovação OAuth universal: tokens expirados precisam ser atualizados ou gerenciados pelo integrador responsável. As políticas do provedor precisam permitir IMAP/SMTP.

O histórico é sincronizado progressivamente, sem executar a IA sobre e-mails recebidos. A primeira leitura traz até cem mensagens recentes por pasta; a sincronização automática busca as novas mensagens em lotes. Para continuar trazendo mensagens mais antigas, use **Sincronizar** novamente. Mensagens acima de quinze MB ficam com um registro de tamanho excedido, sem importar o corpo completo. Anexos recebidos são limitados a vinte itens e dez MB por mensagem; conteúdo não importado continua disponível no provedor. Endereços conhecidos são ligados por correspondência exata ao e-mail do lead. Endereços ambíguos permanecem para revisão. Mensagens sem vínculo podem ser associadas a um contato ou usar **Criar lead deste e-mail**, com destino automático por regra ou funil escolhido. A criação automática de leads desconhecidos fica desligada por padrão, evitando cadastrar newsletters e fornecedores como oportunidades.

No card do lead, abra a seção de e-mails para ler conversas e anexos ou enviar uma mensagem pela caixa escolhida. O editor permite até cinco anexos, com dez MB no total. A confirmação de envio informa a aceitação pelo servidor SMTP; não garante entrada na caixa de destino. Entregas sem confirmação ficam sinalizadas e não são repetidas automaticamente. Desconectar uma caixa remove suas credenciais e preserva o histórico no CRM. O histórico IMAP é organizado separadamente das mensagens WhatsApp.

### Tarefas, pendências e gestão da equipe

Em **Tarefas**, crie atividades com responsável, prazo, prioridade, andamento e lead opcional. Pessoas liberadas podem gerenciar suas tarefas; gestores com as permissões correspondentes consultam e distribuem as atividades da equipe. Prazos próximos e vencidos geram alertas internos persistentes, visíveis no painel e no sino. Concluir, cancelar ou reagendar uma tarefa resolve os alertas antigos dessa versão do prazo.

As sugestões são contextuais: qualificar uma entrada, responder um contato, acompanhar uma proposta, preparar uma reunião ou fazer seu acompanhamento. Aceitar uma sugestão transforma-a em uma tarefa com responsável e prazo; ela não gera várias cópias ao recarregar a tela. As tarefas e reuniões do contato também ficam acessíveis no card.

### Agendas, reuniões e conectores

Abra **Agendas e reuniões** para consultar mês, semana ou lista, criar agendas locais e marcar compromissos com fuso, participantes, link e lead. O CRM verifica conflitos na agenda escolhida. Importação e exportação `.ics` permitem trocar eventos com outros calendários. A importação informa os eventos ignorados; recorrências não expandidas precisam ser fornecidas como ocorrências pelo conector.

Para sincronizar com uma agenda externa, escolha uma **conexão por API/conector** e configure endpoints HTTPS de consulta, criação, atualização e cancelamento, além dos cabeçalhos de autenticação. Google Agenda, Outlook, Cal.com e outros fornecedores podem ser ligados por Make, n8n, Zapier ou um backend que adapte suas APIs. A autorização OAuth e a renovação dos tokens do fornecedor ficam a cargo desse conector. O CRM não cria uma hospedagem ou uma autorização universal ao preencher o endereço. Ao mudar o domínio de um endpoint, reinforme os cabeçalhos protegidos que devem ser mantidos ou remova-os explicitamente; valores vazios ou mascarados só preservam credenciais dentro da origem já configurada.

O endpoint de consulta recebe GET com `from`, `to` e `calendarId` e deve responder `{"events":[...]}`. Cada evento usa um `id` externo, `title`, `start`, `end`, `timezone`, a lista `attendees` (por exemplo `[{"name":"Cliente","email":"cliente@exemplo.com"}]`) e, quando existir, `meetingUrl`. Datas de início e fim devem ser ISO 8601 com offset ou UTC. Operações de escrita recebem POST com `operation` (`create`, `update` ou `cancel`), `calendarId`, `event`, `externalId`, `recordingRequested` e `transcriptionRequested`. Uma confirmação de criação pode ser `{"success":true,"event":{"id":"id-no-provedor","meetingUrl":"https://..."}}`. O conector deve realizar a operação antes de confirmar e respeitar o `Idempotency-Key` recebido. HTTP 202, falhas de transporte e respostas ambíguas ficam pendentes de confirmação, sem repetição automática.

Agendas conectadas podem sincronizar automaticamente ou ser atualizadas pelo botão de sincronização. Os eventos importados só são associados automaticamente a um lead quando o e-mail do participante corresponde de forma única. Caso contrário, vincule o contato no formulário da reunião. Solicitar gravação/transcrição no evento envia essa intenção ao conector: ele precisa implementar o recurso no provedor. Agendas locais apenas arquivam os participantes; não enviam convites por e-mail nem criam uma sala de chamada. Em agendas externas, convites e geração do link dependem da implementação do conector/provedor.

### Entrar e transcrever reuniões

**Entrar** abre o link do provedor. **Entrar e transcrever** prepara a captura no CRM. Abra a chamada, volte ao CRM e autorize o compartilhamento do áudio da aba; opcionalmente inclua o microfone para registrar sua própria voz. A disponibilidade do áudio compartilhado depende do navegador e do sistema; Chrome/Edge em HTTPS ou localhost são os caminhos previstos. Mantenha a aba do CRM aberta até finalizar. A captura local encerra automaticamente ao atingir três horas; para continuar depois desse limite, inicie outra sessão.

Depois da autorização, o CRM envia trechos de áudio WAV independentes de trinta segundos e arquiva o texto reconhecido automaticamente na reunião e no lead. O vídeo não é enviado. É necessário ter **OpenAI ou Gemini configurado em Conexões de IA** e a permissão de transcrever. O serviço usa créditos desse provedor. Claude não oferece o endpoint de transcrição usado nesta versão. Os participantes não recebem nomes inventados; rótulos de falantes só aparecem se vierem no texto do provedor.

Trechos sem confirmação ficam disponíveis para tentar novamente explicitamente ou baixar antes de descartar. Repetir o mesmo trecho confirmado não faz outra chamada ao provedor. Se só a finalização falhar, **Tentar finalizar novamente** repete apenas a atualização do registro. Também é possível enviar um áudio de até dez MB pelo encontro. O servidor guarda a transcrição; o áudio da captura não é arquivado permanentemente. Trechos ainda pendentes ficam somente na memória dessa aba e deixam de estar disponíveis se ela for fechada ou recarregada; baixe os áudios que precisem de revisão antes de sair.

Para recebimento automático da transcrição nativa do provedor, configure o endereço exibido em **Conexões de agenda** no seu integrador. O CRM precisa estar acessível por um domínio HTTPS. Um exemplo de callback é:

```json
{
  "calendarId": "id-da-agenda-no-crm",
  "externalId": "id-do-evento-no-provedor",
  "idempotencyKey": "reuniao-001",
  "transcript": {
    "provider": "Meu conector de reuniões",
    "text": "Texto reconhecido pelo provedor..."
  }
}
```

Também pode ser usado o `eventId` do CRM. O evento precisa estar previamente cadastrado/sincronizado: o token de entrada não permite escolher arbitrariamente outro lead. Reentregas não duplicam a transcrição. Vincular ou corrigir o lead da reunião também atualiza o vínculo de suas transcrições, mantendo IDs, trechos e autoria. A ativação da transcrição nativa de Zoom, Meet, Teams ou outra plataforma depende dos recursos e da configuração do provedor/conector; abrir um link sozinho não concede essas permissões.

### Inteligência da empresa para campanhas e agentes

Em **Inteligência da empresa**, reúna nome, logo, descrição, site, serviços/produtos, formas de faturamento, objetivos de prospecção, perfil ideal de cliente, diferenciais, objeções, tom e orientações. Acrescente documentos por seleção, arraste ou colagem. São permitidos até vinte arquivos de oito MB; documentos PDF com texto, DOCX, TXT, MD, CSV, JSON e HTML têm seu texto extraído. Imagens são preservadas como material; logos aceitam PNG, JPEG e WebP.

A opção de disponibilizar a inteligência aos agentes é controlada pela empresa. Esse conteúdo vira referência corporativa, sem substituir as regras específicas de comportamento e transferência do agente. Orientações e limites têm prioridade dentro do orçamento de contexto; documentos integrais continuam armazenados, mesmo que apenas trechos sejam usados em uma resposta. A seção organiza a base da prospecção e das campanhas; não publica anúncios nem conecta contas de mídia automaticamente.

### Permissões e atualização

A versão passa a ter **44 permissões**. E-mails, agendas da equipe, transcrição, tarefas e inteligência têm controles próprios. O proprietário protegido recebe as novas capacidades na migração. Os demais membros preservam as permissões já concedidas; a gestão precisa liberar os novos recursos, inclusive para usuários cuja função é Administrador. Contas de trabalho permanecem isoladas. Dados vinculados a leads respeitam o acesso ao contato, e as credenciais de conectores não aparecem para leitores comuns.

As contagens e resultados comerciais incluem os leads dos funis escolhidos. Os tempos de resposta/mensagens do dashboard continuam usando o histórico de WhatsApp e de simulação; e-mails ainda não compõem essas medidas. O histórico completo de e-mail fica no próprio lead.

Atualize preservando **`data` e `.env`**, com o servidor parado. O iniciador instala as novas dependências IMAP/MIME. Os conectores, caixas reais e o provedor de transcrição precisam ser configurados na sua instalação; os testes de desenvolvimento usam serviços injetados e não enviam e-mails, criam reuniões nem consomem seus créditos reais.

## Novidades da versão 1.3 — IA, agendas e construtor

Em **Agentes de IA → Comportamento**, configure o tempo de espera entre **0 e 120 segundos**. O padrão é oito segundos. A contagem recomeça a cada nova mensagem do cliente: a IA reúne as mensagens e os anexos recebidos durante essa pausa e só então prepara a resposta. Zero inicia imediatamente. O tempo de processamento do provedor se soma à espera configurada.

O agrupamento é separado por conversa e número de WhatsApp. As janelas de espera ficam no banco e sobrevivem ao reinício. Uma nova mensagem invalida uma resposta que ainda esteja sendo gerada, evitando enviar uma resposta baseada em um trecho incompleto. Pausar o agente, assumir o atendimento humano ou o contato pedir saída interrompe o envio automático. Se o aplicativo parar durante uma ação ou envio já iniciado, o atendimento vai para revisão humana, sem repetir automaticamente a operação.

A **mensagem antes da transferência** é obrigatória e editável no agente. O sistema envia esse texto antes de passar o atendimento à equipe, inclusive quando a transferência ocorre dentro de um fluxo, por indisponibilidade da IA ou por um arquivo que não pôde ser analisado. Blocos explícitos de transferência também enviam um aviso e permitem um texto próprio. Se o WhatsApp não confirmar o envio, o contato continua encaminhado para a equipe e o painel registra o aviso que precisa de revisão.

### Agendas e ferramentas diretamente no agente

Abra **Agentes de IA → Ações e integrações** para criar ações de **Consultar horários**, **Agendar reunião** ou conectar outra ferramenta. Você configura o endereço HTTPS, autenticação, campos permitidos e o formato JSON da requisição/resposta; depois escolhe quais ações cada agente pode executar. A IA usa os parâmetros autorizados, lê a resposta da integração e continua a conversa. OpenAI, Claude e Gemini usam suas ferramentas nativas para essa comunicação.

A conexão é independente do fornecedor. Uma agenda com API pode receber a requisição diretamente; Google Agenda, Outlook, Cal.com e outros serviços também podem ser conectados por um webhook de **Make, n8n, Zapier ou um backend próprio**. Cada serviço tem sua própria autenticação e API. O CRM não inclui uma autorização OAuth universal: quando a agenda exige OAuth e renovação de tokens, o conector deve manter essa autorização. Agendas sem API nem conector precisam de um intermediário que ofereça essa capacidade.

As ações aceitam GET e POST para endpoints HTTPS públicos. A URL e os cabeçalhos são definidos pela empresa, sem permitir que o modelo escolha outro destino. Campos de texto, número e sim/não podem ser obrigatórios; os dados são validados antes do envio. Cabeçalhos sensíveis ficam cifrados na pasta da empresa e aparecem mascarados na interface. Vincular novas ações, ativar um agente com ferramentas externas e editar integrações exigem a permissão **Gerenciar integrações**, além do acesso à gestão da IA.

Para montar um agendamento com seu conector:

1. Crie uma ação de consulta que receba a data e o fuso e devolva os horários disponíveis em JSON. O conector deve consultar a disponibilidade real na agenda.
2. Crie a ação de agendamento. O modelo inicial usa `name`, `email`, `start`, `end` e `timezone`; início e fim devem ser datas ISO 8601 com offset e o fuso deve ser IANA, como `America/Sao_Paulo`. Adapte o corpo JSON ao seu serviço. O conector deve conferir conflitos novamente ao criar o evento.
3. O modelo de agendamento espera uma confirmação real como `{"success":true,"bookingId":"id-do-evento"}`. Nos campos avançados, adapte o caminho dos dados, da confirmação e do identificador para a resposta da sua API. Um webhook que só acusa recebimento não deve ser tratado como reunião marcada. HTTP 202 ou uma resposta ambígua fica sem confirmação e exige revisão.
4. Habilite as ações no agente. Por padrão, uma alteração pede confirmação explícita ao cliente em uma nova mensagem. A mesma operação confirmada é reconhecida por 24 horas para evitar reuniões duplicadas; operações sem confirmação não são repetidas automaticamente. O cabeçalho `Idempotency-Key` também é enviado ao destino. Para operações que precisem repetir argumentos idênticos de propósito, inclua um identificador único entre os campos da ação.

O corpo JSON personalizado pode usar `{{args.campo}}`, `{{lead.id}}`, `{{lead.name}}`, `{{lead.email}}`, `{{lead.address}}`, `{{context.account}}` e `{{context.channelId}}` dentro de strings. Uma variável que ocupa o valor inteiro mantém seu tipo original. Sem corpo personalizado, o POST envia um objeto com `arguments`, `lead` e `context`. No GET, os campos viram parâmetros de consulta.

**Testar agente** e a prévia de uma ação sempre simulam as ferramentas externas; não consultam a agenda nem criam compromissos reais. O teste da IA continua consumindo tokens do provedor. As credenciais e o endpoint da agenda precisam ser cadastrados na sua instalação para usar ações em conversas reais.

### IA dentro de fluxos e construção por arraste

As configurações de tempo e transferência também valem para o agente usado em um bloco de IA. Quando o agente precisa de dados, da escolha de um horário ou de confirmação para uma ação, o fluxo pode aguardar a próxima mensagem no mesmo bloco, mantendo o agente selecionado. Depois ele avança para a próxima etapa ou transfere à equipe.

Os blocos HTTP existentes continuam disponíveis para integrações determinísticas: enviam uma requisição e seguem a saída de sucesso ou falha. Eles não transformam o retorno da API em uma conversa da IA por conta própria; para consultar horários e decidir com o retorno, use as ações do agente.

No construtor, arraste a saída de um bloco para conectar a outro. Soltar a conexão em uma área vazia abre o seletor de blocos; escolher uma opção cria e conecta a próxima etapa no local. Clique na saída e depois na entrada também continua funcionando. Você pode mover o bloco por suas áreas não interativas, preservando o uso dos campos, botões e conectores. Escape cancela a conexão; desfazer restaura a operação anterior. Os caminhos de condição, alternativas de resposta e falha HTTP mantêm suas saídas próprias.

## Novidades da versão 1.2 — equipe e convites

- **Equipe e permissões** reúne integrantes, convites e configuração de envio de e-mail.
- Nome, e-mail e função obrigatórios: Atendente, SDR, Comercial, Closer, Administrador, Gerente ou Regional. A função sugere um perfil; os checkboxes definem o acesso efetivo.
- 31 permissões para leitura, edição, envio de mensagens, funis, etiquetas, automações, campanhas, IA, WhatsApp, dashboards, tráfego, equipe e configurações. Cada empresa mantém seus próprios acessos.
- Escopos separados para leads atribuídos à própria pessoa, leads sem responsável e todos os leads da empresa. Os relatórios pessoais e os indicadores da equipe também têm liberação distinta. O título Regional é uma função; esta versão não cadastra territórios geográficos.
- Convite pessoal enviado por SMTP, com prazo de 48 horas e uso único. O destinatário cria a própria senha. Uma pessoa que já tem conta confirma sua senha atual; o convite não redefine essa identidade.
- Reenvio invalida o link anterior. Revogação e alterações de permissões valem no servidor imediatamente; o painel verifica mudanças de acesso periodicamente e descarta dados em tela quando uma permissão é retirada.

### Como convidar a equipe

1. Entre com o usuário responsável e abra **Equipe e permissões → Envio de convites**.
2. Cadastre servidor SMTP, porta, usuário, senha de aplicativo, nome e e-mail do remetente. Use TLS implícito na porta 465 ou STARTTLS na porta indicada pelo seu provedor (normalmente 587). O CRM testa a conexão antes de salvar; credenciais ficam cifradas na pasta da empresa e nunca voltam em texto para o navegador. É possível testar a conexão e enviar uma mensagem de teste ao próprio e-mail conectado.
3. Informe o **domínio público HTTPS do CRM**, por exemplo `https://crm.suaempresa.com.br`. Ele precisa encaminhar para a instalação em `127.0.0.1:3000` por um proxy HTTPS. Preserve o cabeçalho `Host` com o domínio configurado e permita os eventos SSE. O campo não cria hospedagem, DNS nem túnel. Um link localhost não funciona no computador da pessoa convidada; por isso o envio de convites exige o domínio público.
4. Clique em **Convidar pessoa**, preencha nome/e-mail/função, revise os checkboxes e envie. Somente acessos que o responsável possui podem ser concedidos. A conta só ganha acesso à empresa depois do aceite.
5. Acompanhe o status na aba **Convites**. “Enviado” significa que o servidor SMTP aceitou o destinatário; a entrega na caixa de entrada depende do provedor. Uma falha fica visível e permite reenvio. Nenhum e-mail é disparado apenas ao instalar o aplicativo.

Em **Pessoas**, revise acessos, personalize permissões ou desative a participação da pessoa nesta empresa. A identidade pode continuar participando de outras empresas. O proprietário protegido evita perda do último acesso de gestão. Não há acesso administrativo à senha pessoal de outros usuários.

Os links de convite mantêm o token no fragmento da URL, retirado da barra ao abrir. O banco guarda apenas seu hash. A aceitação é atômica e revalida os acessos de quem convidou. O administrador nunca escolhe a senha do destinatário. O ZIP não inclui configurações SMTP, contas de teste, senhas nem dados de clientes. Ao mover ou fazer backup da instalação, preserve a pasta `data` completa: as chaves locais são necessárias para abrir as credenciais cifradas. Configurações de webhooks de saída ficam ocultas para pessoas sem a permissão de gerenciar integrações; editar outros blocos preserva essas configurações.

## Novidades da versão 1.1

- Várias empresas/contas de trabalho, com dados isolados, e vários usuários autenticados no mesmo navegador.
- Vários números de WhatsApp conectados simultaneamente por empresa. O painel de leads e o funil comercial continuam únicos dentro da empresa.
- Escolha explícita do número de saída no chat; histórico identifica o canal e o atendente. Agendamentos e fluxos ficam vinculados ao número de origem.
- Dashboard com período, filtros por número e atendente, leads por dia, primeira/média de resposta humana, funil, avanços, perdas reais, atendimentos pendentes e desempenho da equipe.
- UTMs em campos próprios: primeiro e último toque e histórico, com captura por URL de integração ou edição no contato.
- Login, múltiplos agentes de IA, conhecimento por arquivos e o construtor visual de 11 tipos de blocos da versão anterior foram preservados.

## Contas de trabalho e usuários conectados

Clique no nome da empresa no topo da barra lateral ou em **Contas e usuários** para criar outra empresa, selecionar uma empresa acessível, gerenciar sua equipe ou os seus números. A empresa inicial **Minha empresa** usa os bancos e a sessão já existentes. As novas empresas ficam em `data/workspaces/<id>` e não compartilham leads, funis, fluxos, arquivos, chaves de IA ou números. As credenciais antigas do `.env` são aceitas somente na empresa inicial; novas empresas cadastram suas próprias chaves pela interface.

No avatar superior, abra **Usuários** para conectar outra identidade com e-mail e senha. A senha só é usada na autenticação. Depois, é possível alternar entre as identidades já conectadas sem digitá-la novamente enquanto as sessões estiverem válidas. Cada usuário conserva sua empresa selecionada. **Sair** desconecta somente a identidade atual; as outras aparecem na tela de login. **Sair de todas** remove todas as identidades conectadas neste navegador.

As funções oferecem uma seleção inicial de permissões, que pode ser personalizada. O servidor consulta os acessos atuais em cada operação. Atendentes veem seus leads e, se liberado, os leads sem responsável; visualizar toda a empresa e comparar métricas da equipe exige permissões separadas. Para medir o desempenho corretamente, cada pessoa precisa entrar com seu próprio usuário; compartilhar o login do administrador impede distinguir as pessoas.

Trocar de empresa ou usuário recarrega o painel. Abas antigas com uma identidade ou empresa desatualizada não conseguem gravar dados no contexto novo. Sessões, filas, eventos e histórico são isolados por empresa.

## Vários números de WhatsApp

Em **Contas e usuários → WhatsApp**, cadastre um nome para cada número, gere seu QR e vincule o aparelho. Cada número possui sessão e QR independentes. A sessão da versão anterior é preservada no canal **WhatsApp principal**. Você pode renomear, definir um padrão, pausar/reconectar ou arquivar canais. Arquivar não apaga os leads e as mensagens.

Todos os leads de WhatsApp da empresa podem aparecer juntos no Inbox; no Pipeline comercial, escolha qual funil deseja consultar. O mesmo telefone é unificado; identificadores locais do WhatsApp, quando ainda não associados a um telefone, permanecem vinculados ao canal correto para evitar misturar pessoas diferentes.

Dentro da conversa, use **Responder usando** para escolher o número de saída. A primeira seleção acompanha o canal da mensagem recebida; a seleção explícita é preservada mesmo se o canal cair. Um canal offline bloqueia o envio e nunca é substituído silenciosamente por outro. Quando o WhatsApp ainda não forneceu o telefone de um contato e só há um identificador local, pode ser necessário usar o número de origem até sincronizar a correspondência.

O padrão escolhido na central controla novos envios sem um canal previamente definido; ele não filtra nem separa o funil. Fluxos iniciados por uma mensagem respondem pelo número que recebeu aquela mensagem, inclusive após temporizadores e mudanças no padrão. Agendamentos, campanhas e roteiros preservam a conta de saída à qual foram vinculados. A transferência humana e os pedidos de saída interrompem as automações do contato.

## Dashboard e definições

Abra **Dashboard** para escolher o período e filtrar por número e atendente. Datas são exibidas no fuso de Brasília; datas de início/fim sem horário incluem os dois dias. São apresentados:

- Leads recebidos e série diária; ganhos, perdas e contatos ainda abertos.
- Primeira resposta humana, média das respostas por turno de conversa, amostras, mediana e percentil 90 quando disponíveis.
- Estoque atual em cada etapa separado dos avanços observados e das conversões no período. Um lead ainda aberto não é contado como perdido.
- Desempenho por usuário identificado: mensagens humanas, conversas, respostas, ganhos e tempo em atendimento registrado.
- Origem/mídia/campanha por primeiro ou último toque, detalhes por lead e exportação CSV dos dados filtrados.

Os tempos são segundos corridos entre mensagens recebidas ao vivo e respostas humanas registradas pelo CRM. Respostas de IA, automações e mensagens enviadas externamente pelo celular não ganham autoria humana por suposição. A duração de atendimento soma sessões registradas e pode incluir pausas; ela não mede duração de chamada nem tempo de fala. O resultado de ganho/perda e o responsável podem ser atualizados no contato.

A instrumentação começa nesta atualização. Datas antigas podem usar o primeiro histórico disponível, identificado como estimativa; não são inventados eventos antigos de etapa, atribuição ou atendimento. As simulações ficam fora do dashboard normal. O histórico de origem dos leads não informa visitas, cliques, investimento, CPC ou ROAS por conta própria.

## Captura de origem e UTMs

Em **Contas e usuários → UTMs e origem**, copie a URL de captura da empresa e o exemplo de JSON. Sua landing page, formulário, Make, Zapier ou backend deve enviar telefone, nome e os parâmetros disponíveis: `utm_source`, `utm_medium`, `utm_campaign`, `utm_content`, `utm_term`, `gclid`, `fbclid`, URL da página (`landing_url`), referência (`referrer`) e um `eventId` único.

O CRM cria ou atualiza o lead sem fabricar uma mensagem de WhatsApp. A primeira origem permanece no primeiro toque; novas interações atualizam o último toque e mantêm o histórico. Reentregas com o mesmo evento não duplicam o toque. Também é possível consultar/editar esses campos na conversa. UTMs são dados estruturados; etiquetas continuam opcionais para segmentação e não substituem a origem.

O WhatsApp Web não fornece automaticamente as UTMs do anúncio ou da página de origem. Para capturá-las, a integração precisa enviá-las antes de redirecionar ao WhatsApp, ou junto aos dados do formulário/webhook. A integração não foi conectada à sua landing page específica porque o projeto não contém essa página.

As URLs de captura e de webhooks são próprias de cada empresa e usam tokens revogáveis. A captura pode receber JSON de formulários por CORS e não usa cookies de login; a credencial autoriza apenas o recebimento de leads, não a leitura do CRM. Mantenha o token no backend/integrador sempre que possível. Para chamadas externas, configure um domínio HTTPS/túnel encaminhado para esta instalação local. Preencher a URL pública no painel não cria hospedagem ou túnel automaticamente.

## Preservar uma instalação anterior para a migração

Feche a instância anterior conforme a janela de corte e preserve sua pasta `data`, configuração e chaves sob custódia. Prepare o inventário a partir de uma cópia isolada. O roteiro define as verificações de contagem, integridade e continuidade que antecedem a alteração do escritor de uma instalação existente. [Plano de migração integrada](.planning/phases/04-migracao/04-75-PLAN.md)

O comando `npm start` abre a prévia sintética em um armazenamento separado. A publicação do CRM migrado segue o procedimento da VPS e os aceites do plano de migração. [Hospedagem](ops/vps.md)

### Se a conexão estiver ativa e o histórico ficar vazio

O piloto anterior desativava o histórico. O WhatsApp pode só enviar os lotes iniciais ao vincular o dispositivo novamente.

1. No celular, em **Aparelhos conectados**, desvincule apenas a sessão usada pelo CRM, se ela ainda aparecer.
2. No painel local, abra **Conectar WhatsApp**. Quando estiver desconectado, clique em **Novo pareamento**. Se o painel não encontrar uma sessão salva, clique em **Gerar QR do WhatsApp**.
3. Escaneie o QR com o **mesmo número**. Mantenha o celular online enquanto o histórico sincroniza.

**Novo pareamento** renomeia somente a pasta da sessão salva para `whatsapp-session-anterior-…` e inicia uma sessão limpa. O banco `data/inbox.sqlite` e suas etiquetas são preservados. A pasta anterior contém credenciais locais e deve permanecer privada. Se o QR ainda não aparecer, anote o **código da conexão** exibido no painel, quando houver.

Na primeira instalação, basta abrir o aplicativo e conectar por QR. A versão 0.3.2 usa o perfil Web para evitar o erro 428 antes do QR com o perfil Desktop. O pedido de sincronização continua habilitado. O volume importado depende do que o WhatsApp entrega à sessão Web. A rede precisa resolver `web.whatsapp.com` e permitir WebSockets seguros.

## Operar

- Na **Caixa de entrada**, abra uma conversa para ler, responder, mudar a etapa ou etiquetar. Use **Ver mensagens anteriores** para carregar mais páginas do histórico disponível localmente.
- Abra **Pipeline comercial** para arrastar os cartões entre etapas. A busca e o filtro de etiqueta funcionam nas duas telas.
- Para testar com uma conversa real, mande um texto de outro número e responda pelo CRM. O retorno deve aparecer automaticamente na conversa. Textos enviados no celular também entram quando o WhatsApp os repassa à sessão vinculada.
- Para simular, selecione **Ambiente de teste** no filtro **Canal**. Os registros simulados são separados e não enviam mensagens ao WhatsApp.
- O histórico importado usa a data original e não executa regras retroativamente. Repetições do mesmo evento não criam mensagens extras. Os identificadores do mesmo contato são unificados quando o WhatsApp fornece a correspondência.
- As tags do CRM ficam no CRM. As etiquetas nativas usam a seção **Etiquetas do WhatsApp Business**.

## Editar o funil

Abra **Pipeline comercial → Editar etapas**. As etapas padrão aparecem na primeira instalação. Renomeie uma etapa, use **Adicionar etapa** para criar uma coluna ou use **↑/↓** para mudar a ordem. Ao salvar, as conversas mantêm a etapa original mesmo que ela seja renomeada ou movida.

## Respostas salvas e agendamento

- No campo de resposta, escolha **Foto ou vídeo**, **Áudio** ou **Arquivo** e clique em **Anexar**. **Gravar áudio** usa o microfone do navegador e prepara uma nota de voz no próprio chat.
- Envie uma foto JPG ou PNG ou um vídeo MP4 como mídia. **Arquivo** aceita qualquer extensão e envia como documento, inclusive formatos de imagem ou vídeo fora da opção de mídia. Selecione vários arquivos de uma vez ou clique novamente em **Anexar** para acrescentar itens. A fila permite conferir e remover itens. O CRM envia até 20 anexos em sequência, com até 24 MB por arquivo. Para notas de voz, o limite é de 8 MB e 5 minutos.
- A legenda acompanha o primeiro item que aceita texto. Se um envio falhar, os anexos já confirmados saem da fila e os demais ficam disponíveis para revisão. Confira o histórico antes de reenviar um item sem confirmação.
- Para salvar um modelo ou criar um agendamento, use texto ou deixe apenas um anexo na fila.
- Use **Salvar mensagem** para guardar o que estiver no campo de resposta. **Mensagens salvas** permite selecionar o modelo ou cadastrar um novo. Fotos, vídeos e documentos aceitam legenda editável. Notas de voz são enviadas como áudio.
- Use **Agendar** para programar texto ou o anexo selecionado. Escolha a data e a hora no fuso do computador. Conecte o WhatsApp para vincular o agendamento à conta.
- Mantenha o servidor do CRM aberto e conectado no horário desejado. Se ele estiver fechado ou offline, o agendamento vencido aguarda a volta da mesma conta. O navegador pode ser fechado. Agendamentos pendentes podem ser cancelados nessa mesma janela.
- Se o servidor parar durante um envio ou o WhatsApp não confirmar a operação, a fila marca o item como **Envio sem confirmação**. Confira a conversa antes de tentar novamente.
- O instalador do CRM tenta instalar o conversor de áudio junto com as dependências. Se a conversão estiver indisponível, use um arquivo **Ogg Opus mono** ou instale o FFmpeg e configure `FFMPEG_PATH` no arquivo `.env` se o executável estiver fora do PATH. Os áudios salvos ficam no banco local.

## Etiquetas nativas e roteiros

- **Funil WhatsApp** mostra uma coluna para cada etiqueta nativa recebida. Contatos com várias etiquetas aparecem em mais de uma coluna. Para marcar ou desmarcar, abra o contato e use **Etiquetas do WhatsApp Business**. As tags locais continuam na seção do CRM.
- Na primeira conexão após atualizar, o CRM solicita novamente o estado das etiquetas para trazer o que já existia na conta vinculada. O vínculo atual e os dados locais são preservados. A conta precisa estar conectada para aplicar ou remover etiquetas. O retorno no aparelho principal depende da sincronização do WhatsApp Business e deve ser conferido no celular.
- No chat, abra **Mensagens salvas → Roteiros de mensagens**. Crie de 2 a 20 passos, com texto próprio ou uma mensagem salva, inclusive com anexo. Defina a ordem e os intervalos. O primeiro passo entra na fila assim que você inicia o roteiro no contato.
- Acompanhe ou cancele em **Agendar**. Se a conta desconectar, a fila aguarda a mesma conta voltar. O intervalo começa a contar após o envio anterior. Um passo sem confirmação bloqueia os seguintes para você conferir a conversa.

## Agentes e conexões de IA

1. Abra **Agentes de IA → Conexões de IA** e selecione OpenAI, Claude ou Gemini.
2. Cole seu token. Após uma breve pausa, o CRM consulta o catálogo e executa um pedido curto de geração. O teste pode consumir uma pequena quantidade de tokens do provedor. A chave só substitui a anterior após validação bem-sucedida. Erros de token, permissão, modelo, cota/saldo e rede são exibidos na interface.
3. Crie um agente, dê nome e especialidade, defina identidade, conhecimento e comportamento. Escolha o modelo na lista suspensa. O preço e o consumo reais dependem do modelo, da entrada, da saída e do raciocínio; as faixas exibidas são comparativas, não uma tabela de preços.
4. Adicione os arquivos de conhecimento. Salve as alterações, teste o agente na aba **Teste** e ative quando estiver pronto. O teste do agente chama o provedor de verdade e pode consumir tokens.
5. Marque **agente padrão** se quiser usá-lo como resposta automática fora dos fluxos. Nos fluxos, escolha qualquer agente ativo no bloco **Agente de IA**.

As chaves ficam criptografadas em `data/ai.sqlite`, com a chave local `data/ai-vault.key`. Faça backup da pasta `data` inteira, com o servidor parado. O token não volta na resposta da API nem é gravado no armazenamento do navegador. Quem tem acesso aos arquivos e à chave local pode acessar essas credenciais; mantenha a pasta privada. Chaves existentes no `.env` continuam aceitas para migração, mas não são necessárias para novas conexões. Remover uma chave pela interface também bloqueia o fallback daquele provedor até uma nova conexão explícita.

### Conhecimento e materiais de envio

A aba **Conhecimento** aceita PDF com texto selecionável (até 100 páginas), DOCX, TXT, Markdown, CSV, JSON, HTML, JPG e PNG: até 8 MB por arquivo e 20 arquivos por agente. Use o botão de arquivos/pasta, arraste e solte, ou foque a área de upload e cole texto, arquivo ou imagem com `Ctrl+V`/`⌘V`. PDF digitalizado sem texto deve passar por OCR antes ou ser enviado como imagem.

O CRM extrai até 200 mil caracteres por documento, divide o texto e seleciona os trechos mais relevantes para a conversa. Envia até 18 mil caracteres de conhecimento e até três imagens de referência (8 MB combinados) por resposta. Esta recuperação local usa correspondência de palavras; não é treinamento dos pesos do modelo nem uma busca vetorial semântica. Documentos maiores ou consultas vagas podem exigir conteúdo mais focado.

A aba **Envios** controla quais mensagens salvas e anexos o agente pode compartilhar. Isso é separado do conhecimento que ele consulta. Os arquivos de conhecimento não são enviados automaticamente ao cliente. A IA pode escolher um material autorizado por resposta.

## Fluxos de automação

Abra **Automações** para criar, duplicar, editar e ativar vários fluxos. Comece com um modelo pronto ou uma jornada vazia. A biblioteca lateral adiciona blocos por clique ou arraste. Selecione um bloco para configurá-lo, conecte as saídas visualmente ou pelo painel e use o zoom para navegar. Cada fluxo tem um gatilho: primeira mensagem, palavra-chave exata, webhook ou início manual.

- **Mensagem e pergunta:** escreva texto, use variáveis e crie saídas por resposta. As opções são enviadas como menu numerado para manter compatibilidade com a conexão atual.
- **Temporizador:** configure a espera em segundos, minutos, horas ou dias. O prazo é persistido; se o servidor estiver parado, a execução continua ao abrir novamente e reconectar a mesma conta.
- **Imagem ou vídeo:** suba uma mídia diretamente ou escolha um material salvo. Legendas e documentos também são aceitos; a base de anexos permanece a mesma do Inbox.
- **Etiqueta e funil:** adicione/remova uma etiqueta do CRM ou mova o contato para uma etapa existente. Etiquetas do CRM são diferentes das etiquetas nativas do WhatsApp Business.
- **Condição:** escolha o caminho de sim/não a partir de etiqueta, etapa, mensagem ou campo recebido por webhook.
- **Webhook de saída:** faça uma requisição GET/POST para um destino HTTPS público, com cabeçalhos e corpo JSON. Use as variáveis mostradas no editor para enviar dados do contato. A saída de erro permite um caminho alternativo. O retorno é validado pelo status HTTP; não há mapeamento genérico do corpo da resposta para campos nesta versão.
- **Agente de IA:** selecione um agente do workspace para responder com suas instruções e conhecimento. Um pedido de transferência encerra o fluxo e passa para a equipe.
- **Atendimento humano e encerrar:** interrompa a automação ou conclua a jornada.

Salve como rascunho enquanto edita. Ativar exige que o grafo esteja válido, com blocos alcançáveis e sem ciclos. O simulador percorre os caminhos sem esperar o tempo real, sem enviar mensagens e sem chamar IA ou serviços externos. Para uma execução real, ative o fluxo e escolha uma conversa ou use seu gatilho; a aba de histórico mostra os resultados. Fluxos novos podem ser preparados e salvos antes de conectar o WhatsApp.

Uma conversa mantém um fluxo ativo por número de WhatsApp. Respostas a menus continuam o fluxo em andamento; na ausência de execução, palavra-chave tem precedência sobre primeira mensagem. Um agente padrão responde somente quando nenhum fluxo consome a entrada. Atendimento humano e pedidos de saída (`SAIR`, `STOP`, `PARE`, entre outros) interrompem as automações. Operações que ficaram sem confirmação são marcadas para revisão e não são reenviadas automaticamente.

### Webhook de entrada

Selecione o gatilho **Webhook** e copie a URL gerada. Envie JSON com `address` (telefone com código do país), `name`, `body`, `fields` e um `eventId` único por evento. O token da URL autoriza esse disparo sem login interativo; guarde-o como credencial e use **Renovar URL** se precisar invalidá-lo. Reentregas com o mesmo `eventId` são deduplicadas.

A instalação continua escutando em `127.0.0.1`. Uma URL local só recebe chamadas do próprio computador. Para Make, Zapier ou outros serviços externos, você precisa de um domínio HTTPS/túnel que encaminhe as requisições para esta instalação e manter o servidor ligado. Informe esse domínio no campo **URL pública desta instalação**, dentro da configuração do webhook. Preencher o campo gera os links corretos; não cria hospedagem nem túnel automaticamente. Um proxy pode encaminhar o cabeçalho Host local ou usar o domínio público configurado para as rotas de webhook. As demais telas e APIs continuam exigindo sessão.

## Migração das automações anteriores

Ao atualizar, os fluxos, boas-vindas e instruções anteriores são importados uma vez para os novos cadastros, preservando a associação à conta do WhatsApp. A base de contatos e anexos não é substituída. Execuções automáticas pendentes do mecanismo anterior são encerradas na transição para evitar duplicidade com o novo motor; operações em envio ficam sem confirmação para revisão. Os agendamentos manuais, campanhas e roteiros salvos são preservados. Revise os fluxos importados antes de voltar à operação.

## Campanhas

Em **Campanhas**, filtre contatos por busca, tag do CRM, etapa ou etiqueta nativa. Selecione até 100 destinatários que autorizaram o envio, configure intervalo e janela e use texto, modelo ou roteiro salvo. A conexão atual é não oficial e mantém o aviso de risco antes dos disparos. A fila precisa do CRM aberto e conectado; pedidos de saída suspendem novos disparos para aquele contato.

## Referências do construtor

O modelo de interação foi orientado pelas documentações oficiais de [automações e blocos do Manychat](https://help.manychat.com/en/articles/17741989-how-to-build-a-manychat-automation), [AI Step](https://help.manychat.com/en/articles/17742168-manychat-ai-step) e [blocos do BotConversa](https://ajuda.botconversa.com.br/aula/glossario-do-botconversa?source=sidebar). O código, o desenho da interface e a marca Follow Leadz CRM são próprios. A entrega não reproduz todos os canais, integrações nativas ou recursos dessas plataformas.

## Escopo e dados

O WhatsApp decide o volume e a idade do histórico liberado para um aparelho vinculado. Esta versão cobre conversas individuais, envio de texto, notas de voz, fotos, vídeos e documentos. Os anexos enviados pelo CRM ficam disponíveis no histórico local. Mídias recebidas do WhatsApp aparecem com tipo e legenda quando disponíveis. Grupos, chamadas, reações, edições, exclusões e indicadores de leitura não fazem parte desta versão.

O servidor é local. Mantenha `data` privada, porque contém os bancos, usuários, conhecimentos, chaves e credenciais de pareamento. Vários números da mesma empresa são gerenciados na central; empresas diferentes ficam em diretórios próprios dentro de `data/workspaces`. Para simular com a conexão desativada, use `WHATSAPP_ENABLED=0` em `.env`.

Rode `npm test` para verificar o ciclo de pareamento e reconexão com eventos controlados, histórico, ordenação, deduplicação, etiquetas e separação dos canais. O teste de ponta a ponta com a conta WhatsApp Business precisa ser feito no computador que tem acesso à sessão vinculada.

## Verificação

`npm test` executa os testes de autenticação, CRM, WhatsApp, provedores de IA, conhecimento, motor de fluxos, captura de identificadores, adaptadores de conversões e isolamento dos envios por empresa. Os testes de IA usam provedores injetados; não gastam tokens nem validam suas chaves reais. O roteiro opcional `tests/smoke/upgrade.py` usa Playwright/Python e Chromium, com instruções no início do arquivo, para verificar a integração em uma instalação isolada. Os roteiros `tests/smoke/workflow-interactive.py` e `tests/smoke/integration.py` verificam sessões conversacionais, continuidade da IA, isolamento, callback OAuth e integrações no servidor real com transportes injetados. `tests/smoke/integration-connect-ui.py`, `tests/smoke/calendar-ai-actions-ui.py` e `tests/smoke/dashboard-pdf.py` cobrem autorização, ações de agenda, gráficos e PDFs. O roteiro `tests/smoke/brand-ads-upgrade.py` valida a marca oficial, as telas e as configurações de tráfego em uma instalação temporária com saídas externas bloqueadas. Os roteiros `tests/smoke/funnels-integration.py`, `tests/smoke/operations-integration.py`, `tests/smoke/meeting-capture.py` e `tests/smoke/email-contact-create.py` verificam os novos módulos em instalações e mídias isoladas. Os roteiros `tests/smoke/ai-behavior-upgrade.py` e `tests/smoke/workflow-interactions.py` verificam as novas configurações, permissões e gestos do construtor com dados isolados e ferramentas externas simuladas. O roteiro `tests/smoke/screens.py` abre as 12 telas do menu em desktop e celular com a API simulada (dados sintéticos de `tests/fixtures/screens-api.json`), confere área principal, título, item atual, ausência de erros de console e de rolagem horizontal, o menu em gaveta e os módulos JS carregados; rode com `docker compose --profile test run --rm --entrypoint /opt/crm-browser/bin/python test-browser /app/tests/smoke/screens.py`. O roteiro `tests/smoke/team-invitations.py` inicia uma instalação isolada e um servidor SMTP local com STARTTLS para testar convites, permissões e a interface sem enviar mensagens a destinatários reais. Requer Python/Playwright, Chromium e OpenSSL. Os roteiros antigos `tests/smoke/ui.py` (0.9) e `tests/smoke/multichannel-workspace.py` (1.1) ficam como referências; o último usa a criação direta de usuários, substituída por convites na versão 1.2.

O pacote não inclui banco de dados, senha, tokens, sessão de WhatsApp, dados de teste ou `node_modules`. Para atualizar, preserve sua pasta `data` e o `.env` existente. Faça backup com o servidor parado.

## Referências dos indicadores

As definições foram orientadas pelas documentações oficiais de [conversão de funil do Pipedrive](https://support.pipedrive.com/en/article/insights-reports-deal-conversion), [responsividade do Intercom](https://www.intercom.com/help/en/articles/3653556-responsiveness-reporting) e [dimensões de origem do Google Analytics](https://support.google.com/analytics/answer/11242870). Os cálculos locais usam os eventos disponíveis neste CRM.

O roteiro `tests/smoke/multichannel-workspace.py` verifica a integração em uma instância isolada, incluindo empresas, usuários conectados, canais, captura e métricas. `tests/unit/workspace-runtime.test.js` exercita dois números online com transporte WhatsApp simulado, incluindo roteamento e retomada de temporizadores. Nenhum teste usa sua sessão real de WhatsApp ou seus provedores de IA.

As imagens na pasta `docs/previas` usam dados fictícios de validação e não são incluídas nos bancos de uma instalação. A URL de captura foi ocultada nas imagens; cada empresa gera sua própria credencial ao executar o CRM.
