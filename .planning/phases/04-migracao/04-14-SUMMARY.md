---
phase: 04-migracao
plan: '14'
status: complete
requirements: [DAT-01, FUN-01]
---

# FUN-02 · Concorrência no arquivamento de funis

O arquivamento lê a contagem e o estado do funil dentro de `BEGIN IMMEDIATE`, a mesma transação de escrita usada na criação e na transferência de leads. A substituição de regras usa o catálogo observado sob esse bloqueio. As alterações de etapas e de metadados consultam o estado atual antes de gravar, incluindo a atribuição de IDs e o funil padrão. A semeadura inicial confere novamente as etapas do funil original depois de adquirir o bloqueio.

O PUT de etapas devolve o catálogo gravado pela transação, com a contagem filtrada pelas permissões do usuário. Duas conexões confirmaram oito casos de concorrência, incluindo um lead gravado antes do arquivamento, regra desativada em um funil arquivado e uma edição de etapas posterior ao commit. Os vínculos legados encontrados em funis arquivados seguem sinalizados para conciliação antes do corte.

Passaram 37 testes focados no Windows, 493 testes Node em Docker Linux e 23 verificações de funis no Chromium. A revisão independente aprovou 46 verificações focadas. A atualização opera no código da aplicação e usa o esquema SQLite existente. [Próximo plano](04-15-PLAN.md)
