---
phase: 04-migracao
plan: '85'
status: complete
completed: 2026-11-30
---

# Mensagem da automação na conversa de demonstração

A execução manual pode registrar uma mensagem de texto na conversa sintética. O servidor exige acesso à conversa e permissão de resposta. O texto usa o contexto dos efeitos anteriores do caminho, inclusive uma etapa gravada antes da mensagem. Supressão ou intervenção humana impede a gravação e reverte etiquetas e movimentações daquele comando.

A migração 095 associa a mensagem ao recibo por empresa, contato e comando. Os dois lados exigem sua referência no commit. A autoria e o marcador da mensagem são autenticados, e a execução fica fora das métricas de resposta humana. O corte integrado passou 15 testes. O PostgreSQL recusou separadamente a cópia sem a mensagem e a cópia sem o recibo. O restauro íntegro recuperou o texto e devolveu o recibo original no replay.

Chromium em 1440 e 390 px perdeu a primeira resposta e repetiu o comando por teclado. O histórico confirmou uma mensagem com autoria da automação e a etiqueta aplicada uma vez. A revisão independente passou 33 testes e sondagens de autorização, integridade e métricas. A mensagem adiada segue pelo plano 04-86.
