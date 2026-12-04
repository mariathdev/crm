---
phase: 08-lancamento
plan: '24'
status: complete
completed: 2026-12-04
---

# REL-25 · Recuperação de senha publicada

O login público permite solicitar a recuperação por e-mail sem sessão. A resposta é uniforme. Para receber um link, o endereço precisa pertencer a uma identidade ativa e estar autorizado no SMTP da VPS. O link expira em 30 minutos e só pode ser usado uma vez. A troca consome o link e invalida as sessões da conta na mesma transação. A recuperação preserva as exigências de WebAuthn. O titular técnico mantém a recuperação administrativa.

O ensaio integrado da revisão 710fa1c confirmou o fluxo com Chromium, envio SMTP controlado e PostgreSQL, incluindo e-mail incompatível com o link, repetição, invalidação das sessões e preservação do titular. A revisão independente conferiu escopo SQL e reautorização antes do envio. O reteste confirmou a classificação de recusas do SMTP autenticado. Os 32 testes focados e o CI 47385634682 passaram. [Execução do CI](https://github.com/mariathdev/crm/actions/runs/47385634682)

A VPS executa a imagem amd64 `sha256:419c51492491f3135c8f8b47c4d1890be7ae4c2a053379396cf5e79226d464fe` e usa PostgreSQL 18.7 no esquema 139. O backup do 137 foi restaurado em ambiente isolado em 1,330 s antes da migração. A promoção preservou os volumes. O retorno operacional mantém as migrações aditivas e reverte a imagem e o Compose a 308dda1.

O Chromium público confirmou a opção de recuperação por teclado em 390 e 1440 px. Uma solicitação sintética de um endereço inexistente retornou 202 e a mensagem uniforme. A fila descartou o pedido. A sonda verificou o JavaScript da revisão, HTTPS, HSTS, `no-store`, APIs privadas 401, prontidão interna 204 e site principal 200. O processo na VPS autenticou no SMTP com STARTTLS e certificado verificado. A consulta encontrou zero identidades de membros. A entrega em caixa real depende de um administrador autenticado emitir o convite e da pessoa aceitar e definir a senha. [Procedimento](../../../ops/vps.md) · [Plano de ativação](08-22-PLAN.md)
