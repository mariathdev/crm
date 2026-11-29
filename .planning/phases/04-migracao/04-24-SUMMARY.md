---
phase: 04-migracao
plan: '24'
status: complete
requirements: [DAT-01, ADS-01, JOB-01, CRY-01]
---

# MIG-22 · Carga cifrada das vendas de conversão

O seletor abre somente a página autorizada depois de conferir a cópia. A configuração pausada e os eventos comerciais são autenticados antes de gravar. A migração 016 exige o ganho da mesma empresa, plano, lead, funil e instante UTC. A unicidade por empresa, lead e funil mantém a regra de deduplicação do SQLite inclusive entre páginas.

O envelope preserva os dados de cliente, o instantâneo da atribuição, a chave estável e os identificadores originais. As vendas com vínculo conferido usam as coordenadas relacionais do ganho. Quando o evento está ausente, o lead mudou após mesclagem ou há outra divergência de consistência, a venda permanece cifrada para conciliação, com as coordenadas relacionais vazias.

O ensaio PostgreSQL restaurou quatro vendas e quatro checkpoints de duas empresas. Confirmou ganho antes da transferência, ID máximo de 64 bits, mesclagem, evento ausente, falta de chave, rollback, replay e rejeição de duplicidade. Passaram cinco verificações da história no PostgreSQL, 509 testes no Compose Linux e a revisão independente. [Entregas de conversão](04-25-PLAN.md)
