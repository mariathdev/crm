---
phase: 04-migracao
plan: '16'
status: complete
requirements: [DAT-01, FUN-01, CRY-01]
---

# MIG-14 · Vínculos cifrados de leads com funis

O carregador usa o plano da caixa para selecionar IDs de lead com precisão de 64 bits e o plano de funis para resolver os destinos. Os dois planos são derivados do mesmo manifesto raiz no JavaScript e no PostgreSQL. Contato, etapa e checkpoints têm chaves compostas por empresa. O envelope autentica os vínculos disponíveis para consulta, o manifesto e o tamanho do lote. Resultado, fixação, valor, motivo, origem e referências históricas de regras ficam cifrados.

O destino é comparado com os contatos decifrados da cópia imutável antes de abrir a transação de gravação. A transação confere novamente o envelope sob `FOR SHARE` e revalida o catálogo. A reaplicação confere a projeção e as coordenadas. A leitura e a importação informam a quantidade de vínculos existentes em funis arquivados para conciliação antes do corte.

O PostgreSQL descartável restaurou quatro vínculos, quatro contatos e oito checkpoints de duas empresas. O ensaio confirmou o ID de 64 bits, a regra removida, o esquema histórico, a recusa de manifesto cruzado, o rollback após alteração concorrente do contato e a retomada. Seis verificações passaram no PostgreSQL e 495 testes Node passaram no Docker. A revisão independente aprovou a integridade de escopo. [Histórico comercial](04-17-PLAN.md)
