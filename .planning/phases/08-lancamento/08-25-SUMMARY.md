---
phase: 08-lancamento
plan: '25'
status: complete
completed: 2026-12-04
---

# REL-26 · Autenticador publicado e convites emitidos

A conta do titular técnico pode autenticar com senha e TOTP quando o segredo foi provisionado e a conta ainda não tem chave WebAuthn ativa. O segredo fica em arquivo privado montado somente para leitura. O contador no PostgreSQL impede reutilização, inclusive após reinício. A prova fica vinculada ao segredo vigente e ao desafio. A recuperação administrativa usa a mesma confirmação e revoga as sessões antigas. As operações que exigem prova WebAuthn preservam essa condição.

A revisão independente confirmou o escopo, a monotonicidade e o reteste. O Chromium local confirmou o formulário por teclado, origem, uso único, reinício, recuperação administrativa e o percurso de WebAuthn. O CI 47425470768 aprovou a revisão a772448, incluindo as jornadas da interface. Antes da troca na VPS, o esquema 139 foi restaurado em ambiente isolado em 1,373 s. A migração 140 foi aplicada e foi preservado o mesmo volume. O retorno operacional reaplica a revisão 710fa1c sem o complemento TOTP e mantém o esquema aditivo. [Execução do CI](https://github.com/mariathdev/crm/actions/runs/47425470768) · [Operação](../../../ops/vps.md)

Na VPS, o Chromium verificou login sem sessão anterior com senha e código em 390 px. Os dois convites autorizados foram emitidos na empresa principal, no perfil Atendente, sem permissões operacionais. Cada envio retornou HTTP 201 e aceitação SMTP, com dois convites pendentes de aceite. A chegada nas caixas e o primeiro uso das contas pertencem ao plano 08-22. O operador recebeu acesso ao código em tela privada no Windows. [Plano de ativação](08-22-PLAN.md)
