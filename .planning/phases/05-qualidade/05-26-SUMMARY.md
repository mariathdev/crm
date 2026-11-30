---
phase: 05-qualidade
plan: '26'
status: complete
completed: 2026-11-29
---

# QA-26 · Identificar a conversa após uma resposta bloqueada

A lista e o leitor usam o primeiro assunto disponível na conversa. A lista conserva o estado da tentativa mais recente e o leitor mostra o assunto próprio quando diverge do título. Cada mensagem continua no escopo da caixa e mantém seu estado.

No Chromium a 390 px, o compositor enviou uma resposta sintética e outra foi bloqueada em STARTTLS. Após atualizar pelo teclado, a lista mostrou o assunto recebido junto ao estado de bloqueio. O leitor focou o título da conversa e exibiu o assunto da tentativa recusada sem rolagem horizontal. [Teste](../../../tests/crm-mfa-smoke.py)
