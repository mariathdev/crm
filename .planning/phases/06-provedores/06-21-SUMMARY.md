---
phase: 06-provedores
plan: '21'
status: complete
completed: 2026-11-29
---

# PROV-21 · Gatilho HTTPS assinado no PostgreSQL

O perfil HTTPS local provisiona uma conexão com empresa, ator, fluxo, revisão e conversa sintética fixos. A assinatura HMAC-SHA256 autentica o escopo, o horário e os bytes recebidos. O corpo leva apenas o identificador da entrega. A transação revalida a associação e as permissões do ator e aplica os efeitos locais imediatos. O recibo já cifrado do executor guarda a origem e a chave de repetição derivada da conexão. [Implementação](../../../storage/workflow-input-validation-profile.js) · [API de criptografia do Node.js](https://nodejs.org/api/crypto.html#cryptocreatehmacalgorithm-key-options)

O ensaio HTTPS autenticou duas entregas concorrentes, comprovou uma única mensagem no contato e repetiu o aceite após reiniciar. O servidor recusou dados alterados, janela vencida, assinatura de outra empresa e revisão alterada. Um membro convidado pelo SMTP de validação executou uma entrega com a permissão concedida. A retirada da permissão bloqueou a entrega nova e o replay. A revisão independente pediu uma cota separada de formulários e a inclusão explícita do módulo na imagem Docker. O perfil permanece restrito à validação local. [Ensaio](../../../tests/crm-mfa-smoke.py) · [Plano](06-21-PLAN.md)
