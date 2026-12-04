---
phase: 08-lancamento
plan: '21'
status: complete
completed: 2026-12-04
---

# REL-22 · Modelo de recuperação com a marca Follow Leadz CRM

O modelo reaproveita o padrão de e-mails da Follow Leadz, da HClean e da Lanchas Coral. Usa o logotipo oficial PNG no corpo MIME, botão de redefinição, orientação sobre a chave de acesso e validade no horário de Brasília. Mantém a alternativa em texto e o prefixo [CRM]. O Chromium verificou logo, botão, foco e largura a 320, 390, 640 e 1440 px.

Os 14 testes de SMTP passaram. No Compose PostgreSQL, o roteiro HTTPS confirmou HTML e PNG no MIME, link de uso único, confirmação WebAuthn e revogação de sessões. Os retestes isolaram o pedido em aba anônima e deram à asserção WebAuthn da cópia restaurada um documento público sem scripts. O relay real aceitou STARTTLS, SMTP AUTH e MAIL FROM sem destinatário ou mensagem. A VPS confirmou TLS 1.3. [CI final](https://github.com/mariathdev/crm/actions/runs/47369116808)

A VPS publicou 308dda13f238190ca4ed59883c627fecba2e7d55, imagem sha256:49bb12d4b25185da82423880822e3368feb8e5a171336f5ece29d2433f610e89. A promoção restaurou o backup isolado em 1,603 s e preservou PostgreSQL 18.7 no esquema 137. Login 200, sessão e carteira sem autenticação 401, prontidão pública 404 e privada 204. O perfil publicado mantém emissores externos desativados e aceita somente o escopo sintético. Convites e recuperação de membros reais seguem no [plano 08-22](08-22-PLAN.md).
