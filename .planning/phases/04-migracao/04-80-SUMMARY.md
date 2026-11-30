---
phase: 04-migracao
plan: '80'
status: complete
completed: 2026-11-30
---

# Decisão de automação ao fim de uma espera

O agendamento autentica as permissões necessárias aos dois caminhos e identifica a revisão da espera cifrada. No vencimento, a fila lê a conversa e escolhe o estado atual sob bloqueio. A execução exige as permissões do efeito escolhido e grava a confirmação com o efeito na mesma transação. Os envelopes anteriores permanecem legíveis.

O corte integrado passou 15 verificações. O ensaio agendou sobre um estado, alterou o marcador, retirou a permissão do caminho alternativo e retomou a espera após reinício. O caminho autorizado moveu uma etapa. Outra espera ficou bloqueada pelo efeito sem permissão. O restauro recuperou o mesmo recibo do caminho aplicado com o ator original e sem reaplicar nada. A revisão independente conferiu compatibilidade, adulteração e reautorização com o repositório e a cifra reais.

Em Chromium 1440 e 390 px, as duas escolhas foram confirmadas depois de perder a resposta e recarregar. O recorte cobre uma espera antes da condição inicial sobre a conversa.
