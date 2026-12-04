# Fronteira PostgreSQL

O perfil `test-postgres` usa PostgreSQL 18.7, rede interna, `tmpfs` e credenciais sintéticas geradas a cada partida ou execução. O ensaio usa o banco `crm_fixture`, aplica o esquema e recria os registros de referência a cada execução.

```sh
docker compose -p follow-leadz-crm-pg-base01 --profile test-postgres up -d --wait postgres-fixture
docker compose -p follow-leadz-crm-pg-base01 --profile test-postgres exec -T --user postgres postgres-fixture bash /fixtures/postgres-isolation.sh
docker compose -p follow-leadz-crm-pg-base01 --profile test-postgres down
```

## Papéis e contexto

| Papel | Privilégios no banco |
| --- | --- |
| `crm_migrator` | Possui o esquema `crm`, aplica DDL e registra versões. `FORCE ROW LEVEL SECURITY` também afeta suas consultas normais. |
| `crm_runtime` | Tem uso do esquema e CRUD nas tabelas concedidas. Cada transação recebe `crm.workspace_id` com `set_config(..., true)`. A sessão da aplicação ou o vínculo persistido do trabalho define a empresa antes dessa chamada. |
| `crm_backup` | Usa `BYPASSRLS` e permissões explícitas de leitura para exportar todas as empresas. O provisionamento cria o papel com `NOLOGIN`. Uma identidade operacional separada pode assumi-lo com `pg_dump --role=crm_backup` após receber a concessão para `SET ROLE`. |
| `crm_oauth_archive` | Arquiva e recupera os aplicativos centrais da instalação. O papel usa `NOLOGIN` e recebe leitura e inserção no arquivo central. |

O papel de execução recebe acesso apenas às tabelas com políticas por empresa. A transação sem configuração tem zero linhas visíveis e a política bloqueia inserções. O papel SQL pode configurar a própria sessão, portanto a aplicação precisa originar o escopo da autorização verificada e usar queries parametrizadas. As chaves primária e estrangeira da tabela de referência combinam o identificador da empresa com o identificador local. O tipo textual comporta os IDs existentes, inclusive `default`. Nas referências de anexo, os privilégios de execução são leitura e inserção.

A exportação lógica com papel dedicado complementa a recuperação física para um instante específico. A exportação exige concessões de leitura por tabela e confirmação de cobertura no restauro. Cópia física contínua exige operação de retenção, armazenamento cifrado e restauração regular. A escolha do serviço e a prova de recuperação operacional de banco, objetos e chaves ficam para as etapas de criptografia e operação.

## Primeira fatia de anexos

A migração 003 acrescenta referências de anexo por empresa, mensagem e versão de objeto. A versão recebe um UUID aleatório e o arquivo guarda nome, tipo e até 24 MiB de bytes em cifra autenticada. O limite corresponde ao limite geral de mídia do CRM. Os limites menores dos canais seguem nas entradas atuais. A versão de cifra, o identificador da chave, o nonce, a tag e o SHA-256 do cifrado ficam no PostgreSQL.

Provisione um diretório absoluto em volume dedicado, acessível apenas pela identidade do CRM. No Linux, o diretório exige proprietário igual ao UID do processo e permissões privadas. No Windows, a ACL precisa ser provisionada e verificada no volume NTFS. O armazenamento publica por link no mesmo volume, aceita uma única gravação por versão e sincroniza o diretório no Linux. Antes do commit, o repositório relê o arquivo, compara o SHA-256 e confirma a autenticação da cifra. Uma repetição com o mesmo identificador devolve a versão gravada quando empresa, mensagem, metadados e bytes coincidem.

A revisão de órfãos só lista arquivos com mais de 24 horas e sem referência na empresa, usando o mesmo lock transacional das gravações. Antes de autorizar descarte, confirme referências e cópias restauráveis da empresa no ponto de recuperação escolhido. A prova usa o perfil descartável do Compose, volumes temporários e chaves sintéticas em memória. Execute `python -X utf8 tests/smoke/postgres-context.py` para restaurar banco e objetos em destinos separados e conferir a leitura com a chave histórica. A homologação de custódia de versões de chave e a recuperação operacional permanecem fora da prova local.

O ensaio cobre atomicidade lógica e cópia em volume privado. A durabilidade após perda de energia depende das garantias de sincronização e de link do sistema de arquivos e do volume escolhidos. A cifra e a leitura mantêm o arquivo inteiro em memória, e cada empresa serializa publicações e revisões de órfãos. A integração com HTTP precisa limitar leituras e escritas simultâneas e medir tempo de espera, uso de memória e duração das transações com o volume adotado.

## Busca exata no repositório de contatos

A migração 004 acrescenta uma tabela com RLS, relação por empresa e exclusão em cascata. O índice guarda HMAC-SHA-256 por empresa, finalidade `contact-lookup`, espécie e versão. O envelope cifrado continua como fonte de verdade. Antes de devolver o ID de um resultado, o repositório abre o envelope e confirma o valor normalizado. O HMAC permite observar repetições dentro da mesma empresa e versão. Provisione suas chaves separadas das chaves de mensagem, contato e anexo.

A busca usa a normalização da Central para e-mail e telefone. Indexa o número quando o contato WhatsApp guarda um endereço `@s.whatsapp.net` com dígitos válidos. Os identificadores locais do WhatsApp continuam vinculados à conta e ao canal originais. O e-mail da ficha e o endereço de um contato de canal e-mail podem ser encontrados pelo mesmo método. Resultados múltiplos são preservados, com páginas de até 50 IDs. O serviço que chama o repositório informa uma lista de IDs autorizados ou, após autorizar a carteira inteira, informa `null`. Essa prova cobre igualdade. Busca parcial e combinação com os filtros da Central serão avaliadas na integração.

Habilite a busca no repositório com `readLookupKeyIds`, que retorna as versões legíveis da finalidade na empresa, incluindo a ativa. O limite é de quatro versões. O catálogo e o provedor de chaves usados para reindexação precisam de conexão e orçamento de tempo independentes do pool das transações de negócio. Toda escrita autorizada no cadastro habilitado inclui o índice na mesma transação. Antes de liberar a leitura em uma carga existente, finalize as escritas com a configuração anterior, execute `reindexContactIdentifiers` por ID com checkpoint em lotes e compare contagens e casos de referência. Alterações futuras de telefone e e-mail precisam atualizar seus índices na mesma transação do envelope.

Na rotação, gere primeiro a chave e inclua seu ID no catálogo de leitura de todos os executores. Depois troque a versão ativa para novas escritas, aguarde os escritores anteriores e reindexe os contatos autorizados. Confira a cobertura da nova versão antes de retirar a anterior do catálogo de leitura. Conserve o acesso às chaves exigidas por cópias antigas e verifique o catálogo correspondente ao ponto restaurado antes de liberar buscas. A retirada de linhas antigas do índice segue a política de expurgo da empresa. O SQLite da prévia continua com seu armazenamento atual.

## Intenção de envio manual

A migração 005 cria `crm.send_intents` e `crm.send_attempts`. As duas tabelas usam RLS forçada e referências por empresa. A chave do comando é única por empresa e tipo. A identidade do ator, o lead, o canal, a conta e o corpo são cifrados com finalidade `send-intent`. A autenticação da cifra vincula empresa, ID da intenção, tipo, chave do comando e horário. O papel de backup lê as tabelas e o de execução altera somente estado e reserva na intenção existente. [Migração](005-send-intents.sql)

O produtor obtém a empresa e o ator da autorização. Ele chama `enqueue` com o mesmo `commandId` em repetições do comando e usa a transação entregue ao callback para persistir a alteração de negócio. O retorno contém o ID da intenção. Um replay válido devolve o mesmo ID e não executa o callback. Conteúdo ou horário divergente com a mesma chave exige um novo comando. Uma falha do callback reverte também a intenção. O contrato usa o nível padrão `READ COMMITTED` para o replay concorrente. [Isolamento PostgreSQL](https://www.postgresql.org/docs/18/transaction-iso.html)

`reserveNext` usa a hora do PostgreSQL e `FOR UPDATE SKIP LOCKED` para escolher uma intenção disponível na empresa. O retorno identifica o trabalho e a posse. Uma reserva expirada pode receber uma nova posse enquanto estiver sem tentativa. `startAttempt` abre a carga após adquirir o lock de linha e exige autorização sob a mesma transação. Ele confere prazo e posse após a autorização e grava a tentativa junto com a transição para `started`. Um bloqueio ou a retomada por outro worker deixa a chamada anterior sem direito de enviar. [Locks PostgreSQL](https://www.postgresql.org/docs/18/sql-select.html#SQL-FOR-UPDATE-SHARE) · [Plano](../../.planning/phases/04-migracao/04-01-PLAN.md)

A migração 006 preserva o histórico de 005. Uma tentativa iniciada que perde a posse passa para `uncertain`. O worker também marca como incerto um resultado do transporte sem o recibo esperado. O marcador fica disponível para reconciliação sem voltar à reserva automática. Um recibo tardio só conclui a mesma empresa, intenção, tentativa e posse e deve identificar o mesmo lead, canal e conta. O recibo é cifrado na finalidade `send-receipt` e persistido na mesma transação que confirma a intenção. Reaplicar o recibo idêntico é seguro. Um recibo divergente não substitui o confirmado. [Migração](006-send-reconciliation.sql)

Os leitores de autorização de produção deverão coordenar os locks da associação, do lead e do destino com as rotinas de alteração. A verificação de supressão precisa de um lock compartilhado entre consulta e escrita, inclusive quando ainda não há registro de supressão. A chamada externa começa após o commit da tentativa. Uma interrupção nesse intervalo mantém o resultado incerto para reconciliação, assim como uma queda do banco após o provedor aceitar. A abertura de chaves durante a transação pede limites de tempo e um provedor que não dependa da mesma conexão PostgreSQL.

`python -X utf8 tests/smoke/postgres-context.py` verifica concorrência, rollback, isolamento e cópia lógica. Esses testes usam o Compose descartável. O produtor, o executor e os conectores atuais seguem na prévia SQLite durante essa etapa.

## Checkpoints de importação por empresa

A migração 007 cria `crm.import_batches` com RLS forçada. O checkpoint guarda apenas empresa, ID do lote, domínio, ordem, versão da transformação, SHA-256 do manifesto, quantidade e horário de registro. A posição do lote é única por empresa, domínio e manifesto. O papel de execução lê e insere dentro do próprio escopo. O papel de backup recebe somente leitura. [Migração](007-import-batches.sql)

`applyImportBatch` recebe a empresa autorizada e um callback que usa a própria transação para as escritas do lote. O callback retorna a quantidade reconciliada e mantém seus efeitos no PostgreSQL, sem gerenciar a transação nem abrir outra conexão. O commit torna visíveis o checkpoint e as escritas juntos. Uma falha ou contagem divergente reverte ambos. Ao retomar, reutilize o ID do lote. A reaplicação concorrente em `READ COMMITTED` recupera o registro existente após conferir todos os metadados, sem executar o callback outra vez. A data indica quando o checkpoint foi registrado na transação vencedora. [Execução](../import-batches.js)

Um checkpoint identifica os lotes confirmados e permite retomar a partir da cópia congelada. A reversão de um corte continua dependendo da cópia de origem e da reconciliação das escritas de cada domínio. Restaurar dados e checkpoints requer o mesmo ponto de recuperação. O ensaio `python -X utf8 tests/smoke/postgres-context.py` usa dois processos Node e um banco descartável para verificar interrupção, retomada, concorrência e cópia lógica dos metadados.

A migração 008 registra a projeção de vínculos do legado em `crm.imported_memberships`, com chave composta, referência ao lote, RLS forçada e leitura para backup. A aplicação usa a empresa e o SHA-256 do manifesto para identificar o lote de forma estável. Ela compara a projeção armazenada dentro da transação que confirma o checkpoint e volta a conferir o conteúdo em uma reaplicação. A projeção contém IDs, revisões, estados, papéis e capacidades. A autenticação da homologação continua no armazenamento da instalação legada. [Migração](008-import-memberships.sql) · [Carga](../import-memberships.js)

## Retomada de tarefas com referência de lead pendente

As coordenadas da transformação v1 identificam os checkpoints anteriores. A retomada coordenada e as cargas avulsas de tarefas e alertas conferem o contato registrado contra a cópia autenticada. Um erro `LEGACY_OPERATION_IMPORT_FAILED` com motivo `OPERATION_TASK_LEAD_REVIEW_REQUIRED` identifica a empresa e o ordinal da tarefa cuja referência exige conciliação. Os importadores avulsos retornam diretamente esse motivo. O identificador histórico do lead permanece recuperável no envelope pela via de custódia.

Ao encontrar essa divergência em um ensaio, preserve a base anterior e seus backups como evidência e mantenha os efeitos pausados. Provisione um PostgreSQL isolado, reaplique as migrações e carregue identidade, caixa e dados comerciais a partir da mesma cópia congelada, do mesmo manifesto e da custódia autorizada. Execute `importLegacyOperations` no novo destino e confira as contagens, os checkpoints e o ordinal reportado. Na tarefa conciliada como pendente, confirme que a referência histórica pode ser recuperada do envelope e que a coluna de vínculo de contato fica vazia. O ensaio `python -X utf8 tests/smoke/postgres-context.py` verifica a recusa no destino original e a nova carga com os alertas pausados. [Coordenador](../legacy-operation-import.js)

## Escrita de tarefas e restauro das revisões

O escritor PostgreSQL exige `Idempotency-Key` com UUID na criação e edição de tarefas. Inclua `version` na edição. Uma tentativa idêntica confirma a tarefa e devolve a revisão vigente que o mesmo ator ainda pode ler. Uma chave usada para outro conteúdo ou uma alteração baseada em revisão vencida recebe conflito.

Exporte `crm.operation_task_records`, `crm.operation_task_revisions` e as tarefas históricas referenciadas no mesmo ponto de recuperação. Preserve as chaves de `operation-task-record`. Restaure em uma transação para validar a revisão vigente e a cadeia cifrada completa. Repita uma criação e uma edição com as mesmas chaves e confirme a versão e o resultado original no ensaio `python tests/smoke/postgres-context.py --cutover-only`.

## Inventário de transcrições

Use `planLegacyMeetingTranscripts(directory, manifest)` com o manifesto aceito da cópia congelada. O leitor confere os hashes de `operations.sqlite` e `meeting-transcriptions.sqlite` da empresa antes de abrir os instantâneos locais de leitura. A comparação entre o texto do cache e o trecho arquivado ocorre dentro do SQLite. O resultado usa ordinais de evento, sessão, trecho, recibo e solicitação. Uma resposta confirmada vazia sem trecho é um estado válido. Pedidos interrompidos, órfãos ou divergentes ficam identificados, com novas solicitações pausadas.

O cache legado de solicitações depende da coleta por empresa e do manifesto aceito para estabelecer a origem. Preserve esses dois vínculos no ensaio de corte. A área temporária deve ficar protegida pelo usuário de execução e usar armazenamento cifrado quando persistente, pois os instantâneos SQLite contêm texto privado. O inventário remove as cópias temporárias ao concluir a leitura. [Inventário de transcrições](../legacy-meeting-transcripts.js)

## Carga e restauro de sessões e trechos

O repositório importa páginas de até 16 registros com tipos `session` e `chunk`. Use o tamanho da página do plano de compromissos e importe os compromissos e a identidade antes das sessões vinculadas. A raiz e o plano fixam o tamanho de ambas as páginas. Importe as sessões antes dos trechos vinculados. Identificadores legados, títulos, texto, provedores e horários originais permanecem recuperáveis nos envelopes. Referências que exigem conciliação são preservadas no envelope. Os efeitos ficam pausados em todas as linhas.

A cópia lógica deve incluir a raiz, os checkpoints das sessões e dos trechos, os vínculos de identidade, as referências comerciais, as agendas e os compromissos. Restaure no mesmo ponto de recuperação em uma transação e adie a verificação da FK `crm.meeting_transcript_session_fk` até o commit. Antes de liberar acesso, confira contagens, chaves históricas e leia amostras das páginas sob custódia, incluindo trechos com lacunas e sessões pendentes. O ensaio `python -X utf8 tests/smoke/postgres-context.py` restaura as linhas em ordem inversa para verificar essa dependência. [Migração](022-import-meeting-transcripts.sql) · [Repositório](../meeting-transcripts.js)

## Carga e restauro dos recibos de callback

Use a mesma raiz e o tamanho de página do plano de sessões e trechos. A carga de um recibo confirmado exige o trecho zero do callback e a sessão concluída do mesmo compromisso. A leitura autenticada confere a origem, a chave do evento e a existência de um único trecho. O índice da chave composta pelo evento e pelo identificador do callback usa a chave fixada para a raiz, inclusive depois da rotação da cifra.

O envelope conserva a chave, o horário e a referência histórica. Recibos órfãos ou divergentes ficam pendentes e com efeitos pausados. Ao exportar, inclua `crm.meeting_transcript_receipts` e seus checkpoints junto às tabelas do arquivo de reuniões. Confira a leitura de amostras confirmadas e pendentes sob custódia após restaurar o mesmo ponto de recuperação. [Migração](023-meeting-transcript-receipts.sql) · [Repositório](../meeting-transcript-receipts.js)

## Carga e restauro do cache de solicitações de áudio

Use a mesma raiz e o tamanho de página do plano de transcrições. Com o arquivo de operações presente, o leitor exige seu marcador autenticado pela custódia. Para uma fonte com somente o cache, a função `getCacheCollectionAttestation` consulta um atestado emitido pelo responsável no momento da coleta. Ele registra a empresa, o manifesto, o SHA-256 do cache e um identificador estável da coleta. A carga compara esses campos com a cópia verificada e mantém os registros dessa fonte pendentes. Conserve os atestados no sistema de custódia do ensaio de corte.

O destino cifra texto, erros, hashes de áudio, identidade legada e evidência de coleta. O resultado arquivado exige igualdade de texto e provedor com o trecho autenticado. Respostas vazias, resultados confirmados ainda sem arquivo e solicitações interrompidas ou falhas conservam seus estados, com novas tentativas pausadas. Inclua `crm.meeting_transcript_requests` e seus checkpoints no mesmo backup que a identidade, as agendas e o arquivo de reuniões. Confira as amostras sob as chaves históricas e a ausência de chamadas aos provedores durante o restauro. [Migração](024-meeting-transcript-requests.sql) · [Repositório](../meeting-transcript-requests.js)

## Carga coordenada e retomada de agendas

Execute `importLegacyCalendars` no destino isolado com identidade, caixa e dados comerciais já conciliados. Informe o manifesto congelado, a custódia da instalação e o papel de backup da mesma base. Reutilize os tamanhos de página da primeira execução. O coordenador autentica os checkpoints existentes de todas as empresas antes de acrescentar registros. Cada passagem usa uma cópia verificada por empresa para as páginas necessárias. As configurações são carregadas antes dos compromissos pendentes, com a sincronização pausada.

O relatório registra totais, ordinais de diagnóstico e páginas reaproveitadas por empresa. A ausência de marcador de custódia deixa a empresa em `awaiting_origin`, com a contagem da origem disponível. Na divergência de checkpoint ou vínculo, conserve a cópia e a base do ensaio para conferência e use a posição registrada para obter a página autorizada. [Coordenador](../legacy-calendar-import.js)

## Carga coordenada e retomada das reuniões

Execute `importLegacyMeetings` no destino isolado com as agendas da mesma raiz conciliadas. A conferência das agendas é somente leitura. Use o mesmo manifesto e os mesmos tamanhos de página ao retomar. A carga autoriza a origem por empresa, confere os checkpoints existentes e importa sessões, trechos, recibos e solicitações nessa ordem. As páginas de uma passagem compartilham a mesma cópia verificada das fontes necessárias. Para fontes com somente o cache, forneça o atestado de coleta registrado. Os pedidos dessa fonte ficam pendentes.

A auditoria final compara vínculos, estados e checkpoints. O relatório publica contagens e ordinais técnicos, com os efeitos pausados. Uma falha informa empresa, domínio e página quando disponíveis. Preserve o mesmo destino e a custódia para repetir a execução após corrigir a causa registrada. [Coordenador](../legacy-meeting-import.js)

## Inventário de perfis e materiais da empresa

Execute `planLegacyCompanyProfile` com o manifesto aceito da cópia SQLite congelada. O relatório vincula os totais, a decisão histórica de compartilhamento com agentes e os ordinais dos materiais à empresa e à raiz do manifesto. Um perfil antigo sem decisão explícita fica privado por padrão. Decisões ilegíveis ficam pendentes. A autoria é resumida pelo estado do vínculo na empresa.

O relatório indica o logotipo em uso e mantém a ordem de criação de documentos e logotipos anteriores. Tamanho, tipo, assinatura das imagens, limite de extração e duplicidade de hashes armazenados são verificados na cópia. O estado `ready` indica que os metadados estão disponíveis. Consulte os diagnósticos por ordinal antes da carga. Os diagnósticos preservam a privacidade dos nomes, identificadores dos arquivos, hashes, texto e conteúdo binário. A carga privada deve recalcular o hash dos bytes antes de importar o arquivo. O marcador de origem no relatório indica que a chave deverá ser conferida sob custódia na carga privada. [Inventário](../legacy-company-profile.js)

## Carga e restauro cifrado dos perfis

Execute `createCompanyProfileRepository({ pool, keyProvider }).importProfile` no destino isolado com identidade já importada. Informe o diretório da cópia congelada, o manifesto aceito, a seleção com `workspaceId`, `sourceManifestSha256` e `companyProfilePlanSha256`, e a custódia de operações da empresa. Perfil ausente ou empresa sem caixa retorna estado técnico e dispensa gravação. Quando há perfil, o marcador autentica a empresa mesmo se a configuração precisar de revisão.

O destino guarda a decisão histórica de compartilhamento, os vínculos verificados, os diagnósticos e o conteúdo original em envelope autenticado. O conteúdo original conserva a codificação da cópia SQLite, a classe de armazenamento e a representação em Base64 do perfil e da data. Um perfil ambíguo conserva a evidência cifrada. A autoria de outra empresa fica pendente. A associação do logotipo aguarda a carga dos arquivos. A publicação para agentes permanece pausada.

Inclua `crm.company_profiles`, `crm.import_batches` e `crm.imported_memberships` no mesmo backup. Use `readProfile` com a mesma seleção e o chaveiro com acesso às chaves históricas para conferir o restauro. O método de recuperação devolve conteúdo privado e é destinado ao processo autorizado de migração. A retomada compara o envelope existente com a mesma origem. [Migração](025-company-profiles.sql) · [Repositório](../company-profiles.js)

## Carga e restauro cifrado dos materiais

Execute `createCompanyMaterialRepository({ pool, keyProvider }).importMaterial` com o manifesto aceito, a custódia de operações e a seleção usada para os perfis, acrescida do `ordinal` do arquivo. A carga reabre a cópia autenticada, confirma os metadados e recalcula o SHA-256 sobre os bytes dos materiais aptos. Arquivo divergente retorna diagnóstico por ordinal e fica sob custódia da origem. Documento válido pode ser importado quando a empresa não tem perfil. O checkpoint exige a identidade migrada da mesma raiz.

O repositório guarda nome, hash, identificador, datas, extração e bytes em envelope autenticado. O limite de conteúdo é 8 MiB por arquivo. O PostgreSQL guarda o envelope em `bytea` para confirmar material e checkpoint na mesma transação. Um logotipo com vínculo ambíguo pode ser arquivado como `unresolved_logo` quando seus bytes são verificáveis. A publicação para agentes permanece pausada.

Inclua `crm.company_materials`, `crm.import_batches` e `crm.imported_memberships` no mesmo backup. Use `readMaterial` com a mesma seleção e as chaves históricas para conferir os bytes, o SHA-256 e a extração. A recuperação é restrita ao processo autorizado. O chamador é responsável por liberar o buffer recuperado depois de usá-lo. [Migração](026-company-materials.sql) · [Repositório](../company-materials.js)

## Carga coordenada de perfis e materiais

Execute `importLegacyCompanies({ pool, auditPool, keyProvider, legacyCustody }, directory, manifest)` no destino isolado, após migrar a identidade da mesma raiz. O auditor deve usar o papel de backup da mesma base. A carga autentica as origens e confere os checkpoints e envelopes existentes de todas as empresas antes das novas gravações. Cada passagem reutiliza uma cópia de operações autenticada por empresa e abre um material por vez.

A conciliação do logotipo compara a referência original do perfil com o identificador e o ordinal do material autenticado. A mesma instrução que grava o vínculo confirma a identidade dos envelopes arquivados. Se o material precisar de revisão, a referência fica sob custódia até a resolução. O relatório usa estados, contagens e ordinais. A publicação para agentes permanece pausada.

Proteja e restaure `crm.company_logo_links` junto com os perfis, materiais, checkpoints e identidades. Para retomar ou validar a cópia restaurada, execute a mesma carga com o manifesto aceito e as chaves históricas disponíveis. [Coordenador](../legacy-company-import.js) · [Migração](027-company-logo-links.sql)

## Inventário da integração OAuth

Execute `planLegacyIntegrationOAuth(directory, manifest)` com o manifesto da cópia SQLite congelada. O plano distingue o cofre central da instalação e os cofres das empresas. Mostra provedores, revisões, instantes, estados de autorização e titularidade por ordinal. O plano marca as concessões para carga com renovação pausada. O campo de aplicativo indica as configurações candidatas encontradas na instalação e na empresa. A origem exata e a revisão usadas pela concessão exigem leitura sob custódia.

A verificação do envelope confere o formato Base64 da origem e o tamanho mínimo da cifra autenticada. A chave da instalação ou da empresa é necessária para autenticar o conteúdo na carga privada. Os estados temporários aparecem em contagens por fase com descarte previsto no corte. Tokens, segredos, identificadores de contas, códigos, sessões e conteúdo cifrado ficam sob custódia. [Inventário](../legacy-integration-oauth.js)

## Carga e restauro dos aplicativos OAuth

Em uma base existente, execute `provision-oauth-archive.sql` com a identidade de provisionamento PostgreSQL antes da migração 028. No ensaio Compose, a inicialização do banco executa esse passo automaticamente. Use um pool da instalação autorizado a assumir `crm_oauth_archive` e um pool das empresas autorizado a assumir `crm_runtime`. A custódia de chaves central usa `createOAuthInstallationTransitKeyProvider`, catálogo próprio e chave e credencial Transit com política exclusiva de decifração do arquivo central.

Execute `createOAuthRegistrationRepository({ pool, keyProvider, platformPool, platformKeyProvider }).importRegistration` no destino isolado. Informe a cópia congelada, o manifesto, a seleção com `workspaceId`, `sourceManifestSha256`, `oauthPlanSha256` e `ordinal`, e a custódia `getLegacyOAuthKey`. Use `workspaceId: null` para o cofre da instalação. A leitura privada autentica o contexto histórico e o ordinal antes de abrir a configuração. Divergências de metadados e de configuração ficam sob custódia, com diagnóstico por ordinal. A configuração arquivada fica pausada.

Inclua `crm.oauth_installation_registrations`, `crm.oauth_workspace_registrations`, `crm.import_batches` e `crm.imported_memberships` na cópia lógica. A linha central contém seu checkpoint e a gravação de empresa usa o checkpoint transacional do mesmo manifesto. Verifique as duas cópias com `readRegistration`, os papéis autorizados e as chaves históricas. A recuperação é privada e o chamador libera o buffer depois da conferência. [Provisionamento](provision-oauth-archive.sql) · [Migração](028-oauth-registrations.sql) · [Repositório](../oauth-registrations.js)

## Carga e restauro das concessões OAuth

Execute `createOAuthGrantRepository({ pool, keyProvider, registrations }).importGrant` com a cópia congelada, o manifesto aceito, a custódia OAuth da empresa e a seleção do ordinal da concessão. Use o repositório de aplicativos como porta `registrations` para confirmar a configuração central ou legada com o papel correspondente. A porta devolve a prova autenticada do arquivo, incluindo o SHA-256 do envelope, a revisão, o checkpoint e a data da origem. A referência gravada precisa corresponder a essa prova na própria base da concessão.

Uma configuração candidata ainda fora do arquivo retorna `awaiting_app_archive` e libera a retomada após a carga do aplicativo. Revisão divergente, ausência na origem, titular inativo e conteúdo autêntico porém incompleto ficam sinalizados. Titular fora da empresa ou concessão desconectada que ainda contenha tokens ficam sob custódia da origem. O estado desconectado registra a retirada do vínculo no CRM. A confirmação de revogação remota é uma operação do provedor.

A identidade histórica vem da associação entre a linha SQLite e o envelope no manifesto congelado. A cifra legada autentica o contexto do cofre da empresa. O destino autentica também o ordinal, o estado e os metadados da concessão. IDs, escopos, credenciais e vínculos ficam no envelope. Recursos e renovação ficam pausados, com estados temporários destinados ao descarte no corte.

Inclua `crm.oauth_grants`, os arquivos OAuth central e de empresa, `crm.import_batches` e `crm.imported_memberships` no backup. Use `readGrant` com as chaves históricas para recuperar a concessão em escopo autorizado. O chamador libera o buffer privado depois da verificação. [Migração](029-oauth-grants.sql) · [Repositório](../oauth-grants.js)

## Conciliação da carga OAuth

Execute `importLegacyOAuth({ pool, platformPool, auditPool, keyProvider, platformKeyProvider, legacyCustody }, directory, manifest)` na base de ensaio destinada à raiz aceita. Use conexões de sessão PostgreSQL com três pools distintos, já nos papéis `crm_runtime`, `crm_oauth_archive` e `crm_backup`. Os dois serviços de chaves do destino são independentes. A auditoria serializa as cargas coordenadas da base e cada transação confirma a conexão com a sessão auditora. Durante o ensaio, pause as escritas de migração avulsas e os executores de integração.

A pré-verificação autentica registros disponíveis, identidade, envelopes existentes e as chaves necessárias para novas gravações. O importador lê primeiro os aplicativos centrais, depois cada empresa com seus aplicativos antes das concessões. Uma chave indisponível deixa a posição e as concessões dependentes pendentes. Uma chave incorreta, checkpoint excedente ou arquivo já gravado que perdeu sua prova interrompe a conciliação. Corrija a custódia ou o destino indicado no erro técnico e repita com o mesmo manifesto.

O relatório registra os estados arquivados, os vínculos comprovados, as pendências e as contagens de estados temporários destinados ao descarte no corte. Configuração, renovação e recursos seguem pausados. Para verificar o restauro com as chaves históricas, repita a carga na base restaurada e confira as contagens e os checkpoints reaplicados. [Coordenador](../legacy-oauth-import.js) · [Ensaio PostgreSQL](../../tests/db/postgres-legacy-oauth-import.test.js)

## Inventário das caixas e do histórico de e-mail

Execute `planLegacyEmail(directory, manifest)` com a cópia SQLite congelada e seu manifesto aceito. O inventário verifica a identidade, os leads da caixa de entrada e o arquivo `email.sqlite` da mesma empresa. O relatório mostra caixas ativas ou arquivadas, privadas ou compartilhadas, e o estado de titularidade. O tipo de conexão da caixa depende da autenticação posterior da configuração. A forma dos cursores e das coordenadas das mensagens permite distinguir IMAP, origem nativa e histórico local.

Os diagnósticos assinalam envios de resultado incerto, cópias da pasta Enviados que exigem conferência, poda de conteúdo por limite, referências órfãs, colisões de coordenada remota e respostas ambíguas. Um lead criado depois do registro da mensagem exige verificação devido à reutilização possível de IDs após fusões e a vínculos manuais posteriores. A ausência de tabelas opcionais ou de metadados antigos é identificada sem inventar estados.

Os ordinais se referem somente à cópia aceita. Identificadores privados, remetentes e destinatários, servidores, credenciais, assuntos, corpos, bytes de anexos e valores de cursor permanecem sob custódia da origem. O inventário funciona sem chaves e representa sincronização e envio pausados. [Inventário e diagnósticos](../legacy-email.js) · [Ensaio sintético](../../legacy-email.test.js)

## Carga e restauro das caixas de e-mail

Execute `createEmailMailboxRepository({ pool, keyProvider }).importMailbox(directory, manifest, selection, custody)` na base isolada. Informe o ordinal da caixa, o `workspaceId`, o `sourceManifestSha256` e o `emailPlanSha256`. A porta explícita `getLegacyEmailKey({ workspaceId, sourceManifestSha256 })` entrega a chave sob custódia. O arquivo do destino usa a chave da empresa com finalidade `email-mailbox`. A carga verifica a identidade e a atividade histórica do titular antes de confirmar o arquivo e o checkpoint na mesma transação.

O cofre legado autentica a empresa. A carga também compara os metadados de nome, endereço e visibilidade com a configuração autenticada. Envelopes reutilizados ou caixas do mesmo ciclo com coordenadas iguais ficam pendentes. Uma caixa arquivada só é recuperada quando a configuração registra a remoção das credenciais. Uma referência OAuth ativa permanece cifrada e pendente de comprovação pela concessão da mesma raiz. Sincronização, envio e ativação nativa ficam pausados.

Inclua `crm.email_mailboxes`, `crm.import_batches` e `crm.imported_memberships` no backup. Use `withMailbox(selection, callback)` com as chaves históricas para autenticar e verificar os bytes no escopo do callback. A verificação de checkpoint já arquivado também abre a chave histórica. O restauro exige as chaves ativas somente quando houver novas gravações. [Migração](030-email-mailboxes.sql) · [Ensaio PostgreSQL](../../tests/db/postgres-legacy-email-mailboxes.test.js)

## Carga e restauro dos cursores de e-mail

Execute `createEmailCursorRepository({ pool, keyProvider }).importCursor(directory, manifest, selection)` depois de arquivar a caixa na mesma empresa e raiz. A seleção usa o ordinal dos cursores no inventário, o `workspaceId`, o `sourceManifestSha256` e o `emailPlanSha256`. A carga lê a posição no SQLite congelado, autentica a caixa no PostgreSQL, confere o identificador privado e revalida a prova na transação que grava o cursor. A chave estrangeira liga o cursor à configuração cifrada exata da caixa e aos metadados autenticados. A obtenção das chaves ocorre fora da transação de escrita.

Pasta, UIDVALIDITY, posição IMAP e valor de paginação nativa ficam no envelope sob a finalidade `email-cursor`. O relatório indica backfill pendente ou concluído. UIDVALIDITY desconhecida fica preservada como evidência de revisão. Vínculo órfão, titular fora da empresa, formato incompatível ou valor de paginação inválido ficam pendentes na origem. A sincronização permanece pausada durante a carga e a leitura.

Inclua `crm.email_cursors`, `crm.email_mailboxes`, `crm.import_batches` e `crm.imported_memberships` na cópia lógica. Use `withCursor(selection, callback)` para autenticar a caixa e os valores do cursor no escopo autorizado. A leitura e o replay do arquivo existentes usam as chaves históricas. [Migração](031-email-cursors.sql) · [Ensaio PostgreSQL](../../tests/db/postgres-legacy-email-cursors.test.js)

## Carga e restauro das mensagens de e-mail

Execute `createEmailMessageRepository({ pool, keyProvider }).importMessage(directory, manifest, selection)` depois de arquivar a caixa. Use o ordinal das mensagens no inventário, o `workspaceId`, o `sourceManifestSha256` e o `emailPlanSha256`. A carga confere titular, origem, provedor e autoria no escopo aceito. A transação reconfirma o arquivo e a identidade da caixa antes de confirmar a mensagem e o checkpoint. A chave estrangeira protege o vínculo à prova exata da caixa.

Endereços, nomes, assunto, texto, horários, coordenadas remotas e referências ficam cifrados sob a finalidade `email-message`. A carga conserva a distinção entre recebimento, envio observado, aceite e resultado incerto. Vínculos de lead e resposta classificados como candidatos ainda exigem conciliação. Coordenadas duplicadas, cópias de Enviados pendentes e referências de lead inconclusivas permanecem registradas. A mensagem conserva a contagem de anexos observada e a divergência da contagem declarada. A entrega fica pausada.

Inclua `crm.email_messages`, `crm.email_mailboxes`, `crm.import_batches` e `crm.imported_memberships` no backup. Use `withMessage(selection, callback)` com as chaves históricas e o escopo da caixa para verificar os bytes preservados. Anexos têm carga e restauro próprios. [Migração](032-email-messages.sql) · [Ensaio PostgreSQL](../../tests/db/postgres-legacy-email-messages.test.js)

## Carga e restauro dos anexos de e-mail

Execute `createEmailAttachmentRepository({ pool, keyProvider }).importAttachment(directory, manifest, selection)` depois de arquivar a mensagem. Use o ordinal dos anexos no inventário e os identificadores da empresa e do manifesto aceito. O arquivo original deve ter metadados válidos e de 1 byte a 10 MiB. A posição interna da parte segue a ordem registrada pela origem, com diagnóstico quando a ordem depende de um critério alternativo. Arquivos órfãos ou inválidos ficam pendentes.

A carga autentica a mensagem e a caixa, confere a contagem esperada e verifica novamente a prova antes de gravar. O banco liga o anexo aos metadados autenticados e ao envelope exato da mensagem. O anexo preserva a divergência de contagem declarada como pendência técnica. Nome, tipo, identificadores e bytes ficam cifrados sob a finalidade `email-attachment`. A entrega e a publicação permanecem pausadas.

Inclua `crm.email_attachments`, `crm.email_messages`, `crm.email_mailboxes`, `crm.import_batches` e `crm.imported_memberships` no backup. Use `withAttachment(selection, callback)` com as chaves históricas para verificar o vínculo e os bytes recuperados. [Migração](033-email-attachments.sql) · [Ensaio PostgreSQL](../../tests/db/postgres-legacy-email-attachments.test.js)

## Carga coordenada e restauro do e-mail

Use `importLegacyEmail({ pool, auditPool, keyProvider, legacyCustody }, directory, manifest)` em uma base isolada de migração, com as gravações de ensaio de e-mail concentradas na carga coordenada. Conclua a carga de identidade da mesma raiz nas empresas elegíveis. O pool de escrita usa `crm_runtime` e o de auditoria usa `crm_backup`. A sessão reservada confirma os papéis, verifica se os pools apontam para a mesma base e serializa as execuções concorrentes do coordenador.

A pré-validação compara os registros e checkpoints existentes com a origem e autentica os envelopes com as chaves históricas. Ela confere a titularidade, a autoria e a disponibilidade das chaves ativas para os lotes novos. A carga reabre a cópia verificada por empresa e confirma cada registro e checkpoint na mesma transação. As caixas vêm antes dos cursores e mensagens. Os anexos vêm depois das mensagens. A retomada revalida os checkpoints concluídos antes de gravar os lotes restantes.

Os totais distinguem registros na origem, registros arquivados e checkpoints confirmados. O relatório usa ordinais para pendências e para diferenças entre anexos declarados, observados na cópia e arquivados. Uma empresa sem chave legada fica pendente junto com seus registros dependentes. Se já houver um arquivo no destino que a execução não consegue autenticar, a verificação falha antes de novos lotes. O relatório preserva sinais de autoria, vínculo, entrega incerta e concessão nativa para as etapas de conciliação. Sincronização, envio, ativação, entrega e publicação seguem pausados.

Inclua `crm.email_mailboxes`, `crm.email_mailbox_directory`, `crm.email_cursors`, `crm.email_messages`, `crm.email_attachments`, `crm.import_batches` e `crm.imported_memberships` no backup. Reaplique o esquema na base isolada de restauro e execute a carga com o manifesto, a custódia da origem e as chaves históricas correspondentes. Compare os totais, pendências e lacunas com o relatório original e confirme que todos os checkpoints foram reaproveitados. Para restaurar uma cópia anterior à migração 064, execute a carga novamente para reconstruir o cadastro cifrado a partir das caixas autenticadas. [Coordenador](../legacy-email-import.js) · [Ensaio PostgreSQL](../../tests/db/postgres-legacy-email-import.test.js)

O escritor de homologação lê mensagens prontas nas caixas autorizadas. Para ler mensagens vinculadas, execute `importLegacyEmailContactAuthority` de `src/db/legacy/email-leads.js` sobre o mesmo manifesto e tamanho de lote dos contatos. A operação preenche a migração 065 somente para vínculos corroborados. A leitura verifica a carteira antes de carregar os corpos e confere o contato, o checkpoint e a mensagem. Inclua `crm.email_contact_authority` no backup quando houver vínculos migrados.

A carga e o escritor precisam de chaves compatíveis para `email-mailbox-directory`, `email-contact-authority` e `email-message`. A consulta admite até 400 mensagens e 16 MiB de envelopes por recorte. A descoberta examina até 3.200 vínculos cifrados sem carregar o corpo. A API retorna `EMAIL_ARCHIVE_LIMIT` quando o filtro excede o orçamento. Restrinja a uma caixa, direção ou contato. Os envios permanecem pausados.

Inclua `crm.email_attachment_directory` na cópia operativa. A migração 066 reconstitui o cadastro quando a carga é repetida a partir do manifesto aceito. Preserve as chaves históricas de `email-attachment-directory`, `email-attachment-index` e `email-attachment`. A leitura exige todas as partes registradas e autenticadas para a mesma mensagem. A API devolve o anexo somente como download. Execute `python tests/smoke/postgres-context.py --email-archive-only` para verificar a carga e a restauração do arquivo.

## Conciliação das concessões de caixas nativas

Depois de carregar os arquivos de e-mail e OAuth, execute `reconcileLegacyNativeMailboxGrants({ pool, auditPool, platformPool, keyProvider, platformKeyProvider }, directory, manifest, { workspaceId, asOf })`. Use a cópia congelada, o manifesto aceito e o pool de cada papel. `asOf` é o instante de avaliação em milissegundos UTC e assume o horário atual quando omitido. Use o mesmo instante ao comparar a evidência após o restauro.

A leitura autentica os arquivos e reconcilia os checkpoints da empresa. Ela confere a referência da caixa, o vínculo de volta no OAuth, o provedor, o titular ativo, o endereço, o aplicativo e os escopos de e-mail. A auditoria verifica a mesma base e compara as projeções de caixas, concessões, aplicativos vinculados e identidade antes e depois da autenticação. Quando a origem ou os arquivos deixam a unicidade em aberto, a disponibilidade fica pendente. O relatório usa ordinais e códigos técnicos para distinguir vínculo disponível, removido, pendente, ambíguo ou divergente.

`available` indica que o vínculo arquivado atende às condições locais da avaliação. `renewalRequired` identifica a necessidade de renovação quando a credencial está no intervalo de renovação do serviço e há material arquivado para isso. Sincronização, envio, ativação nativa, renovação e recursos permanecem pausados.

Para repetir a prova após restauro, recupere o arquivo coordenado de e-mail e o arquivo OAuth, seus checkpoints e os vínculos de identidade da mesma raiz. Use as chaves históricas de cada custódia e compare o relatório com o da execução anterior. [Conciliação](../legacy-email-grants.js) · [Ensaio PostgreSQL](../../tests/db/postgres-legacy-email-grants.test.js)

## Conciliação dos leads ligados ao histórico de e-mail

Execute `reconcileLegacyEmailLeads({ pool, auditPool, keyProvider }, directory, manifest, { workspaceId, batchSize })` com os arquivos de e-mail e da caixa de entrada migrados. Use o tamanho de lote da carga de contatos e a mesma cópia congelada. A sessão de auditoria atesta a base e compara as mensagens, as caixas, os contatos, os checkpoints e a atividade dos titulares antes e depois da conferência.

O estado `corroborated` exige mensagem igual à cópia aceita, endereço autenticado da caixa, correspondência de e-mail exata e única, evidência consistente de criação do lead e lote de contatos autenticado. O campo `historicalBinding: 'unrecorded'` indica que o instante em que a associação ocorreu é desconhecido. Fusões, reutilização de ID, data legada imprecisa ou criação do lead posterior ao registro da mensagem ficam disponíveis para revisão. Uma captura legítima também pode ficar pendente quando os horários do contato e do evento de criação divergem. Uma divergência de checkpoint interrompe a conciliação.

O relatório traz ordinais e códigos técnicos. Para reproduzi-lo, restaure os arquivos de e-mail e da caixa de entrada, seus checkpoints e os vínculos de identidade, depois repita a leitura com as chaves históricas da empresa. A entrega permanece pausada. [Conciliação](../legacy-email-leads.js) · [Ensaio PostgreSQL](../../tests/db/postgres-legacy-email-leads.test.js)

## Conciliação das respostas no histórico de e-mail

Execute `reconcileLegacyEmailReplies({ pool, auditPool, keyProvider }, directory, manifest, { workspaceId, batchSize })` do módulo `src/db/legacy/email-leads.js`. Use a mesma cópia congelada e o tamanho de lote da carga de contatos. A conciliação usa a auditoria das mensagens, caixas e contatos e as mesmas provas de lead na empresa solicitada.

O estado `corroborated` identifica uma referência individual exata na mesma caixa e um vínculo de lead sustentado nas duas mensagens. A data da mensagem referenciada deve preceder a data da resposta, e a ordem de registro deve ser compatível. A comparação preserva o fuso explícito e até nove casas fracionárias. A busca de colisões inclui o histórico de origem que ficou pendente no arquivo. O relatório informa o ordinal da mensagem de referência quando a evidência é corroborada.

Ausência de cabeçalho histórico, formato fora do conjunto reconhecido, colisão, autoassociação, referência em outra caixa, lead distinto ou arquivo incompleto recebem códigos técnicos. A entrega permanece pausada. Reproduza a evidência após restaurar e-mail, caixa de entrada, checkpoints e identidade com as chaves históricas. [Evidência de resposta](../email-reply-evidence.js) · [Ensaio PostgreSQL](../../tests/db/postgres-legacy-email-replies.test.js)

## Conciliação das coordenadas remotas de e-mail

Execute `reconcileLegacyEmailRemoteCoordinates({ pool, auditPool, keyProvider, platformPool, platformKeyProvider }, directory, manifest, { workspaceId, asOf })` após carregar as caixas, os cursores e as mensagens. A prova de uma caixa nativa ativa também usa a concessão OAuth arquivada. Quando a concessão referencia um aplicativo central, informe as portas da custódia da instalação. Use o mesmo `asOf` em milissegundos UTC para comparar a disponibilidade da concessão após restauro.

No IMAP, a prova usa a mesma caixa, pasta, UID e geração UIDVALIDITY. A comparação reconhece representações decimais equivalentes e desconsidera maiúsculas e minúsculas apenas em `INBOX`. Colisões são contadas na origem inteira, inclusive quando um registro ficou fora do arquivo. Geração desconhecida ou divergente, UID acima do cursor e mudança da caixa após o registro da mensagem ficam pendentes. [IMAP4rev2](https://www.rfc-editor.org/rfc/rfc9051.html)

Nas caixas nativas, a referência exata é vinculada ao provedor, ao cursor e à concessão da mesma caixa. A auditoria verifica a mesma base e confere as dependências antes e depois da autenticação. O estado `corroborated` descreve as coordenadas do arquivo. O campo `historicalEndpoint: 'unrecorded'` registra que o destino remoto histórico não foi documentado. Sincronização, envio e ativação nativa permanecem pausados.

Restaure os arquivos de e-mail e OAuth, os checkpoints e os vínculos de identidade para reproduzir o relatório com as chaves históricas. Pastas, identificadores e valores de continuação permanecem dentro da leitura privada. [Conciliação](../legacy-email-remote.js) · [Ensaio PostgreSQL](../../tests/db/postgres-legacy-email-remote.test.js)

## Conciliação do envio histórico de e-mail

Execute `reconcileLegacyEmailDelivery` com as mesmas portas e seleção da conciliação das coordenadas remotas. O relatório distingue o estado gravado na origem em `recordedDelivery`, o estado corroborado após autenticar o arquivo em `delivery` e o registro de cópia do aplicativo em `recordedCopy`. `sending` vira `interrupted` no relatório, com revisão pendente. A ocorrência de cópia ou de posição remota com falha, interrupção ou incerteza fica pendente por divergência.

Uma cópia distinta precisa de coordenadas corroboradas, saída pelo endereço da caixa, identificador exato e único entre os candidatos da mesma caixa, destinatários, assunto, texto e referência de resposta equivalentes e cronologia compatível. Leads explícitos diferentes e anexos em registros distintos exigem revisão. A posição aplicada à própria linha de aceite é registrada como pendência porque a sincronização legada podia atualizar pasta e UID preservando o conteúdo local. Uma cópia registrada como `stored` pode ser relatada como registro histórico do aplicativo, com alcance distinto de uma observação remota corroborada.

O estado `sent_observed` descreve um registro histórico de saída com posição remota corroborada. O campo `historicalSentFolder: 'unrecorded'` indica que o papel histórico da pasta continua desconhecido. A parte de recuperação deve tratar o resultado como evidência de arquivo, com entrega ao destinatário ainda sem prova. O relatório usa ordinais e códigos técnicos. Restaure os mesmos arquivos e use as chaves históricas e o mesmo `asOf`. Envio, publicação, sincronização e ativação nativa permanecem pausados. [Conciliação](../legacy-email-remote.js) · [Ensaio PostgreSQL](../../tests/db/postgres-legacy-email-delivery.test.js)

## Ensaio de recuperação do arquivo de e-mail

Execute `verifyLegacyEmailRecovery({ pool, auditPool, keyProvider, legacyCustody, platformPool, platformKeyProvider }, directory, manifest, { workspaceId, asOf, batchSize })` na base isolada que recebeu o restauro. Preserve a cópia SQLite aceita e a custódia das caixas na origem. Use o mesmo plano de contato e tamanho de lote, com padrão de 100, e fixe `asOf` em milissegundos UTC nas duas execuções. Forneça as chaves históricas de e-mail, contatos e OAuth. As aplicações OAuth centrais exigem o pool e as chaves separadas da instalação.

A auditoria no papel `crm_backup` exporta um snapshot PostgreSQL. As conexões dos repositórios provam que usam a mesma base e importam o mesmo snapshot em transações somente leitura. Cada leitura de origem usa o manifesto aceito. Uma gravação concorrente aparece na próxima verificação. Para comparar o resultado após o restauro, conserve os arquivos de e-mail e OAuth, os contatos e seus índices, os checkpoints e os vínculos de identidade. [Snapshots no PostgreSQL 18](https://www.postgresql.org/docs/18/sql-set-transaction.html)

`archive.archived` indica os ordinais autenticados no ensaio. `findings` registra ausências, divergências e estados inconclusivos por tipo, etapa e ordinal. `verified_paused` indica que a verificação terminou sem pendências para a empresa selecionada. `requires_review` mantém as pendências visíveis junto com o arquivo autenticado. `not_applicable` cobre uma empresa sem o arquivo de e-mail na origem. Uma prova incompatível ou uma falha de custódia interrompe a decisão com erro técnico e sem conteúdo privado. A verificação mantém entrega, publicação, envio, sincronização, renovação e ativação pausados. [Verificador de recuperação](../legacy-email-recovery.js) · [Ensaio PostgreSQL](../../tests/db/postgres-legacy-email-remote.test.js)

## Inventário das execuções legadas de automação

Execute `inventoryLegacyWorkflows(directory, manifest)` sobre a cópia SQLite aceita. O inventário confere `workflows.sqlite`, a caixa de entrada e o catálogo de canais da mesma empresa. Ele usa o grafo gravado na execução, a definição disponível e os registros técnicos do motor. O relatório traz estados, ordinais e códigos de revisão. Grafos, textos, contexto, identificadores privados e tokens ficam fora do relatório. A leitura mantém os workers e os efeitos pausados.

`closed` identifica uma execução encerrada no legado. `effect_uncertain` retém interrupções e indícios de efeito sem resultado comprovado, inclusive um cancelamento ocorrido enquanto o worker aguardava a confirmação de envio. `requires_review` retém vínculos inconsistentes, definição alterada, registro de espera incompatível ou espera de IA. Uma empresa com a definição legada e sem tabela de execuções fica com `runSource: 'unrecorded'`.

`wait_corroborated` descreve um ponto de espera sustentado pelo arquivo. A abertura e os passos registrados precisam corresponder à execução. No temporizador, o log identifica o bloco de espera e a execução grava o bloco seguinte, que pode ser vazio no fim do fluxo. No menu, o log de envio corresponde ao próprio bloco que aguarda a resposta. O contato precisa de evidência de criação no mesmo inbox. O canal atual precisa ser compatível com o histórico de alterações registrado. Um destinatário WhatsApp identificado por LID exige rota no mesmo canal.

Um log de efeito incerto sem execução vinculada fica pendente no ordinal do fluxo. Reservas de webhook em `workflow_events` podem existir sem uma execução ou um log associado. A recuperação dessas reservas exige conciliação específica antes de reabrir a entrada. Antes de retomar um efeito, o executor precisa validar a autorização e o estado vigente do destino. [Inventário](../legacy-workflows.js) · [Ensaio com o motor real](../../tests/db/legacy-workflows.test.js)

## Carga e restauro das definições de automação

Execute `importLegacyWorkflowDefinitions({ pool, auditPool, keyProvider }, directory, manifest, { workspaceId })` na base isolada. O papel `crm_runtime` grava o arquivo e o checkpoint na mesma transação. O papel `crm_backup` confere as duas coleções na mesma base. A carga exige o checkpoint de identidade da empresa e usa a finalidade de cifra `workflow-definition`. Definições incompatíveis ficam pendentes por ordinal.

O envelope conserva identificador, nome, condição do gatilho, grafo normalizado pelo mesmo validador do motor, ligação histórica de canal e datas. URLs, cabeçalhos e textos ficam cifrados. A carga registra a condição de habilitação histórica e mantém gatilhos e efeitos pausados. A credencial de entrada da tabela legada fica sob custódia na origem. Um fluxo de webhook recebe o estado técnico `rotation_required` para registrar que a entrada precisa ser reprovisionada antes do corte.

Inclua `crm.workflow_definitions`, `crm.import_batches` e `crm.imported_memberships` na cópia lógica. Depois do restauro, repita a carga com o mesmo manifesto e as chaves históricas. Use `withArchivedWorkflowDefinition({ pool, keyProvider }, selection, callback)` no processo autorizado para verificar os bytes recuperados. A seleção inclui empresa, manifesto, plano `workflowPlanSha256` e ordinal. O buffer emprestado é limpo ao terminar o callback. Uma carga interrompida preserva os lotes confirmados. O lote interrompido é revertido junto com seu checkpoint. [Migração](034-workflow-definitions.sql) · [Ensaio PostgreSQL](../../tests/db/postgres-workflow-definitions.test.js)

## Carga e restauro das execuções de automação

Execute `importLegacyWorkflowRuns({ pool, auditPool, keyProvider }, directory, manifest, { workspaceId })` após arquivar as definições da mesma empresa. O leitor usa as cópias aceitas de automação, inbox e canais e aplica o inventário aos registros da execução. O vínculo ao envelope da definição inclui empresa, identidade, plano, ordinal, versão, chave e impressão digital com os estados autenticados. A carga também compara a definição recuperada com a definição da origem aceita antes de arquivar uma execução.

A finalidade `workflow-run` protege identificadores, grafo executado, posição, prazo, contexto e referências. Estado legado e disposição para recuperação são autenticados separadamente. Uma execução com definição alterada pode manter o grafo original como evidência cifrada e continuar pendente de revisão. Execuções sem definição comprovável ou com payload incompatível ficam pendentes por ordinal. Workers e efeitos permanecem pausados.

Inclua `crm.workflow_runs`, `crm.workflow_definitions`, `crm.import_batches` e `crm.imported_memberships` no backup. Repita a carga restaurada com o mesmo manifesto e as chaves históricas da definição e da execução. `withArchivedWorkflowRun` autentica os dois envelopes antes de emprestar o buffer no callback de recuperação. [Migração](035-workflow-runs.sql) · [Ensaio PostgreSQL](../../tests/db/postgres-workflow-runs.test.js)

## Conciliação dos recebimentos e efeitos da automação

Execute `inventoryLegacyWorkflowEvents(directory, manifest)` sobre a cópia aceita. O inventário verifica as reservas de entrada, de execução e de webhook, junto aos logs do motor e às mensagens de entrada da mesma empresa. A reserva de execução exige a mesma definição, contato, conta e data gravada na transação, com único candidato e log de abertura compatível. A reserva de webhook também precisa da mensagem de entrada que corresponde àquela execução e à cronologia registrada. Colisões, falta de registro ou vínculo incompatível ficam em revisão.

Uma reserva de entrada pode ter mensagem correspondente na caixa de entrada e continuar com o processamento pendente. O log de envio ou ação externa registra o relato local do motor. A confirmação do provedor exige evidência própria. Na falha de entrada de um webhook, o motor grava a incerteza do fluxo com `run_id` vazio e devolve a falha original. Se o SQLite recusar a gravação do diagnóstico, o processo emite uma mensagem técnica sem conteúdo do cliente e mantém a reserva. Uma reserva sem execução comprovada fica pendente, mesmo quando o adaptador conseguiu gravar a mensagem antes de falhar. O relatório usa ordinais e códigos técnicos. Chaves de evento, identificadores, endereços e texto dos logs permanecem na leitura privada. Entradas, workers e efeitos ficam pausados durante a conciliação. [Inventário](../legacy-workflows.js) · [Ensaio com o motor real](../../tests/db/legacy-workflow-events.test.js)

### Arquivo cifrado das reservas e evidências de automação

Depois de arquivar identidades, definições e execuções, use `importLegacyWorkflowEvents({ pool, auditPool, keyProvider }, directory, manifest, { workspaceId })` com a mesma cópia aceita. Cada entrada tem um envelope `workflow-event-evidence` e um checkpoint de um registro no domínio `evidencias-automacao`. O ordinal do arquivo numera primeiro as reservas por chave legada e depois os logs por ID. O ordinal de origem acompanha cada registro para correspondência com o inventário. A carga cifra a chave de reserva, os campos originais do log e a avaliação. O relatório expõe somente escopo, ordinais, estados e códigos técnicos.

Um vínculo `archived` autentica os envelopes da execução e da definição e confere os dois com a origem durante a carga. `source_only` indica que o inventário encontrou uma associação sem um envelope de execução utilizável. `unlinked` mantém uma reserva ou observação sem associação comprovada a uma execução. As duas últimas situações permanecem pausadas e disponíveis para revisão quando o conteúdo foi admitido. Se o arquivo da execução estiver pendente ou o conteúdo original exceder os limites, o relatório aponta o ordinal em `pending`. Preserve a cópia aceita enquanto houver pendências. Uma interrupção reverte o registro e o checkpoint do lote atual. Repetir a carga sobre a mesma cópia autentica os lotes confirmados.

Inclua `crm.workflow_event_evidence`, `crm.workflow_runs`, `crm.workflow_definitions`, `crm.import_batches` e `crm.imported_memberships` no backup. Preserve as chaves históricas dos três tipos de envelope. Com `withArchivedWorkflowEvent` e a seleção de empresa, manifesto, `workflowPlanSha256` e ordinal do arquivo, o callback autorizado recebe os bytes autenticados durante seu uso. A restauração mantém entradas, workers e efeitos pausados. `effect_reported` mantém pendente a confirmação do provedor. [Migração](036-workflow-event-evidence.sql) · [Ensaio PostgreSQL](../../tests/db/postgres-workflow-events.test.js)

### Inventário dos canais de WhatsApp

Use `inventoryLegacyWhatsApp(directory, manifest)` sobre a cópia aceita. O leitor reaproveita a prova de origem da automação e confere catálogo, seleção padrão, vínculos de mensagens, agendamentos e escopos de destinatário por empresa. O catálogo usa ordinais e as referências históricas usam contagens por código. Mensagens de provedores podem anteceder o cadastro do canal, pois a referência explícita mostra a rota pela qual o histórico entrou. Uma conta sem canal explícito, um destinatário ambíguo ou um agendamento incompatível com a criação do canal fica em revisão.

O indicador `present_unverified` descreve a presença de um arquivo regular e não vazio no local esperado para um canal do catálogo ou para a sessão primária antiga. A observação de metadados ocorre durante a leitura e os bancos SQLite continuam vinculados ao manifesto aceito. A funcionalidade da sessão e o vínculo da credencial com uma conta dependem do procedimento autorizado de pareamento no corte. Os conectores e os efeitos permanecem pausados. [Inventário](../legacy-whatsapp.js) · [Ensaio com duas empresas](../../tests/db/legacy-whatsapp.test.js)

### Arquivo cifrado da configuração dos canais

Depois da carga de identidades, execute `importLegacyWhatsAppChannels({ pool, auditPool, keyProvider }, directory, manifest, { workspaceId })` com a cópia aceita. O catálogo cifra IDs locais, nomes, contas, datas e os estados históricos de pausa e arquivamento. A seleção padrão tem seu próprio envelope e, quando comprovada, referencia pelo ordinal o envelope exato do canal elegível. Catálogo e seleção compartilham a mesma sessão de auditoria. Uma conta ativa ambígua, uma configuração fora do formato ou uma seleção arquivada fica sinalizada para revisão. A retomada autentica os checkpoints confirmados e volta ao lote que faltou.

Inclua `crm.whatsapp_channels`, `crm.whatsapp_channel_selections`, `crm.import_batches` e `crm.imported_memberships` na cópia lógica. Preserve as chaves históricas `whatsapp-channel` e `whatsapp-channel-selection`. `withArchivedWhatsAppChannel` usa empresa, manifesto, `channelPlanSha256` e ordinal. `withArchivedWhatsAppDefault` usa a mesma seleção da origem com o ordinal 1. Os callbacks autorizados recebem os bytes autenticados durante o uso. A recuperação mantém conexões e efeitos pausados. As credenciais de sessão continuam sob custódia para o procedimento de pareamento. [Migração](037-whatsapp-channel-catalog.sql) · [Ensaio PostgreSQL](../../tests/db/postgres-whatsapp-channels.test.js)

### Inventário da configuração e das filas de IA

Use `inventoryLegacyAi(directory, manifest)` sobre a cópia aceita. O leitor cruza agentes, ações e blocos de automação da mesma empresa. A configuração antiga de `auto_configs` tem estado próprio, e `migration_recorded` descreve o vínculo persistido pela migração anterior. Um agente ausente, um vínculo de outra origem ou um schema incompleto fica registrado para revisão. O conhecimento dos agentes aparece em contagens. O relatório usa ordinais e códigos técnicos. Prompts, modelos selecionados, destinos, chaves e conversas permanecem na cópia privada.

`protected_unverified` descreve um envelope com formato reconhecido. A carga privada deverá autenticar os envelopes com as chaves e vínculos da origem. `environment_unverified` aponta a possibilidade de configuração externa da empresa original. Os processos de recuperação tratam uma confirmação pendente como revisão e um trabalho interrompido ou com resultado persistido como efeito incerto. Uma revisão da fila sem histórico suficiente também fica pendente. As leituras do inventário ocorrem com geração, ações e workers pausados. [Inventário](../legacy-ai.js) · [Ensaio com duas empresas](../../tests/db/legacy-ai.test.js)

### Arquivo cifrado das configurações dos agentes

Depois da carga de identidades, execute `importLegacyAiAgents({ pool, auditPool, keyProvider }, directory, manifest, { workspaceId })`. O arquivo cifra nome, instruções, treinamento, parâmetros e vínculos históricos de provedores, ações e materiais. Configurações antigas de `auto_configs.ai` mantêm campos e posições do formato de origem. Os estados de seleção `selected`, `ambiguous` e `unverified` descrevem a configuração histórica. Vínculos de migração conflitantes ficam em revisão e os recursos referenciados aguardam recuperação e validação próprias.

O ordinal do arquivo usa a posição no catálogo de agentes. Para a configuração histórica, ele soma o tamanho desse catálogo à posição em `auto_configs`. Assim posições ocupadas por automações sem configuração de IA podem ficar vazias. `withArchivedAiAgent` abre os bytes autenticados no callback autorizado usando empresa, manifesto, `aiAgentPlanSha256` e ordinal. Inclua `crm.ai_agent_configurations`, `crm.import_batches` e `crm.imported_memberships` no backup e preserve as chaves históricas `ai-agent-configuration`. A recuperação mantém geração, ações e efeitos pausados. [Migração](038-ai-agent-configurations.sql) · [Ensaio PostgreSQL](../../tests/db/postgres-ai-agent-archive.test.js)

### Arquivo cifrado das definições de ações de IA

Depois da carga de identidades, execute `importLegacyAiActions({ pool, auditPool, keyProvider, legacyCustody }, directory, manifest, { workspaceId })`. O adaptador de custódia empresta um Buffer de 32 bytes por `getLegacyAiActionKey({ workspaceId, sourceManifestSha256 })` para a origem aprovada. O leitor usa uma cópia temporária da chave, que é apagada ao encerrar a leitura, e autentica o envelope original com o contexto da empresa. A cópia aceita fixa os identificadores, nomes e datas. O envelope de destino autentica a empresa, o manifesto, o ordinal e o checkpoint. Definições ilegíveis, divergentes ou sem chave custodiada ficam pendentes por ordinal.

Destinos HTTPS aguardam autorização de uso. A revisão autenticada do HTTPS conserva a ordenação histórica dos cabeçalhos aplicada pelo ambiente de origem. Para ações nativas, os códigos `calendar_*` e `owner_unverified` descrevem as provas disponíveis na agenda e nas permissões da cópia. Uma escrita em agenda externa permanece pendente de verificação. Execuções, confirmações, conectores e efeitos ficam pausados.

Inclua `crm.ai_action_definitions`, `crm.import_batches` e `crm.imported_memberships` no backup e preserve as chaves históricas `ai-action-definition`. `withArchivedAiAction` abre os bytes no callback autorizado usando empresa, manifesto, `aiActionPlanSha256` e ordinal. A reexecução da carga verifica a origem com a chave custodiada. A leitura dos envelopes recuperados usa as chaves históricas do destino. [Migração](039-ai-action-definitions.sql) · [Ensaio PostgreSQL](../../tests/db/postgres-ai-action-archive.test.js)

### Conciliação das execuções e confirmações de ações de IA

Use `reconcileLegacyAiActionHistory(directory, manifest, { workspaceId, custody, asOf })` com a cópia aceita e o mesmo adaptador de custódia das definições. O instante de referência em milissegundos torna repetível o relatório de expiração. O leitor confere a unicidade do identificador e do turno, a composição da chave de deduplicação, o estado, a cronologia e o resultado protegido. Um fingerprint comum a definições diferentes, a reutilização de nonce no cofre e um envelope que falha na autenticação ficam sinalizados. Confirmações mostram se há uma execução candidata pelo fingerprint e pelo período em que foram emitidas. Uma confirmação de cliente fica sob revisão mesmo quando o prazo ainda está aberto.

O AES-GCM legado autentica o envelope sob a chave da empresa. O manifesto fixa a cópia aceita. Uma definição atual pode ter sido atualizada depois da execução, e os registros antigos deixam a revisão executada indeterminada. Os estados `definition_revision_unrecorded` e `definition_updated_after_run` conservam essa distinção. Um resultado incerto ou interrompido permanece pausado. O relatório expõe ordinais, estados e códigos, incluindo a situação da custódia. A leitura privada empresta os bytes autenticados ao callback de recuperação durante seu uso e apaga o buffer quando ele termina. [Leitor](../legacy-ai-action-history.js) · [Ensaio](../../tests/db/legacy-ai-action-history.test.js)

### Arquivo cifrado das execuções de ações de IA

Depois da carga de identidades, execute `importLegacyAiActionRuns({ pool, auditPool, keyProvider, legacyCustody }, directory, manifest, { workspaceId })`. A migração 041 grava um registro cifrado e um checkpoint por execução admitida. Identificadores, resultados, datas e chaves de deduplicação ficam no envelope. Empresa, identidade importada, manifesto, plano, ordinal e estados históricos autenticam o destino. A evidência `workspace_only` registra o alcance do envelope legado e estados como `definition_missing` e `definition_revision_unrecorded` conservam a proveniência. Ações, workers e efeitos permanecem pausados, inclusive após o restauro.

O relatório expõe os ordinais que ainda exigem revisão e os estados autenticados. Preserve a cópia aceita enquanto houver pendências, inclusive as confirmações de clientes. O envelope de uma execução pode conter um resultado histórico `confirmation_required`. As confirmações pendentes e seus argumentos ficam sob custódia no SQLite e exigem revisão própria.

Inclua `crm.ai_action_run_history`, `crm.import_batches` e `crm.imported_memberships` no backup e preserve as chaves históricas `ai-action-run-history`. Use `withArchivedAiActionRun` com empresa, manifesto, `aiActionRunPlanSha256` retornado pela carga e ordinal para conferir os bytes no callback autorizado. Execute `python tests/smoke/postgres-context.py --ai-action-run-only` para provar interrupção, concorrência, isolamento e restauro. [Migração](041-ai-action-run-history.sql) · [Ensaio PostgreSQL](../../tests/db/postgres-ai-action-run-archive.test.js)

### Arquivo cifrado da configuração dos provedores de IA

Depois da carga de identidades, execute `importLegacyAiProviders({ pool, auditPool, keyProvider, legacyCustody }, directory, manifest, { workspaceId })`. A custódia empresta um Buffer de 32 bytes por `getLegacyAiProviderKey({ workspaceId, sourceManifestSha256 })`, selecionado para a origem aprovada. A credencial conservada fica cifrada com o identificador do provedor. O destino vincula o envelope ao ordinal fixo do catálogo, à empresa, ao manifesto, à identidade e ao checkpoint.

`vault_unbound` indica que o AES-GCM autenticou o conteúdo com a chave custodiada. O formato legado compartilha o cofre com conversas de teste e limita a prova criptográfica aos bytes abertos com a chave. O leitor sinaliza caixas repetidas que encontrar em outro provedor ou em conversas da cópia. A carga trabalha com os dados da cópia aceita. Antes de qualquer uso, uma nova validação deve comprovar o vínculo entre credencial, conta, empresa e provedor.

Uma desativação explícita prevalece no arquivo, inclusive quando falta a chave de origem ou há credencial residual. O estado `recorded_disable` registra o bloqueio de fallback. Uma credencial residual fica em revisão na origem. Na empresa de origem, `provider_environment_unverified` indica falta de credencial armazenada em um catálogo legível e `provider_source_missing` indica ausência do banco. Esses estados aguardam conciliação antes de qualquer fallback. Provedores, geração e efeitos ficam pausados.

Inclua `crm.ai_provider_configurations`, `crm.import_batches` e `crm.imported_memberships` no backup e preserve as chaves históricas `ai-provider-configuration`. `withArchivedAiProvider` abre os bytes no callback autorizado com empresa, manifesto, `aiProviderPlanSha256` e ordinal. A leitura recuperada requer a chave histórica do destino. A reexecução da carga confere a origem e requer custódia das credenciais de origem admitidas. [Migração](040-ai-provider-configurations.sql) · [Ensaio PostgreSQL](../../tests/db/postgres-ai-provider-archive.test.js)

## Ensaio integrado de migração

`python tests/smoke/postgres-context.py --cutover-only` usa uma instalação sintética com duas empresas. A caixa, os anexos, o histórico comercial, os canais de WhatsApp e os registros de automação usam o mesmo manifesto aceito. O teste copia as tabelas pelo papel de backup e os objetos cifrados para diretórios separados, lê mensagens e mídia com chaves históricas e reconcilia os checkpoints após o restauro. A suíte PostgreSQL da CI também executa esse ensaio.

O aceite do corte também exige testar a transferência de escrita no runtime, a recuperação de efeitos incertos e a reversão após gravações no destino. Os domínios ainda fora da amostra usam as evidências dos ensaios por domínio até entrarem na mesma execução. [Plano do marco](../../.planning/phases/04-migracao/04-75-PLAN.md)

### Confirmação do envio manual

O produtor e o executor do caminho PostgreSQL usam `createSendIntentRepository` com o mesmo gravador transacional `recordConfirmation`. A intenção cifrada fixa a obrigação de registrar o histórico. O gravador recebe a transação e os dados autenticados da mensagem e devolve `{ contactId, messageId }` da gravação. O histórico e o recibo são confirmados juntos. Uma tentativa iniciada que perde a confirmação fica em conciliação. Reapresentar o recibo da mesma tentativa permite fechar o histórico uma vez, após verificar empresa, canal, conta e lead.

O teste usa o repositório de mensagens do PostgreSQL e um recibo sintético controlado. A ativação da rota depende da autorização atual pelo destino, do controle sobre a mudança de escritor e de um caminho autorizado para recuperar evidência de entrega. A reversão deve preservar mensagens já confirmadas no PostgreSQL. [Ensaio](../../tests/db/postgres-send-reconciliation.test.js)

O ensaio HTTP conecta a rota real de resposta do lead à porta `createDurableManualSend` em duas empresas sintéticas. O cliente envia `Idempotency-Key` com UUID e conserva a chave ao repetir o mesmo texto. A repetição vincula empresa, ator, lead, texto e canal solicitado. Uma tentativa confirmada devolve o recibo original mesmo com o destino offline. Uma tentativa incerta fica em conciliação. Após parar o escritor PostgreSQL, o ensaio aplica ao SQLite as mensagens confirmadas com seus recibos e reabre o servidor para verificar a exibição. [Ensaio HTTP](../../tests/db/postgres-http-history.test.js)

O transporte de demonstração aceita texto e anexos. O alocador de ID usa bloqueio transacional por empresa e números compatíveis com a interface. A transição precisa congelar a importação legada e garantir esse alocador para todos os escritores de mensagens no PostgreSQL.

### Inicialização do escritor em ensaio

Use uma cópia sintética em Linux ou Compose, com saída externa bloqueada. Encerre todos os processos que usam o diretório de dados, inclusive a versão anterior do servidor e ferramentas de manutenção, antes de trocar a revisão e importar a cópia aceita. Em Linux, servidor, importadores integrados, recuperação e reversão usam `flock` no arquivo privado `.crm-runtime-writer.lock`. Use um volume local de propriedade da conta do CRM, com a escrita restrita. Reserve um diretório independente para processos nativos Windows, que usam a trava SQLite legada. Mova dados entre plataformas com ambos os escritores parados.

O marcador privado `postgres-demo-writer.json` fica no `DATA_DIR`, com permissão `0600` e dono igual ao processo do CRM. Informe `host`, `port`, `database`, `password`, `keyId` e `secret`. O segredo sintético requer 32 bytes em base64url e a mesma derivação de chaves da carga. A conexão usa o papel `crm_runtime`. Para consultar anexos já importados, informe também `objectDirectory` com o caminho absoluto do volume protegido. Use `CRM_DEMO_POSTGRES=1`, `WHATSAPP_ENABLED=0`, bind loopback e o mesmo `CRM_OWNER_EMAIL` sintético já provisionado. Mantenha a origem pública desativada.

Com o servidor parado, execute `node src/server.js --import-demo-auth-identity` antes dos comandos do inbox. A migração 047 carrega a cópia sintética de `auth.sqlite` em uma transação, confere o proprietário e exige endereços `.test`. Quando a origem usa WebAuthn, siga a configuração de importação descrita abaixo. O comando lê o arquivo de origem sem alterá-lo. A repetição autentica e compara catálogo, identidades e vínculos. Para ensaiar uma cópia diferente, prepare uma base de destino própria. [Identidades](047-auth-identity.sql)

Depois de importar os contatos, pare o servidor e execute `node src/server.js --import-demo-inbox-authority` com o marcador e o ambiente de demonstração. A migração 044 mantém atribuição e supressão cifradas sob RLS. A importação confere canal e endereço do contato autenticado no PostgreSQL e verifica as linhas repetidas. A rota e o executor consultam a autoridade no PostgreSQL. Inclua `crm.inbox_contact_authority` no backup e preserve a chave histórica `inbox-contact-authority`.

Com o escritor ainda parado, use `node src/server.js --index-demo-inbox-media` para preencher as referências da migração 045. O comando autentica o envelope de cada mensagem e confere a associação do objeto no PostgreSQL. O escritor exige a indexação dos anexos dos contatos habilitados no ensaio. Novos envios gravam a referência na transação da confirmação. Inclua `crm.inbox_media_refs` no backup junto das mensagens, referências e objetos cifrados.

A trava PostgreSQL e as transações do inbox do ensaio usam a mesma conexão. Perder a conexão encerra o servidor. Com `auth.sqlite` e o arquivo SQLite do inbox padrão indisponíveis, o ensaio autenticou usuários, leu perfis, histórico e o quadro de leads de demonstração, enviou uma resposta e baixou anexos importados e criados no PostgreSQL. O quadro consulta atribuições e vínculos cifrados, usa o catálogo importado e exibe a prévia somente com permissão de inbox. Leads sem vínculo comercial aparecem em **Sem etapa**. O quadro lê em lotes internos e devolve uma resposta única. A ampliação para carteiras de produção exige paginação externa e verificação de capacidade. Edição dos funis, demais rotas de negócio e executores externos seguem em migração. [Ensaio HTTP](../../tests/db/postgres-http-history.test.js)

A migração 046 guarda o hash do cookie de sessão e cifra usuário, empresa, versão do acesso e vencimento. A sessão tem duração de 12 horas. A troca de empresa conserva o prazo original e invalida o cookie anterior na mesma transação. Qualquer revisão do vínculo ou troca da credencial vinculada exige novo login. O pool de sessões usa conexões separadas para revalidar o acesso durante as transações do inbox. A migração 047 guarda o hash scrypt e seu salt em um envelope cifrado e usa HMAC para localizar o e-mail. Os vínculos e nomes das empresas também ficam cifrados. O contador PostgreSQL limita tentativas por rede de origem e por identidade. O servidor limpa sessões e contadores vencidos em lotes. Contas conectadas, convites e WebAuthn seguem em migração. [Sessões](046-auth-sessions.sql)

Inclua `crm.auth_identity`, `crm.auth_workspace_catalog` e `crm.auth_workspace_membership` no backup. Preserve as chaves de `auth-identity`, `auth-workspace`, `auth-membership` e `auth-email-index`. Exclua os dados transitórios com `pg_dump --exclude-table=crm.auth_sessions --exclude-table=crm.auth_login_attempts`. As migrações criam essas tabelas vazias no destino.

A migração 048 habilita a consulta da equipe e a edição de nome, função, permissões e acesso no ensaio. A API repete a autorização da sessão na transação de edição. A revisão do vínculo e a trilha cifrada de autoria, horário e estados anterior e posterior são gravadas juntas. A autorização consulta a revisão mais recente da trilha para impedir que um envelope antigo reative acessos. A tela exibe os controles de edição e oculta o fluxo de convites, que segue em migração. Importações a partir da 048 preservam a ordem por data de criação do vínculo. Vínculos importados pela 047 continuam legíveis e usam o identificador quando a data está ausente. Inclua `crm.auth_membership_history` no backup e preserve a chave histórica `auth-membership-history`. [Auditoria de vínculos](048-auth-membership-history.sql)

Para importar uma instalação sintética com WebAuthn, pare o servidor SQLite, configure `CRM_REQUIRE_PRIVILEGED_MFA=1` e informe em `CRM_PUBLIC_ORIGIN` a mesma origem HTTPS `.test` registrada na cópia. Execute `node src/server.js --import-demo-auth-identity`. O proprietário precisa ter uma chave cadastrada para entrar após o corte. A importação grava identidade, política, credenciais e checkpoint no PostgreSQL em uma transação. Preserva identificadores, chaves públicas, contadores e datas. A repetição confere a cópia aceita e o conjunto de chaves e preserva contadores avançados pelo PostgreSQL. O importador verifica chaves públicas ES256 e RS256 e usa 2.048 bits como piso para RSA. [WebAuthn](049-auth-webauthn.sql) · [Perfil RS256](https://www.rfc-editor.org/rfc/rfc7518.html#section-3.3)

Inicie o escritor em loopback com a mesma origem. O modo importado exige o checkpoint e uma chave existente para cada conta privilegiada. Para ensaiar o cadastro inicial em uma instalação sintética separada, inclua `"webAuthnEnrollment": "synthetic"` no marcador privado. Essa modalidade admite cadastro inicial enquanto não houver checkpoint de importação. A ativação registra a origem e encerra as sessões prévias. Provas concluídas, canceladas ou substituídas ficam vinculadas a um registro de encerramento, e as tentativas têm limite por origem de rede e identidade.

Inclua `crm.auth_webauthn_policy`, `crm.auth_webauthn_credentials`, `crm.auth_webauthn_audit` e o checkpoint de `crm.import_batches` no backup. Preserve as chaves `auth-webauthn-credential` e `auth-webauthn-audit`. Além das exclusões transitórias anteriores, use `--exclude-table=crm.auth_webauthn_challenges`. O histórico de auditoria legado permanece na cópia de origem.

### 051 · Recuperação do titular

No escritor PostgreSQL de homologação, pare o processo e execute `node --env-file-if-exists=.env src/auth/reset.mjs --confirm` com a configuração do escritor ativo. Abra o link em `DATA_DIR/setup-private/first-access.txt` pela origem HTTPS configurada. O link vale por 30 minutos e exige uma chave WebAuthn já cadastrada. Uma nova emissão substitui a anterior. Se a entrega falhar, corrija o acesso ao diretório privado e repita o comando.

A senha vigente e as sessões continuam válidas durante a preparação. Após a prova, a mesma transação avança a revisão da senha cifrada, registra a prova e consome o link. As sessões anteriores e os desafios emitidos para a senha anterior perdem autorização. Preserve `crm.auth_identity` com a coluna `password_revision` no backup. Exclua `crm.auth_owner_recovery` com `--exclude-table=crm.auth_owner_recovery`. Retome uma recuperação interrompida emitindo um novo link no destino.

### 052 · Revisões de etapas comerciais

O catálogo carregado e seu manifesto continuam disponíveis para verificação. Edições, novas etapas e a ordem ativa ficam em `crm.pipeline_stage_history`, com uma revisão cifrada por funil, autoria e horário. A relação com o catálogo de origem é verificada por chave composta. A edição exige `pipeline.manage` revalidada na transação e recusa retirar etapas existentes com HTTP 409.

Inclua `crm.pipeline_stage_history` e a chave `pipeline-stage-history` no backup junto do catálogo e de seus checkpoints. O ensaio recusa o retorno ao SQLite quando já existem edições de etapas no PostgreSQL e aguarda a conciliação dessas revisões.

### 053 · Apresentação dos contatos

Com o CRM parado, execute `--import-demo-inbox-authority` novamente sobre a cópia aceita. A apresentação inicial grava etiquetas, estado de atendimento humano, rascunho e dados de criação na mesma transação que a importação ou conferência da autoridade do contato. O runtime exige a apresentação importada e lê o quadro e o detalhe do contato no PostgreSQL. Só o perfil com acesso à caixa de entrada vê o rascunho. A consulta do rascunho está disponível neste ensaio. O envio com consumo do rascunho depende da futura escrita deste estado.

Inclua `crm.inbox_contact_display` e a chave `inbox-contact-display` no backup. A carga recusa registros acima de 4 MiB com `INBOX_DISPLAY_LIMIT`.

### 054 · Reserva de identificadores de mídia

Com o CRM parado, repita `node src/server.js --index-demo-inbox-media` sobre a cópia aceita. O comando inventaria em cada empresa os IDs do SQLite que podem colidir com o intervalo reservado às novas confirmações PostgreSQL. O banco valida quantidade e hash do inventário antes de habilitar confirmações com mídia. Um diretório ausente sem contatos pode iniciar vazio. Um diretório ausente com contatos exige o checkpoint da carga.

Inclua `crm.inbox_legacy_media_ids` e seu checkpoint em `crm.import_batches` no backup. Se houver colisão na confirmação, a transação preserva o envio em conciliação com a tentativa já registrada.

### 055 · Histórico de agendamentos

Com o CRM parado, repita `node src/server.js --import-demo-schedules`. O comando autentica os contatos da cópia, grava os agendamentos históricos cifrados e confere o checkpoint em uma repetição. A fila operacional só recebe os agendamentos elegíveis selecionados pelo importador já existente. Revise ocorrências relatadas em `requiresReview` antes de promover a instalação.

O escritor consulta os estados vivos primeiro e completa a lista com a ordem histórica por data decrescente e ID crescente. A tela identifica os registros históricos e desabilita cancelamento nesses registros. Inclua `crm.inbox_schedule_history`, o checkpoint e a chave `inbox-schedule-history` no backup. As cópias SQLite são necessárias para a carga inicial ou o procedimento offline de conciliação.

### 056 · Edição de etiquetas locais

O escritor valida a sessão, a permissão `tags.manage` e o acesso ao contato dentro da transação. Inclusão e remoção usam a mesma chave normalizada do CRM. Cada mudança mantém uma revisão cifrada com autoria e horário. A apresentação original continua disponível para conferir a repetição da carga. Inclua `crm.inbox_contact_label_history` e a chave `inbox-contact-label-history` na restauração. A conciliação das revisões de etiquetas é exigida antes de retornar a um escritor legado.

### 057 · Nome e e-mail dos contatos

A escrita exige `leads.edit` e acesso ao contato conferidos na mesma transação. O registro original e seu índice continuam disponíveis para a verificação da carga. A consulta operacional usa a última revisão cifrada e o índice cego da mesma revisão. A remoção de e-mail tira o endereço da busca operacional. O histórico continua cifrado conforme a política de retenção da empresa.

Inclua `crm.inbox_contact_profile_history`, `crm.inbox_contact_email_index` e as chaves `inbox-contact-profile-history` e `contact-lookup` na restauração. O escritor de demonstração mantém um identificador de chave fixo. A futura rotação operacional precisa reindexar as revisões vigentes. A conciliação do perfil atualizado antecede qualquer retorno a uma versão legada.

### 058 · Rascunho consumido no envio

Uma resposta de texto pode consumir o rascunho importado quando o conteúdo coincide. A confirmação registra recibo, mensagem e consumo em uma transação. Se o navegador perde a resposta, ele mantém a chave de idempotência e o indicador de rascunho até confirmar o mesmo comando.

Inclua `crm.inbox_confirmed_drafts`, as mensagens, as intenções e as tentativas de envio na mesma cópia. Restaure esses registros juntos em uma transação. O marcador exige uma tentativa confirmada e uma mensagem de saída do contato. A conciliação dos rascunhos consumidos antecede qualquer retorno a uma versão legada.

A migração 050 permite consultar, cadastrar e revogar chaves pela Central de Contas do ensaio. O cadastro de reserva exige senha, sessão autenticada e uma prova nova de uma chave ativa antes de abrir o desafio de registro. A revogação exige senha e uma prova nova e conserva pelo menos uma chave ativa. A confirmação grava uma revogação permanente e a auditoria. Todas as sessões e os desafios anteriores do titular deixam de autorizar no PostgreSQL. A gestão de identidades conectadas e a recuperação de acesso continuam em migração. [Revogação WebAuthn](050-auth-webauthn-revocation.sql)

A intenção mantém os metadados e o SHA-256 no envelope SQL. Os bytes da intenção ocupam o subdiretório privado `outgoing` do volume, cifrados com autenticação por empresa, intenção e descritor. A chave de repetição do áudio compara o arquivo recebido, preservando a versão preparada na primeira tentativa. O objeto confirmado fica no volume principal e a referência é gravada com a mensagem e o recibo. No ensaio, a cópia cifrada em `outgoing` é mantida inclusive após a confirmação. A coleta segura de cópias confirmadas e órfãs exige comprovar o objeto definitivo e conservar operações incertas antes da promoção.

Para reverter a amostra, pare o escritor PostgreSQL e execute `node src/server.js --revert-demo-postgres` com a mesma configuração. O comando ocupa a trava de escrita e compara primeiro identidades, empresas e vínculos com `auth.sqlite`. Confere a sequência cifrada de cada vínculo alterado e bloqueia divergências que a trilha não explica. Também bloqueia tentativas abertas, evidência divergente, objeto indisponível ou colisão de ID. Autentica a mensagem, o recibo e os bytes e aplica os envios ausentes com os IDs originais no SQLite. Aplica as revisões de vínculo e invalida as sessões SQLite na mesma transação, além de limpar as sessões PostgreSQL. Uma repetição confere os arquivos já restaurados, reaproveita as revisões aplicadas e informa a quantidade de vínculos restaurados quando houver alterações.

Verifique as contagens e o histórico nas duas empresas antes de retirar o marcador e reiniciar o runtime SQLite. O comando mantém o marcador para preservar esse ponto de verificação. A operação comercial ainda exige autorização corrente, transição e retorno das demais filas e domínios. [Ensaio](../../tests/db/postgres-http-history.test.js)

### Agendamentos avulsos no escritor de demonstração

Com a migração 042 aplicada, a rota `POST /api/leads/:id/scheduled` aceita uma data futura e `Idempotency-Key`. A intenção cifrada autentica a data, o autor, o lead, o conteúdo e o indicador de agendamento. A transação insere também o vínculo estrutural com o contato. O compositor conserva a chave em memória para repetir o mesmo envio após uma falha, enquanto a conversa permanece aberta.

O executor periódico do ensaio reserva somente intenções vinculadas a um agendamento e compara o vínculo com o envelope antes de iniciar uma tentativa. Reavalia acesso do autor, escopo do lead, destino e supressão. Uma reserva pode ser cancelada até o início da tentativa. Uma associação incoerente fica bloqueada e fora da projeção da conversa. O ambiente de ensaio usa o transporte sintético.

A reversão importa a mensagem confirmada e preserva seus anexos. Uma intenção em aberto interrompe a reversão. Agendamentos criados no destino retornam ao SQLite com o mesmo UUID, estado terminal e anexo. Agendamentos cancelados ou bloqueados com anexo exigem o objeto preparado se ainda não houver cópia autenticada no SQLite. Inclua `crm.manual_scheduled_sends`, `crm.send_intents` e `crm.send_attempts` na mesma cópia lógica. [Migração](042-manual-scheduled-sends.sql) · [Ensaio HTTP](../../tests/db/postgres-http-history.test.js)

Com o escritor parado e o marcador privado provisionado, `node src/server.js --import-demo-schedules` concilia os agendamentos avulsos pendentes dos contatos demo. A migração 043 liga o ID original à intenção autenticada. O comando não inicia os workers e mantém o SQLite em leitura. O relatório informa importados, repetidos e casos em revisão. A repetição autentica o conteúdo já preparado. Se faltar um objeto sem tentativa, a cópia autenticada da origem pode repor seus bytes. Agendas que já estavam em envio ou incertas ficam para conciliação.

Na reversão, o comando confere em todas as empresas o vínculo e o conteúdo do agendamento original. Um envio confirmado restaura a mensagem e a situação `sent` do agendamento na mesma transação SQLite. Cancelamentos e bloqueios retornam no ID original e a execução repetida verifica o resultado. Campanhas, roteiros e outros efeitos aguardam a própria transição. [Vínculo legado](043-legacy-manual-schedule-links.sql) · [Ensaio HTTP](../../tests/db/postgres-http-history.test.js)

Para um novo corte com escrita após retornar ao SQLite, refaça a cópia de referência e reconcilie também a faixa numérica dos anexos. A reabertura do mesmo destino no ensaio verifica a leitura e a deduplicação dos UUIDs já devolvidos.

## Aplicação e reversão

`bootstrap.sql` provisiona os papéis sem login e o esquema em um banco dedicado. O perfil de teste o executa na inicialização do cluster. A identidade de migração aplica os arquivos numerados, registrados em ordem em `apply.sql`.

```sh
psql -X --single-transaction --set=ON_ERROR_STOP=1 --file=db/migrations/apply.sql
```

O comando usa a conexão provisionada para migrações. O lock transacional serializa executores e o histórico confirma as versões aplicadas. Uma falha reverte o DDL e o histórico da mesma execução. A repetição preserva as versões já registradas. Aplique novas alterações em arquivos com números novos.

Nesta etapa a reversão consiste em parar o projeto descartável. O banco em memória será recriado na próxima partida. Quando o PostgreSQL receber dados migrados, o corte exigirá um ponto de recuperação verificado e um plano que preserve escritas recebidas depois do corte.

### Empresas criadas no destino

A migração 059 cria a empresa, o vínculo protegido do fundador e o catálogo inicial no mesmo commit. A empresa nova mantém uma referência cifrada ao lote e ao hash original do catálogo. A verificação de partida autentica ambos junto ao vínculo do fundador. O replay do lote antigo conserva suas contagens e verifica as empresas criadas depois do corte separadamente. O ensaio exige WebAuthn e origem autorizada para criar empresas quando MFA está ativo. [Migração](059-auth-workspace-creations.sql) · [Ensaio HTTP](../../tests/db/postgres-http-history.test.js)

### Caixa de entrada e responsáveis

O escritor publica avisos de atualização por empresa. Cada conexão verifica o vínculo e agrupa avisos enquanto uma verificação está em curso. Troca de empresa, saída e revogação encerram as conexões afetadas. O executor também avisa quando concilia um envio vencido.

A migração 060 guarda o responsável vigente como uma revisão cifrada com autoria e valores anterior e novo. A atribuição congela o lote importado, limita o responsável a um membro ativo da empresa e altera a autorização usada pelo executor. A API relê a autoridade na transação de envio e cancelamento. O ensaio verifica que a delegação restringe a leitura e bloqueia envios agendados pelo responsável anterior. Inclua `crm.inbox_contact_assignments` no restauro. O retorno a uma cópia antiga é bloqueado enquanto houver revisões sem conciliação. [Migração](060-inbox-contact-assignments.sql) · [Ensaio HTTP](../../tests/db/postgres-http-history.test.js)

A migração 061 registra o movimento do Kanban dentro do mesmo funil. O movimento consulta o catálogo vigente na transação e mantém intacto o vínculo original. O histórico cifra a autoria, a etapa anterior e a nova, além do resultado comercial. Uma movimentação que depende de um catálogo revisado referencia a revisão exata. A leitura confere a presença da etapa e o ensaio rejeita um restauro que omite a revisão correspondente. [Migração](061-inbox-contact-stage-moves.sql) · [Ensaio HTTP](../../tests/db/postgres-http-history.test.js)

A migração 062 recebe mensagens do canal de demonstração e deduplica contatos por índice cego de endereço e empresa. A transação cria o contato quando necessário, registra responsável e etapa inicial e grava mensagem e política de envio cifradas. As referências deferidas unem a mensagem ao registro de recebimento. A política cumulativa preserva o opt-out mesmo após uma mensagem posterior. O ensaio restaura esses registros com as restrições ativas e recusa uma cópia que omite os recebimentos. Empresas criadas no destino registram inventários legados vazios ao receber o primeiro contato. [Migração](062-inbox-demo-contact-addresses.sql) · [Ensaio HTTP](../../tests/db/postgres-http-history.test.js)

A migração 063 estende o índice cego ao cadastro manual e à importação por telefone ou e-mail. Na partida, o servidor preenche índices faltantes a partir dos contatos cifrados no próprio PostgreSQL. Cadastros ambíguos de arquivos históricos ficam intactos e a tentativa retorna o erro de acesso genérico. Cada linha válida do formulário ou lote grava responsável, funil e origem em uma transação. O executor do ensaio continua aceitando apenas o canal de demonstração. [Migração](063-inbox-contact-capture.sql) · [Ensaio HTTP](../../tests/db/postgres-http-history.test.js)

Antes de iniciar esta revisão sobre uma cópia já importada, execute `node src/server.js --import-demo-inbox-authority` com o CRM parado e a cópia legada disponível em leitura. O comando conserva responsável, supressão, etiquetas e apresentação dos contatos de demonstração, WhatsApp e e-mail. Execute também a indexação de mídia com o CRM parado se o inventário contiver anexos que ainda precisam de índice. A partida exige a autoridade dos contatos indexados. O histórico e a mídia de WhatsApp usam a carteira de atendimento. Mensagens e mídia de e-mail continuam sujeitos à transição da caixa de correio e a ficha exibe os dados do contato. [Leitor da cópia](../legacy-inbox-authority.js) · [Ensaio HTTP](../../tests/db/postgres-http-history.test.js)

A exportação mantém a estrutura usada pelo CSV e JSON existentes. O servidor confere permissão de exportação e carteira antes de ler contatos, e permissão de caixa de entrada antes de abrir o histórico de WhatsApp. A consulta verifica o tamanho dos envelopes antes de transferir dados ao processo. O histórico é paginado e entregue em ordem cronológica. IDs de 64 bits que ultrapassam a precisão do JavaScript são exportados como texto. Os contatos de e-mail são incluídos com os campos cadastrais. [Exportação](../inbox-contact-export.js) · [Ensaio HTTP](../../tests/db/postgres-http-history.test.js)

### Consulta de agendas importadas

A migração 069 grava os dados de apresentação na finalidade de chave `calendar-directory`. A consulta abre esse cadastro e o envelope do compromisso autorizado. As configurações de integração continuam com a custódia da carga offline. A consulta revalida o membro e restringe compromissos às agendas próprias, compartilhadas ou permitidas pela equipe e à carteira do lead. O período e o volume de envelopes são limitados antes da leitura do conteúdo. Compromissos com vínculo histórico inconclusivo aguardam conciliação.

Para atualizar uma cópia com checkpoints de agendas anteriores à 069, repita `importLegacyCalendars` com o manifesto confirmado, os mesmos tamanhos de lote e as chaves históricas. A repetição autentica as páginas completas, conserva os registros já cifrados e acrescenta só as projeções ausentes. Inclua `crm.calendar_directory` com a raiz, os checkpoints e as configurações de agenda no backup. Na verificação integrada, a cópia restaurada disponibilizou as mesmas agendas e compromissos com o arquivo de origem indisponível. [Migração](069-calendar-directory.sql) · [Ensaio HTTP](../../tests/db/postgres-http-history.test.js)

### Consulta de transcrições importadas

A migração 070 cria índices por compromisso, contato e checkpoint nas transcrições. A lista abre apenas o cadastro da sessão depois de autenticar o compromisso e a carteira. O detalhe abre trechos cifrados por sequência em páginas limitadas e informa lacunas de origem ou trechos sem posição. A interface mantém uma página de texto e revalida o acesso ao navegar. Sessões sem vínculo confirmado permanecem na custódia do arquivo. Recibos, chamadas de provedor e pedidos de áudio continuam preservados na carga offline com efeitos pausados. [Migração](070-meeting-transcript-archive-indexes.sql) · [Ensaio HTTP](../../tests/db/postgres-http-history.test.js)

### Gravação de agendas locais

A migração 071 grava o proprietário e o ponteiro vigente, com um envelope cifrado na finalidade `operation-calendar` por revisão. Cada edição exige a versão esperada e uma chave de idempotência. A chave da criação permite consultar o resultado vigente ao repetir a mesma solicitação autenticada. As revisões guardam a autoria e as restrições deferidas exigem os predecessores na restauração. O catálogo conserva a agenda inativada e separa a leitura de agendas compartilhadas da permissão de edição.

Inclua `crm.operation_calendars` e `crm.operation_calendar_revisions` na mesma cópia lógica com as restrições ativas. O comando de reversão interrompe se encontrar agendas gravadas no destino que ainda exigem conciliação. As agendas importadas ficam disponíveis para consulta e as conexões externas seguem pausadas no ensaio. [Migração](071-operation-calendar-records.sql) · [Ensaio HTTP](../../tests/db/postgres-http-history.test.js)

### Compromissos de agendas locais

A migração 072 guarda as revisões dos compromissos com a finalidade de chave `operation-calendar-event`. A transação confirma sessão, agenda, titularidade ou gestão e carteira. Ela trava a agenda enquanto verifica conflitos de intervalo e trava os contatos durante a autorização. Horários adjacentes são válidos. Leituras de disponibilidade devolvem o intervalo ocupado e omitem o ID de compromissos fora da carteira. A solicitação de excluir um compromisso do cálculo exige permissão para editá-lo. Um cancelamento autorizado libera o intervalo inclusive quando a agenda já está inativa.

Restaure `crm.operation_calendar_events` e `crm.operation_calendar_event_revisions` com a agenda, os vínculos de membros e a autoridade dos contatos. As restrições validam a revisão vigente e os predecessores. Compromissos importados continuam disponíveis para consulta, e convites ou sincronizações externas seguem pausados no ensaio. [Migração](072-operation-calendar-events.sql) · [Ensaio HTTP](../../tests/db/postgres-http-history.test.js)

### Consulta de inteligência e arquivos da empresa

A migração 073 cifra o catálogo de materiais com a finalidade `company-material-directory`. A lista verifica os checkpoints e abre os metadados do catálogo. O download autentica o mesmo arquivo e confere tamanho e hash. Documentos são entregues como anexos. A exibição inline exige uma imagem de logotipo com assinatura reconhecida. A resposta desativa cache e limpa os bytes ao concluir ou interromper a transferência. A consulta do perfil limita os campos apresentados e conserva o compartilhamento com agentes em pausa.

Inclua `crm.company_profiles`, `crm.company_materials`, `crm.company_material_directory`, `crm.company_logo_links` e os checkpoints no backup. Para atualizar cópias anteriores à migração, repita `importLegacyCompanies` com o manifesto e as chaves históricas. A repetição autentica o conteúdo antigo e cria a projeção ausente sem substituir o envelope do arquivo. [Migração](073-company-material-directory.sql) · [Ensaio HTTP](../../tests/db/postgres-http-history.test.js)

### Gravação do perfil da empresa

A migração 074 guarda cada versão cifrada do perfil com a autoria e a referência à origem. A escrita exige a versão esperada e uma chave de idempotência. O logotipo selecionado é vinculado ao catálogo pela raiz e pelo ordinal autenticados. A revisão vigente usa a própria chave de cifra e pode ser consultada quando a chave do perfil histórico estiver indisponível. A preferência de compartilhamento é preservada com publicação pausada.

Restaure `crm.operation_company_profiles` e `crm.operation_company_profile_revisions` com o perfil histórico e o catálogo de materiais. As referências rejeitam a falta da origem, do logotipo e da revisão vigente. O retorno operacional à cópia anterior exige conciliação das revisões gravadas no PostgreSQL. [Migração](074-operation-company-profile.sql) · [Ensaio HTTP](../../tests/db/postgres-http-history.test.js)

### Gravação e retirada de materiais

A migração 075 grava o conteúdo e seu catálogo em envelopes separados. O recibo cifrado autentica a chave de idempotência, o ator e o material. O envio reaproveita arquivos ativos do mesmo tipo e conteúdo, inclusive os importados. A troca do logotipo exige revisão válida e grava o perfil na mesma transação. A retirada interrompe consultas e downloads, conserva o histórico cifrado e remove o logotipo vigente do perfil na mesma transação.

Inclua os materiais nativos, os recibos de envio, os recibos de retirada, o estado de retirada dos materiais importados e o perfil na mesma cópia lógica. As referências deferidas rejeitam a falta do recibo de um material nativo ou arquivado cujo estado de retirada conste da cópia. Confira o inventário exportado para detectar um recorte que omita o estado e seu recibo. A retirada de acesso e a eliminação física têm decisões de retenção distintas. [Migração](075-operation-company-materials.sql) · [Ensaio HTTP](../../tests/db/postgres-http-history.test.js)

### Catálogo de definições de automação

A migração 076 separa o catálogo cifrado das definições inteiras. A lista busca até 50 entradas por página. A consulta individual mostra o tipo de gatilho e a estrutura resumida dos blocos. URLs, credenciais e configuração dos blocos permanecem no arquivo cifrado. A leitura exige permissão de automações da empresa ativa. Gatilhos, gravações e efeitos ficam pausados no ensaio.

Inclua `crm.workflow_definitions`, `crm.workflow_definition_directory` e os respectivos checkpoints no mesmo backup. Para uma cópia anterior à 076, repita `importLegacyWorkflowDefinitions` com o manifesto e as chaves históricas. A repetição autentica a definição existente e preenche a projeção ausente. [Migração](076-workflow-definition-directory.sql) · [Ensaio de restauração](../../tests/db/postgres-workflow-definitions.test.js)

### Histórico de execuções de automação

A migração 077 grava um resumo cifrado vinculado à versão, chave e digest do envelope da execução. A consulta abre até 50 resumos por página e exige leitura de automações, auditoria e acesso a todos os leads. Apenas os resumos com um lead acessível são devolvidos. A resposta contém horário, estado e classificação histórica do efeito. O contexto da execução permanece no envelope original.

Inclua `crm.workflow_runs`, `crm.workflow_run_directory`, suas definições e seus checkpoints no mesmo backup. Para uma cópia anterior à 077, repita `importLegacyWorkflowRuns` a partir da cópia offline e das chaves históricas. O procedimento autentica a execução e sua definição antes de completar a projeção. [Migração](077-workflow-run-directory.sql) · [Ensaio de restauração](../../tests/db/postgres-workflow-runs.test.js)

### Rascunhos de automação nativos

A migração 078 guarda cada revisão e seu resumo em envelopes cifrados, separados por finalidade. A API grava rascunhos com controle de versão e chave de idempotência. Uma repetição devolve a revisão do comando original enquanto o rascunho permanece disponível. A retirada bloqueia as consultas e mantém o histórico. A revisão vigente e os predecessores são obrigatórios no restauro. A permissão de integrações controla a configuração HTTP. Gatilhos e execução permanecem pausados durante a validação.

Restaure `crm.operation_workflow_drafts` e `crm.operation_workflow_draft_revisions` junto do catálogo de empresas e dos membros. O retorno à cópia legada fica bloqueado enquanto houver revisões nativas que precisem de conciliação. [Migração](078-operation-workflow-drafts.sql) · [Ensaio HTTP](../../tests/db/postgres-http-history.test.js)

### Biblioteca de mensagens salvas

A migração 079 preserva os IDs e separa texto, metadados e bytes cifrados. A raiz deriva do inventário aceito e o catálogo exige reconciliação de registros, contagem e checkpoints antes de abrir. O navegador revalida a empresa para baixar um anexo. A simulação de automação pode consultar uma referência da mesma empresa sem carregar seus bytes.

Inclua `crm.saved_reply_archive_roots`, `crm.saved_reply_archives`, `crm.saved_reply_archive_attachments` e os checkpoints no mesmo backup. O importador `importLegacySavedReplies` autentica a cópia offline, preserva anexos de até 24 MiB e reporta posições inválidas para tratamento. [Migração](079-saved-reply-archive.sql) · [Ensaio HTTP](../../tests/db/postgres-http-history.test.js)

### Escrita e retirada de mensagens salvas

A migração 080 cifra mensagens e anexos nativos, autentica o comando de criação e conserva o recibo de retirada para mensagens nativas e importadas. A lista combina ambas as origens com cursor numérico exato, inclusive para identificadores legados de 64 bits. A repetição de uma gravação confirmada consulta o recibo antes de converter mídia. A retirada encerra leituras, downloads e referências na simulação.

Restaure `crm.operation_saved_replies`, `crm.operation_saved_reply_attachments`, `crm.operation_saved_reply_retirements` e `crm.operation_saved_reply_retirement_state`. O estado e o recibo de retirada exigem um ao outro. A migração de retorno permanece bloqueada enquanto houver gravações a conciliar. [Migração](080-operation-saved-replies.sql) · [Ensaio HTTP](../../tests/db/postgres-http-history.test.js)

### Intervenção humana na conversa

A migração 081 vincula cada mudança à apresentação original do contato e ao predecessor. A 082 vincula a revisão vigente ao seu histórico. A finalidade `inbox-contact-handoff` cifra estado anterior, estado novo, ator e horário. O comando confirma sessão, permissão comercial e carteira na transação do escritor. A intervenção descarta o rascunho antigo e uma repetição conserva a revisão após esse descarte.

Restaure `crm.inbox_contact_handoff_state` e `crm.inbox_contact_handoff_revisions` com `crm.inbox_contact_display` e as chaves. As restrições deferidas exigem o predecessor e a revisão vigente. O retorno operacional exige conciliação. A prévia demonstra a mudança de estado da caixa com executores de automação e WhatsApp pausados. [Revisões](081-inbox-contact-handoff.sql) · [Estado vigente](082-inbox-contact-handoff-state.sql) · [Ensaio HTTP](../../tests/db/postgres-http-history.test.js)

### Origem comercial nativa da conversa

A migração 083 cifra origem, UTMs, identificadores de clique, autoria e horário na finalidade `inbox-contact-attribution`. O comando usa o contexto autenticado da empresa e uma chave de idempotência. A consulta de primeira e última origem exige acesso à carteira e permissão de leitura de tráfego. Cadastros cuja origem histórica ainda aguarda conciliação seguem no inventário de migração.

Restaure `crm.inbox_contact_attribution_state` e `crm.inbox_contact_attribution_entries` junto da apresentação dos contatos e das chaves. As restrições exigem o estado, a revisão referenciada e os predecessores. O procedimento de retorno exige conciliar as escritas de origem. [Migração](083-inbox-contact-attribution.sql) · [Ensaio HTTP](../../tests/db/postgres-http-history.test.js)

A migração 094 vincula a primeira origem registrada na Central à revisão 1 e ao contato da mesma empresa. Uma restauração que inclua a criação deve incluir `crm.inbox_contact_addresses`, o estado e todo o histórico de origem do contato. O identificador do comando integra os dados autenticados do envelope de criação. A leitura de registros anteriores preserva seus contextos originais. [Vínculo da primeira origem](094-inbox-capture-attribution.sql)

### 084 · Catálogo de chaves Transit por empresa

Execute `provision-transit-key-custodian.sql` como administrador PostgreSQL antes de `apply.sql`, inclusive ao atualizar um volume existente. O catálogo consulta envelopes e ponteiros pelo `crm_runtime`, sob o contexto da empresa. Use um pool dedicado com prazos de aquisição e consulta. Um login operacional restrito pode assumir `crm_transit_key_custodian` para publicar uma nova versão após conferir a abertura do envelope no Transit para o contexto exato. Separe esse login da credencial Transit de leitura. O papel de backup lê envelopes e ponteiros, e a abertura dos registros restaurados exige acesso ao Transit correspondente. A prévia continua com custódia sintética local até o aceite da integração operacional do OpenBao.

### 085 · Recibo de execução manual de etiquetas

A execução grava a revisão de automação usada, o contato, a revisão final de etiquetas e o recibo cifrado em uma transação. A autorização exige `automations.manage`, `tags.manage` e acesso à carteira. Mesmo quando as etiquetas já estão no estado esperado, o comando tem uma revisão final própria. Uma repetição válida devolve o recibo existente, inclusive após retirar o rascunho. Uma nova execução requer uma revisão vigente.

Restaure `crm.operation_workflow_local_runs`, as revisões da automação e `crm.inbox_contact_label_history` juntas. O vínculo recíproco é verificado no commit do restauro. O caminho novo usa somente contatos do canal de demonstração e efeitos internos de etiquetas. O leitor anterior à 085 precisa de conciliação das revisões gravadas com o novo contexto criptográfico antes de voltar a abrir a caixa.

### 086 · Vínculo de e-mail arquivado

O vínculo de `crm.email_archived_lead_links` conserva o envelope original, verifica o endereço da contraparte e cifra a autoria. A transação atualiza somente o ponteiro operacional da mensagem. Restaure a mensagem, o vínculo, o contato e seus anexos dentro da mesma restauração lógica. As referências deferidas recusam mensagem com ponteiro sem vínculo. RLS esconde a mensagem vinculada de leitores PostgreSQL anteriores ao suporte do novo vínculo. O retorno operacional exige conciliação das associações confirmadas.

### 087 · Sessões nativas de atendimento

Restaure `crm.inbox_native_handling_heads` e `crm.inbox_native_handling_sessions` com a apresentação dos contatos. A cadeia exige predecessor e marcador na última sessão. Início, fim, atendente e funil são cifrados. Os dias UTC autenticados limitam a consulta do período. A prévia abre e fecha sessões junto aos efeitos de atendimento já verificados, preservando o mesmo horário das operações relacionadas. Para retornar a uma versão anterior, concilie as sessões dessas tabelas antes de voltar a usar a medição antiga.

### 138 · Confirmação de troca de senha

A migração adiciona um desafio de uso único por identidade com prazo, hash do código e vínculo à sessão e à versão de acesso. O preparo do destino apaga os desafios restaurados. A manutenção remove desafios expirados. Em um retorno da aplicação ao código anterior, mantenha o esquema 138 e os envelopes de senha confirmados. O código anterior ignora a tabela nova. O descarte do estado transitório pertence à preparação do destino.
