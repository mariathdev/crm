---
phase: 05-qualidade
plan: '31'
status: complete
completed: 2026-11-29
---

# QA-31 · Oposição pela ficha

O CRM oferece o registro a quem pode editar a ficha. O diálogo explica o efeito e abre com foco em Cancelar. Escape devolve o foco à ação. Depois de confirmar, o foco vai para o status de envio bloqueado. A revisão encontrou a reconstrução da ficha interrompida por um rascunho de origem em edição. O controle de oposição agora é atualizado separadamente e preserva o rascunho.

No Chromium a 390 px, um PATCH antigo entregue depois de mudar de ficha foi descartado. A confirmação real conservou o valor do rascunho e bloqueou o envio no PostgreSQL. A releitura após reiniciar exibiu o estado persistido. [Jornada](../../../tests/crm-mfa-smoke.py)
