---
phase: 06-provedores
plan: '03'
status: complete
completed: 2026-11-30
---

# Reconciliação da resposta do encaminhador SMTP

Em PHP Linux com a rede desativada, três mensagens MIME passaram com o prefixo único `[CRM]` e o anexo intacto. O teste de cópia oculta conferiu expiração, permissão do arquivo e ausência de cabeçalho Bcc na mensagem.

Onze conversas SMTP por streams privados conferiram aceite, Bcc aceito e recusado, transparência do ponto inicial de linha, perda da resposta, recusas explícitas, código sem texto e respostas incoerentes em EHLO ou após DATA. Depois do ponto final, o encaminhador deixa as respostas perdidas ou inválidas como envio incerto e conserva as recusas SMTP explícitas. A revisão independente aprovou o comportamento e conferiu os parâmetros da conexão TLS. [RFC 5321](https://www.rfc-editor.org/rfc/rfc5321.html#section-4.2)

O status operacional contém o último resultado. A confirmação ponta a ponta com cPanel e Gmail e a conciliação histórica continuam na matriz externa.
