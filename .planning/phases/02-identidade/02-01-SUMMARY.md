---
phase: 02-identidade
plan: '01'
status: complete
completed: 2026-11-28
---

# Provisionamento do proprietário e privacidade no login

- A primeira instalação exige um `CRM_OWNER_EMAIL` válido. Um banco 1.8.1 com proprietário válido mantém a identidade estabelecida, os vínculos e as sessões ainda vigentes. O reset administrativo exige um banco existente, revoga sessões e conserva a identidade e os dados.
- `GET /api/auth/status` retorna somente `initialized` e `setupRequired`. No navegador, o usuário informa o e-mail e define sua senha pelo link temporário. O formulário mantém foco no primeiro campo e valida novamente a identidade e o token no servidor. A identidade é retornada à sessão que provou suas credenciais.
- A validação de compatibilidade abriu uma base criada com o código 1.8.1 e confirmou proprietário, sessão e associações a duas empresas. As suítes Windows e Docker passaram **413/413 testes Node** e **64/64 verificações Chromium**. O roteiro de navegador registrou 55 chamadas simuladas e zero chamadas externas ou erros de página.
- A prévia Docker foi atualizada com seu volume existente. Uma instalação Docker nova utiliza `proprietario@example.test` como identidade sintética configurada. Instalações existentes usam o e-mail gravado na base.

O próximo [plano da Fase 2](02-02-PLAN.md) liga os perfis comerciais e administrativos à matriz de acesso e trata a Central de Leads. [Diário](../../../progress.txt)
