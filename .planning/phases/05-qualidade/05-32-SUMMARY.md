---
phase: 05-qualidade
plan: '32'
status: complete
completed: 2026-11-29
---

# QA-32 · Resposta tardia após fechar o formulário de e-mail

O teste envia o POST por teclado, fecha o formulário com Escape e entrega o 201 retido. O Chromium aguarda a resolução do manipulador original com prazo de cinco segundos e falha se o manipulador rejeitar. A verificação usa a conclusão do formulário como referência, com espera independente da animação e do fechamento de uma resposta interceptada pelo navegador.

A jornada focada confirmou que o formulário foi fechado e permaneceu fechado após o 201. Em seguida, validou a caixa IMAP, o SMTP, o registro de oposição e a prova restaurada. Saiu com código zero. A jornada ampla na VPS recebe diagnóstico próprio para o tempo de espera observado. [Teste](../../../tests/crm-mfa-smoke.py)
