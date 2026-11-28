---
phase: 04-migracao
plan: '11'
status: complete
requirements: [DAT-01, INB-01, CRY-01]
---

# MIG-10 · Ensaio completo da caixa de entrada

O importador offline coordena vínculos de identidade, contatos, páginas de mensagens e referências de anexos na ordem das dependências. Usa o mesmo manifesto conferido e os carregadores com transações por lote. Em caso de falha, a saída identifica só a posição técnica e um código de erro permitido. A retomada reaplica e confere os lotes já confirmados.

A conciliação compara IDs, relacionamentos, contagens e checkpoints em uma consulta por empresa sob RLS. O papel de auditoria `crm_backup` verifica a presença das empresas antes e depois da escrita. Um bloqueio transacional consultivo confirma que as duas conexões apontam para a mesma base. A saída registra os totais e digests do plano.

O ensaio com dados sintéticos retomou cinco checkpoints após uma falha induzida e conferiu duas empresas com IDs locais coincidentes e uma empresa sem caixa provisionada. Também recusou papel incorreto, conexão a outra base e registros extras, inclusive de empresa ausente do manifesto. Passaram seis verificações no PostgreSQL descartável e 473 testes Node no Compose Linux. A revisão independente aprovou a migração. O custo das conferências repetidas do manifesto ainda precisa ser medido com volume representativo antes do corte. [Inventário do funil comercial](04-12-PLAN.md)
