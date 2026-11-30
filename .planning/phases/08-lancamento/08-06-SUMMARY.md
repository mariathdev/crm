---
phase: 08-lancamento
plan: '06'
status: complete
completed: 2026-11-30
---

# Homologação PostgreSQL promovida na VPS

A publicação de `551cd6493d6ac12e926f0383af195f1d6877dbc0` usa PostgreSQL 18.7 no esquema 107. O CI 46396102405 aprovou as 12 verificações previstas. A distribuição `88929223dd9b9cedf4624abc22e616066c5526de5a12af1f98f2e180e6250d66` chegou à VPS com o mesmo SHA-256. A imagem reconstruída e aplicada foi `sha256:77f66344b9712d7f10d7b799018f42fddd025006370c0a15a643144fdd5917db`. [CI 46396102405](https://github.com/mariathdev/crm/actions/runs/46396102405/attempts/1)

A prévia privada da VPS confirmou o titular, a repetição da carga, a prontidão 204, TLS 1.3 e WebAuthn. A base sintética anterior à promoção teve a tabela de conteúdo validada com `pg_restore --list` e SHA-256 `220021e7ccb05caefa5ae580009c9ed558dc4c7deb7ab14f66cf3b84f2a8a73c`. Antes da troca, o runtime anterior mantinha zero senhas ativas, chaves, convites e registros de CRM. Seu volume segue preservado.

Na origem pública, o visitante recebeu 401, a página autorizada retornou 200 e HSTS, e o login emitiu desafio WebAuthn 202 para o domínio canônico com cookie seguro. O site principal respondeu 200. No contêiner, a sonda retornou 204, o login direto foi recusado e o processo do servidor abriu zero arquivos SQLite. A rede do PostgreSQL é interna e a porta do banco fica privada. [Runbook e primeiro acesso](../../../deploy/VPS.md)

A inscrição do operador e os aceites de dados reais, fornecedores e avaliação independente seguem no plano de lançamento.
