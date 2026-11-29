---
phase: 04-migracao
plan: '22'
status: complete
requirements: [DAT-01, ADS-01, JOB-01, CRY-01]
---

# MIG-20 · Inventário das conversões de anúncios

O leitor usa a cópia imutável conferida no catálogo e no histórico comercial. Preserva o cursor e as bases de ativação de 64 bits e usa o maior ID de todos os eventos para identificar divergências. A venda liga o funil e o lead ao evento de ganho original mesmo após transferência. Quando uma mesclagem deixa o lead original ausente, a projeção mantém os dois IDs como informação para conciliação.

Entregas confirmadas permanecem terminais. Uma entrega `sending` mantém o estado original e fica `uncertain` para a retomada. Pendências aguardam liberação e passam por revisão quando a venda, conexão ou configuração diverge. O inventário verifica a unicidade das chaves de idempotência sem projetar seus valores, que deverão ser preservados no lote cifrado de entregas.

O ensaio conferiu cinco vendas em duas empresas, ausência de anúncios em uma terceira e ausência de caixa em uma quarta. Passaram 33 testes focados no Windows, 507 no Compose Linux e a revisão independente. A projeção foi produzida sem usar o cofre legado ou chamar provedores. [Carga das configurações](04-23-PLAN.md)
