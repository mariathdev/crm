---
phase: 04-migracao
plan: '05'
status: complete
requirements: [DAT-01, IDT-01, IDT-02]
---

# MIG-04 · Lote de vínculos no PostgreSQL

A migração 008 cria `crm.imported_memberships` com RLS forçada e chave estrangeira composta pelo ID do lote e pela empresa. O papel `crm_runtime` consulta ou insere dentro do escopo da transação. A cópia lógica é feita pelo papel `crm_backup`. A projeção inclui somente IDs, estados, papéis, capacidades e revisões. A autenticação da VPS continua vinculada ao ambiente publicado.

O carregador usa o SHA-256 do manifesto congelado para derivar um ID estável por empresa. Os vínculos e o checkpoint são persistidos na mesma transação e comparados antes do commit. A reaplicação valida todos os vínculos no destino. O destino conserva revisões até o limite inteiro seguro da origem.

O roteiro `python -X utf8 tests/postgres-context-smoke.py` passou no PostgreSQL isolado. Os cinco testes do lote cobrem falha após a escrita antes de confirmar, rollback dos vínculos e checkpoint, reaplicação, divergência na projeção, vínculo revogado, revisão `2147483648` e escrita fora da empresa. A prova da chave estrangeira usa escopo autorizado e um lote pertencente à outra empresa. A cópia lógica incluiu cinco vínculos e seis checkpoints e a busca por marcadores de autenticação ficou vazia. O ensaio confirmou também migrações 001 a 008 repetíveis e rollback do DDL. O reteste independente aprovou a compatibilidade da revisão e a referência composta.

[Próximo lote da caixa de entrada](04-06-PLAN.md)
