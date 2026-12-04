# Homologação do CRM na VPS

A imagem do aplicativo na homologação usa a revisão `a772448c1774fa901d454d4c924e31166c8493f8`, PostgreSQL 18.7 e esquema 140. O aplicativo usa o projeto Docker Compose `followleadz-crm-vps` e o banco usa `followleadz-crm-postgres`. O Caddy escuta pelo alias da rede de borda e encaminha para o Node no loopback. O banco usa rede interna com TLS 1.3 verificado. O volume de objetos do escritor é `followleadz-crm-postgres-validation-app-data`. [Publicação 08-25](../.planning/phases/08-lancamento/08-25-SUMMARY.md) · [Compose da VPS](vps.compose.yaml) · [Perfil PostgreSQL](vps.postgres-app.compose.yaml) · [Caddyfile](vps.Caddyfile)

O acesso pela internet termina em HTTPS no Cloudflare. O Caddy redireciona HTTP para HTTPS, aplica HSTS e evita cache de respostas da homologação. A rota HTTPS abre diretamente no formulário do CRM. O gateway preserva a origem canônica e mantém os cabeçalhos de segurança. A configuração do aplicativo exige WebAuthn para responsáveis privilegiados e desativa a conexão WhatsApp. Use dados sintéticos nesta instalação. A ativação de dados reais depende dos aceites registrados no planejamento, incluindo as condições de privacidade, restauração e segurança independente.

A imagem executada é `sha256:8e0dfc34a5bd1f5073af0ac2107d77f03e99282278d144b0feceac488632d762`. As sondas confirmaram HTTP 200 e HSTS no formulário, HTTP 401 nas APIs privadas e prontidão interna 204. A atualização preservou as identidades e os volumes. O backup do esquema 139 foi restaurado em contêiner isolado antes da migração 140. [CI do lançamento](https://github.com/mariathdev/crm/actions/runs/47425470768) · [Atualização](../.planning/phases/08-lancamento/08-25-SUMMARY.md)

A configuração ativa usa os arquivos de `a772448` com os complementos de SMTP e TOTP. Para recriar só o gateway, mantenha o conjunto de arquivos e o ambiente da revisão ativa e execute `up -d --no-deps --force-recreate --no-build --pull never gateway`. O retorno usa a imagem, o ambiente e os três arquivos Compose de `710fa1c`. Preserve o banco no esquema 140 e o mesmo volume. Retire a montagem de TOTP no retorno.

## Primeiro acesso

Abra a página de login e entre com o usuário do CRM. A senha inicial de `proprietario@example.test` está em `CRM PostgreSQL VPS primeiro acesso.dpapi.txt` no perfil Windows do operador. Complete o segundo fator indicado na tela. [Login do CRM](https://crm.followleadz.com.br/login)

Para ler a credencial inicial do titular no perfil que a recebeu, use o mesmo PowerShell:

```powershell
$crmCredenciais = Join-Path $env:LOCALAPPDATA 'FollowLeadz\Credenciais'
$crmSenhaInicial = Get-Content -Raw -LiteralPath (Join-Path $crmCredenciais 'CRM PostgreSQL VPS primeiro acesso.dpapi.txt') | ConvertTo-SecureString
([pscredential]::new('proprietario@example.test', $crmSenhaInicial)).GetNetworkCredential().Password
```

O ensaio confirmou o desafio da primeira inscrição. O operador cadastra a chave na sessão dele. Após a inscrição, siga o procedimento de recuperação documentado no README e a política WebAuthn para trocar a senha.

Para membros, o administrador autenticado abre **Equipe e permissões → Convidar pessoa**, seleciona a empresa e o papel e usa um dos destinatários autorizados. A pessoa aceita o link e define a senha. Depois da ativação, pode solicitar um link em **Esqueci minha senha** na tela de login. O aplicativo preserva as chaves cadastradas e exige WebAuthn conforme os privilégios. [Transporte de contas](dominio-email.md) · [Aceite das contas](../.planning/phases/08-lancamento/08-22-PLAN.md)

### Aplicativo autenticador do titular técnico

No perfil autorizado da VPS, o complemento `vps.owner-totp.compose.yaml` oferece um código TOTP de seis dígitos ao titular técnico quando o arquivo privado foi montado e nenhuma chave WebAuthn está ativa. O titular informa a senha e, em seguida, digita o código atual do autenticador no navegador. O dispositivo que gera o código pode ser o computador do operador. Gerenciamento de chaves e criação de empresa exigem prova WebAuthn.

Use um segredo aleatório de 160 bits representado por 32 caracteres Base32 no campo `secret`. Provisione o arquivo fora da distribuição, com modo `0600`, UID do aplicativo e montagem somente para leitura por `CRM_OWNER_TOTP_FILE`. Entregue o segredo de configuração apenas ao titular em canal privado. O navegador recebe somente o identificador do desafio e o tipo de segundo fator. O PostgreSQL registra o último passo utilizado para recusar repetição.

Para revogar a configuração, retire o complemento e recrie o aplicativo. Para girar o segredo, pare o escritor, substitua o arquivo privado por um segredo novo, reinicie e entregue a nova configuração ao titular. Em uma cópia restaurada, use um segredo novo antes de habilitar o aplicativo autenticador. Mantenha os contadores no banco e use o procedimento abaixo para recuperação administrativa. [Plano e critérios](../.planning/phases/08-lancamento/08-25-PLAN.md) · [Compose do autenticador](vps.owner-totp.compose.yaml)

## Recuperação do titular

Na pasta da revisão publicada, selecione o arquivo de ambiente ativo. Confira se ele aponta para a imagem que está em execução antes de parar o gateway e o aplicativo. Preserve o banco e o volume de dados.

```bash
crm_release_env=/opt/followleadz-crm/pg-validation/release-a772448.env
crm_image_id=$(docker inspect --format '{{.Image}}' followleadz-crm-vps-app-1) || exit 1
grep -Fxq "CRM_APPROVED_IMAGE=$crm_image_id" "$crm_release_env" || exit 1
crm_vps() {
  CRM_APPROVED_IMAGE="$crm_image_id" docker compose --env-file "$crm_release_env" \
    -f ops/vps.compose.yaml -f ops/vps.postgres-app.compose.yaml \
    -f ops/vps.account-mail.compose.yaml -f ops/vps.owner-totp.compose.yaml "$@"
}
crm_vps stop gateway app
crm_vps run --rm --no-deps --pull never app node src/server.js --prepare-demo-auth-recovery
crm_vps up -d --wait --no-build --pull never
```

O aplicativo grava o link em `DATA_DIR/setup-private/first-access.txt` com acesso restrito. Entregue-o ao titular por um canal privado. O titular define a senha e confirma o autenticador já cadastrado. O procedimento de custódia cobre perda de autenticadores. [Recuperação e WebAuthn](../.planning/phases/02-identidade/MFA-E-RECUPERACAO.md)

## Atualização e reversão

A configuração privada da publicação ativa está indicada no procedimento de recuperação. A variável `CRM_VPS_ACCOUNT_MAIL_FILE` do ambiente aponta para o arquivo de SMTP na VPS. O complemento Compose monta esse arquivo somente para leitura. O arquivo usa modo `0600` e pertence ao UID do aplicativo. O banco e a custódia continuam na composição própria. [Recuperação do titular](#recuperação-do-titular) · [Compose de e-mail](vps.account-mail.compose.yaml)

Envie uma revisão específica do repositório privado. Gere o pacote com `git --no-replace-objects -c tar.umask=0002 archive --format=tar --output=crm-release.tar <revisão>`. Na estação do operador, use o verificador revisado e o GitHub CLI com leitura de Actions no repositório privado. Execute `python3 ops/release-fingerprint.py --revision <revisão> --verify-archive crm-release.tar --verify-ci-run <id-da-execução> --trusted-ci-sha256 <hash-do-workflow-aprovado>` e preserve o manifesto. Obtenha o hash de `.github/workflows/ci.yml` do registro de revisão de lançamento independente. Calcule-o sobre o blob Git aprovado para evitar diferenças de quebra de linha do checkout. O campo `ci` identifica o workflow, a tentativa concluída e as etapas obrigatórias da execução na branch `main`.

Após a transferência, confira `sha256sum crm-release.tar` contra `git_archive_sha256` do manifesto e só prossiga quando coincidirem. Extraia com `tar -xpf` em um diretório novo e vazio em `/opt/followleadz-crm/releases/<revisão>`. Proteja o caminho e restrinja a edição até o fim da construção. Manter as permissões do arquivo permite que o usuário sem privilégios dentro da imagem leia a aplicação. O arquivo `config/release.env` identifica a revisão e o caminho do verificador. Os arquivos operacionais ficam fora do Git.

No arquivo privado `release.env`, use a revisão completa em `CRM_RELEASE` e copie `git_archive_sha256` para `CRM_ARCHIVE_SHA256`. Construa a imagem na pasta extraída da distribuição conferida. No checkout Git que consulta o mesmo daemon da promoção, execute `python3 ops/release-fingerprint.py --revision <revisão> --verify-archive crm-release.tar --verify-image followleadz-crm:<revisão>`. O verificador compara os rótulos declarados na construção e registra o ID local da imagem e a arquitetura. Compare o commit e o hash com o primeiro manifesto e guarde os dois juntos. A procedência depende da construção controlada a partir do TAR conferido. Uma imagem publicada em registro requer também o digest do manifesto distribuído.

Na pasta da revisão, valide a configuração e construa a imagem.

```bash
docker compose --env-file /opt/followleadz-crm/config/release.env -f ops/vps.compose.yaml config -q
docker compose --env-file /opt/followleadz-crm/config/release.env -f ops/vps.compose.yaml build app
docker compose --env-file /opt/followleadz-crm/config/release.env -f ops/vps.compose.yaml pull gateway
```

Depois do aceite, use o valor `image.image_id` do manifesto na promoção.

```bash
crm_image_id='sha256:<ID completo do manifesto>'
printf '%s\n' "$crm_image_id" | grep -Eq '^sha256:[0-9a-f]{64}$' || exit 1
CRM_APPROVED_IMAGE="$crm_image_id" docker compose --env-file /opt/followleadz-crm/config/release.env \
  -f ops/vps.compose.yaml up -d --wait --no-build --pull never || exit 1
crm_container_id=$(docker compose --env-file /opt/followleadz-crm/config/release.env -f ops/vps.compose.yaml ps -q app) || exit 1
test "$(docker inspect --format '{{.Image}}' "$crm_container_id")" = "$crm_image_id"
```

Confirme HTTP 200 no formulário HTTPS, ausência do desafio HTTP, resposta 401 para APIs sem sessão, bloqueio de origem alternativa e a saúde dos serviços do site principal. A verificação do deploy confirmou esses resultados, o redirecionamento HTTP 308, HSTS e `Cache-Control: private, no-store`. A inscrição do autenticador do operador deve ser conferida no primeiro acesso.

Para retirar o CRM da internet, remova apenas a rota desse hostname da configuração do túnel, preservando as rotas do site e o fallback. Confirme o retorno 404 no hostname e pare os dois serviços do projeto Compose. Nas recriações e no retorno com dados compatíveis, reaplique o ID aprovado da revisão escolhida pelo mesmo procedimento. Uma mudança de esquema exige verificar previamente as condições de restauração do plano de migração. [Configuração de túnel Cloudflare](https://developers.cloudflare.com/api/resources/zero_trust/subresources/tunnels/subresources/cloudflared/subresources/configurations/methods/update/)

## Preparar o destino PostgreSQL

O Compose do banco usa uma rede interna sem portas no host. O volume externo persiste entre recriações. Provisione o volume em armazenamento cifrado, com o ponto de montagem ativo e com capacidade para o banco, WAL e operações de manutenção. O Caddy e a rede do túnel permanecem na composição da aplicação. [Compose PostgreSQL](vps.postgres.compose.yaml)

Guarde o segredo de provisionamento em arquivo privado, fora do repositório, com modo `0600`. Gere-o uma vez e preserve-o para recriações do serviço. O arquivo privado de variáveis do Compose contém somente `CRM_POSTGRES_DATA_VOLUME` e `CRM_POSTGRES_BOOTSTRAP_FILE`, o nome do volume e o caminho do segredo.

Na raiz da revisão, execute os comandos abaixo depois de provisionar os caminhos. Use o diretório de dados do armazenamento cifrado como destino bind do volume externo.

```bash
docker volume create --driver local \
  --opt type=none --opt o=bind --opt device=/srv/followleadz-crm/postgres \
  followleadz-crm-postgres-data

db_compose() {
  docker compose --env-file /opt/followleadz-crm/config/postgres.env -f ops/vps.postgres.compose.yaml "$@"
}

db_compose config -q
db_compose up -d --wait
db_compose exec -T -u postgres postgres psql -X -q -d crm -v ON_ERROR_STOP=1 \
  -f /migrations/provision-transit-key-custodian.sql
db_compose exec -T -u postgres postgres psql -X -q -d crm -v ON_ERROR_STOP=1 \
  --single-transaction -c 'SET ROLE crm_migrator' -f /migrations/apply.sql
```

O bootstrap cria papéis independentes para migração, aplicação, arquivo OAuth e cópia de segurança. O provisionamento Transit também se aplica a volumes existentes e cria um papel sem login próprio para publicar versões de chave. O papel de arquivo OAuth permanece sem login. Provisione as identidades operacionais antes de conectar serviços. Em uma instalação nova, o socket local usa autenticação por identidade do processo e as conexões TCP exigem SCRAM. Faça a restauração em destino isolado e confira as migrações, os objetos cifrados e o acesso por empresa. A aplicação deve assumir a escrita somente após as rotas e filas da fase 4 passarem no ensaio integrado.

### Autenticação após restauro

No perfil PostgreSQL de homologação, mantenha a aplicação parada e o destino restaurado isolado do gateway e dos provedores. Confira se `DATA_DIR` contém o arquivo privado `postgres-demo-writer.json` apontando para o banco restaurado. Com o ambiente desse escritor e a migração 102 aplicados, execute `node src/server.js --prepare-restored-auth` na imagem aprovada do CRM.

O comando exige a conexão exclusiva do escritor. Ele elimina sessões, desafios WebAuthn, links administrativos e solicitações de recuperação ainda utilizáveis. Também revoga os convites pendentes dentro do prazo e preserva seu histórico de entrega. Mantém identidades, credenciais WebAuthn, auditoria e solicitações encerradas. A saída registra `authenticationPrepared: true`, solicitações canceladas e convites revogados. Depois, abra a aplicação isolada e confira o titular com a senha e a chave correspondentes à cópia restaurada.

A liberação do gateway também depende de conferir o estado das demais filas restauradas. [Plano operacional](../.planning/phases/07-operacao/07-17-PLAN.md)

### Retorno da publicação para PostgreSQL

Retire o gateway do destino atual e pare a aplicação e os executores antes de copiar o banco. Confira se nenhuma transação do papel da aplicação continua aberta. Copie o PostgreSQL, o WAL necessário e os objetos cifrados para o destino isolado. Preserve as chaves históricas e a evidência da última gravação confirmada por empresa.

Bloqueie novas conexões no banco substituído depois de validar a cópia. Aplique as migrações exigidas pela revisão que passará a receber tráfego e mantenha o destino aberto apenas à rede privada de validação. Execute `--prepare-restored-auth` em cada banco recém-restaurado antes de iniciar o aplicativo. A migração 106 registra uma pausa durável para cada envio manual ainda pendente ou reservado e para cada espera de automação em aberto. A ficha mantém os agendamentos disponíveis para cancelamento individual após a conferência. A automação mostra a pausa no comprovante da execução. Compare tentativas inconclusivas com o provedor antes de criar novos envios.

Confirme a prontidão HTTP 204, a trava do escritor, o login com WebAuthn e a presença dos dados e anexos posteriores ao corte nas empresas de teste. Só então aponte o gateway para o destino. Registre revisão, esquema, instante de corte, origem e destino PostgreSQL e resultados das sondas. [Ensaio de retorno](../.planning/phases/04-migracao/04-95-PLAN.md)

### Arquivo histórico de campanhas

Mantenha a origem sem escrita e o aplicativo PostgreSQL parado. Use o inventário aprovado do corte com o tamanho e SHA-256 de cada `inbox.sqlite` por empresa. O importador abre uma cópia temporária conferida. Use um diretório temporário privado em armazenamento cifrado para executar a carga.

```bash
umask 077
node src/server.js --import-demo-campaigns --campaign-source-manifest=/corte/inventario.json > /evidencias/campanhas.json
```

A saída conserva contagens e um manifesto autenticado por empresa. Guarde a evidência aceita fora do volume e do banco que serão restaurados. A carga guarda os estados originais, incluindo entregas em espera e inconclusivas, em tabelas de arquivo. Confira as referências a anexos com o inventário de mídia da mesma instalação antes do aceite.

Com o banco restaurado e o aplicativo ainda parado, compare a cópia com a evidência aceita.

```bash
node src/server.js --verify-demo-campaign-archive --campaign-archive-proof=/evidencias/campanhas.json
```

Se o verificador recusar a prova, mantenha o destino isolado e recupere a cópia que corresponda ao inventário e às chaves históricas. [Plano de migração](../.planning/phases/04-migracao/04-94-PLAN.md)

Depois de aplicar a migração 108, use a opção `--materialize-campaign-audiences` no mesmo comando para disponibilizar os resumos de arquivos importados anteriormente. A opção exige a igualdade com a prova guardada fora do banco. As importações novas geram a projeção na própria transação.

O perfil opcional `campaignArchiveTransit` do arquivo privado do escritor usa o catálogo PostgreSQL de chaves embrulhadas. Configure `origin` HTTPS, `mount`, `keyName`, `caFile` e `tokenFile`. Monte os arquivos em caminhos absolutos. A autoridade certificadora deve ser privada. O token tem somente acesso à abertura de chaves do serviço e fica em arquivo `0600` do usuário da aplicação. O operador de custódia publica versões para `campaign-archive`, `campaign-archive-manifest` e `campaign-archive-audience` com a credencial própria.

Mantenha as versões históricas disponíveis para abrir envelopes e conferir o manifesto. Quando o perfil está ativo, as novas gravações do arquivo exigem a chave ativa do Transit. Para ler arquivos anteriores, conserve o `keyId` e o `secret` originais do escritor. Monte o diretório privado do token se a rotação usar substituição atômica do arquivo. A homologação publicada usa a configuração sintética vigente. O ensaio da opção de custódia usa OpenBao e PostgreSQL isolados.

A caixa de validação funciona no perfil PostgreSQL local com WebAuthn, origem HTTPS `.test` e a variável `CRM_DEMO_OUTBOUND_SMTP_PORT` apontando para um relay STARTTLS no loopback. O relay só aceita remetente e destino sintéticos. A homologação da VPS mantém essa opção desativada. O backup PostgreSQL inclui os envelopes e o estado de entrega.

Com a migração 110, o reinício de um mesmo banco retoma intenções sem reserva. A preparação offline de uma cópia pausa essas intenções e concilia como inconclusivas as reservas em curso. Consulte `outboundHeld` no resultado de `--prepare-restored-auth` e verifique o histórico antes de emitir um novo comando. O primeiro retorno do relay confirma a aceitação SMTP.

Em uma revisão que inclui a prova de recebimento IMAP, `--prepare-restored-auth` autentica o cursor e confere a geração ativa e os totais cobertos antes de liberar o destino. O campo `imap` informa `verifiedGenerations`, `partialGenerations`, `earlierGenerations` e `verifiedMessages` quando o banco tem cursores. As gerações anteriores continuam disponíveis para leitura. Compare as gerações anteriores e as caixas ausentes com o inventário do backup. Se a operação retornar `IMAP_RESTORE_INCOMPLETE`, preserve o destino isolado e compare a cópia usada com o manifesto anterior ao corte. [Ensaio do PostgreSQL](../tests/smoke/postgres-context.py)

### Oposição recebida após a cópia

O ensaio local a partir do esquema 132 usa dois diretórios de escritor e dois bancos PostgreSQL, com a chave histórica da empresa. No original, use um arquivo JSON privado com `workspaceId`, `contactId` como texto e `outputFile` como caminho absoluto em diretório de modo `0700`. O comando verifica a oposição e grava o comprovante cifrado em um arquivo novo de modo `0600`.

```bash
node src/server.js --capture-restore-suppression=/restauro-privado/pedido.json
```

No destino isolado, reaplique o comprovante junto ao preparo anterior à entrada do serviço. Registre `suppressionApplied` do relatório. A repetição do mesmo comprovante devolve `false` porque a marca já está presente. Uma empresa divergente, um índice incompatível ou uma marca corrompida interrompem a transação. O backup completo deve incluir `crm.inbox_restore_suppressions`. Na extração seletiva, inclua a mesma empresa em `crm.inbox_restore_suppressions`, `crm.inbox_contact_authority` e `crm.inbox_contact_addresses`. Mantenha o comprovante e as coordenadas fora do diário compartilhado. [Ensaio de oposição](../.planning/phases/07-operacao/07-25-SUMMARY.md)

```bash
node src/server.js --prepare-restored-auth --restore-suppression-file=/restauro-privado/prova.json
```

Com a migração 111, a preparação da cópia cria uma nova geração de pausa para esperas pendentes que já tiveram uma retomada confirmada. Restaure `crm.operation_workflow_local_waits`, `crm.workflow_wait_restore_holds` e `crm.workflow_wait_restore_resumes` do mesmo snapshot. No editor, o ator original consulta a espera da revisão vigente e usa **Retomar espera**. A confirmação vincula ator, contato, revisão e geração. Uma divergência impede o preparo até conferir a origem da cópia.

### Transporte TLS do banco

O perfil de ensaio aceita `CRM_REQUIRE_POSTGRES_TLS=1`. Forneça um hostname DNS que corresponda ao certificado do PostgreSQL e o caminho absoluto `tls.caFile` no arquivo privado de configuração do escritor. Monte o PEM da autoridade em modo somente leitura para a aplicação. Guarde a chave privada do servidor sob a identidade do PostgreSQL, em arquivo `0600`. Configure `ssl` no PostgreSQL e use entradas `hostssl` com SCRAM e recusa de transporte claro no `pg_hba.conf`. A rede do banco continua interna.

Execute `python tests/smoke/postgres-context.py --transport-only` para conferir autoridade, nome, versão TLS e as conexões do escritor, da identidade e dos relatórios no Compose de teste. A custódia e rotação da autoridade e do certificado da VPS aguardam o aceite operacional. [TLS no PostgreSQL 18](https://www.postgresql.org/docs/18/ssl-tcp.html) · [TLS no driver Node](https://node-postgres.com/features/ssl)

### Perfil HTTPS sintético com PostgreSQL

A composição adicional liga o aplicativo à rede privada do PostgreSQL. O Caddy escuta no endereço do seu alias exclusivo da rede de borda. O gateway atende o hostname `crm.followleadz.com.br` e encaminha ao loopback. A composição exige WebAuthn, TLS do PostgreSQL e conta sintética. WhatsApp e os relays sintéticos de e-mail permanecem desativados. [Perfil Compose](vps.postgres-app.compose.yaml) · [Bind do Caddy](https://caddyserver.com/docs/caddyfile/directives/bind)

Depois de preparar o banco e validar o destino, configure `CRM_VPS_POSTGRES_WRITER_FILE` e `CRM_VPS_POSTGRES_CA_FILE` com caminhos absolutos privados no arquivo de variáveis da publicação. Informe em `CRM_VPS_POSTGRES_APP_VOLUME` o volume externo reservado para o escritor PostgreSQL e seus objetos cifrados. O arquivo do escritor deve pertencer ao UID do processo da aplicação e ter modo `0600`. Use `/run/crm-postgres-ca.pem` em `tls.caFile` e o hostname interno que consta no certificado em `host`. Os arquivos são montados somente para leitura. Preserve a custódia das chaves.

Aplique a migração 107. Ela permite a origem canônica no registro WebAuthn e preserva a origem já registrada. Durante a preparação, confira se a rede do PostgreSQL foi criada pela composição do banco e se aparece como interna. Valide a composição com os dois arquivos antes de aplicar a revisão conferida.

```bash
docker compose --env-file /opt/followleadz-crm/config/release.env \
  -f ops/vps.compose.yaml -f ops/vps.postgres-app.compose.yaml config -q
test "$(docker network inspect --format '{{.Internal}}' followleadz-crm-postgres_database)" = true
```

Use a mesma composição dupla nas etapas de promoção. Confira a origem canônica, o formulário de login, a recusa das APIs sem sessão e os critérios de retorno do PostgreSQL antes de liberar uma nova revisão.

### Titular da instalação sintética vazia

O primeiro acesso PostgreSQL exige o banco vazio, o perfil HTTPS canônico, TLS e `webAuthnEnrollment` igual a `synthetic` na configuração privada. Use o endereço sintético em minúsculas. Gere o arquivo de entrada fora da distribuição com `createdAt` em milissegundos UTC, `salt` aleatório de 16 bytes em hexadecimal e `password` aleatória de 32 bytes em base64url. O arquivo deve pertencer ao usuário do aplicativo e ter modo `0600`.

Com o gateway fora da etapa de preparo, execute o comando com os dois arquivos Compose. Monte o arquivo somente para leitura e disponibilize o volume privado de objetos.

```bash
docker compose --env-file /opt/followleadz-crm/config/release.env \
  -f ops/vps.compose.yaml -f ops/vps.postgres-app.compose.yaml \
  run --rm --no-deps -v /corte/owner-seed.json:/run/owner-seed.json:ro app \
  node src/server.js --provision-vps-validation --owner-seed=/run/owner-seed.json
```

O comando grava identidade, permissões, funil, inventários iniciais e comprovante na mesma transação. A repetição com a mesma entrada confirma o comprovante. A primeira sessão solicita a chave WebAuthn no hostname aprovado. Entregue a senha por canal privado e preserve a custódia conforme o procedimento de recuperação. [Plano de operação](../.planning/phases/07-operacao/07-18-PLAN.md)

## Eventos de prontidão

No host da prévia, `node ops/postgres-health-observer.mjs` acompanha a porta local 4211. Use `CRM_PREVIEW_PORT` para selecionar outra porta de loopback que exponha a sonda `/health/postgres`. Três falhas consecutivas geram `postgres_unready`. Duas respostas 204 consecutivas geram `postgres_recovered` com o mesmo identificador e a duração observada. A saída JSON por linha contém somente horário, severidade, motivo e correlação operacional. Finalize com `SIGINT` ou `SIGTERM` no Linux. Em Linux, configure `CRM_HEALTH_JOURNAL_DIRECTORY` com um diretório absoluto existente, de propriedade da conta do observador e com escrita restrita. O arquivo privado `postgres-observer-4211/events.jsonl` recebe o evento antes do anúncio e preserva a correlação no reinício. Uma trava exclusiva protege o diário quando outro observador tenta usá-lo. O coletor e o destinatário de plantão fazem parte do aceite de operação da VPS.

### Filas pendentes e conciliação

A consulta exige a distribuição com o esquema PostgreSQL 129 ou posterior. No diretório da distribuição, a operação consulta o PostgreSQL pelo socket local do contêiner. O script assume o papel de leitura `crm_backup` durante uma transação somente de leitura com limite de quatro segundos. As categorias `calendar` e `workflowHttp` separam tentativas em andamento, incerteza e pausas. A contagem na fila da agenda inclui revisões que aguardam predecessor.

```bash
docker compose -f ops/vps.postgres.compose.yaml exec -T --user postgres postgres \
  psql -X -qAt -d crm < ops/postgres-queue-pulse.sql
```

`due` conta trabalhos com prazo elegível e `paused` conta suspensões registradas. `expiredReservations` indica reservas manuais recuperáveis. `expiredAttempts` e `uncertain` indicam tentativas que precisam de conciliação. `oldestDueSeconds` e `oldestInFlightSeconds` usam o relógio do PostgreSQL. Idades ficam nulas quando a categoria está vazia. A saída agrega empresas e inclui somente versão de esquema, horário, categorias, contagens e idades. Registre metas e canal de plantão antes de configurar um agendamento.

### Exercício de recuperação na VPS

O plano 07-34 restaurou as cópias lógicas 134 e 136 em um contêiner temporário sem rede ou portas. Verificou as associações cifradas, as políticas PostgreSQL e a revisão que seguiu em serviço. A cópia lógica conserva os envelopes do banco e deve ficar em armazenamento privado. O ensaio físico usa repositório cifrado e WAL com `docker compose run --rm --build postgres-encrypted-recovery` na distribuição publicada. [Medições do ensaio](../.planning/phases/07-operacao/07-34-SUMMARY.md)

### Corte do esquema 136 para o 137

A promoção conferiu a revisão, a imagem e o volume anterior. Com gateway e aplicativo parados, a mesma sessão PostgreSQL manteve a trava do escritor durante a cópia lógica e a transação de migração. O dump imediato ao corte foi restaurado em um contêiner sem rede e sem volumes da instalação, com comparação de esquema, envelopes, contagens e RLS. A confirmação da migração foi obtida após o commit. Só então a trava foi liberada para iniciar o aplicativo. O gateway só voltou após os testes locais, TLS e a conferência da imagem e do volume. [Evidência do corte](../.planning/phases/08-lancamento/08-15-SUMMARY.md)

### Retorno do aplicativo 137 ao 136

Pare a borda do CRM e todos os escritores antes da consulta no banco do esquema 137. Execute o SQL da distribuição candidata com o usuário administrativo do contêiner de banco. A consulta assume `crm_backup`, verifica a trava do escritor e exige visibilidade de todas as oposições. [Guarda de retorno](postgres-check-rollback-136.sql)

```bash
result=$(docker exec -i --user postgres followleadz-crm-postgres-postgres-1 \
  psql -X -qAt --no-password -d crm -f - < ops/postgres-check-rollback-136.sql) &&
  test "$result" = t
```

Prossiga somente com saída bem-sucedida e resultado exato `t`. Mantenha a borda e os demais escritores parados até o aplicativo 136 assumir. O resultado `f` ou qualquer erro mantém a borda fechada. Com uma oposição gravada, recupere com um aplicativo compatível com a prova do 137. O ensaio em PostgreSQL descartável verificou banco vazio, oposição presente, trava concorrente e papel sem BYPASSRLS. [Plano 08-15](../.planning/phases/08-lancamento/08-15-PLAN.md)
