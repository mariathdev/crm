---
phase: 04-migracao
plan: '90'
status: complete
completed: 2026-11-30
---

# Convites nativos de equipe no PostgreSQL

A migração 099 preserva os convites por empresa. O hash de um segredo aleatório permite a busca indexada. O envelope protege destinatário, delegação e estado, e vincula prazo e identidade ao banco. Uma identidade já cadastrada confirma a senha atual para entrar em outra empresa. O aceite consome o convite na mesma transação que grava o vínculo e emite a sessão ou o desafio WebAuthn. O percurso local usa endereços `.test` e uma captura privada, removida no aceite e na revogação.

O ensaio PostgreSQL conferiu duas emissões e dois aceites concorrentes, versões de reenvio, revogação, recusa da origem, redução da delegação e inscrição com chave WebAuthn. A cópia lógica preservou o estado cifrado e o vínculo, e o token consumido continuou indisponível depois do restauro. Chromium em 1440 e 390 px criou a pessoa pelo teclado, abriu o convite em outro perfil e chegou à empresa correta, com o segredo removido da URL e do volume de captura. A revisão independente passou 38 regressões Node e sondagens de expiração, transação, sessão e DOM. A atualização da prévia partiu do esquema 098.

A captura acompanha a distribuição local via Compose. A entrega por SMTP segue no plano 06-07. Convites escritos no PostgreSQL exigem conciliação antes de qualquer retorno ao legado. [Homologação local](../../../deploy/CRM-DOMINIO-E-EMAIL.md#homologação-local-de-convites-postgresql)
