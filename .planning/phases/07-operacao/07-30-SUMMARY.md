---
phase: 07-operacao
plan: '30'
status: complete
completed: 2026-11-29
---

# OPS-33 · Compromissos na portabilidade individual

O JSON inclui título, descrição, local, estado e horário dos compromissos autorizados do contato. A leitura usa as mesmas regras de carteira e agenda, com verificação da versão de acesso antes da resposta. A exportação geral conserva seus campos. A projeção omite participantes, URLs e informações de integração. A revisão conferiu a recusa de conjuntos acima do limite. [Rota](../../../server.js) · [Arquivo](../../../storage/inbox-contact-export.js)

O Chromium confirmou os compromissos de dois contatos, a omissão de uma agenda privada e a retirada do compromisso quando a agenda compartilhada passou a privada. O ensaio cifrado confirmou a agenda arquivada do contato e repetiu o resultado no PostgreSQL restaurado. As duas provas terminaram com código zero. [Chromium](../../../tests/crm-mfa-smoke.py) · [Agenda arquivada](../../../tests/postgres-legacy-calendar-events.test.js)
