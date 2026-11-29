---
phase: 04-migracao
plan: '35'
status: complete
requirements: [DAT-01, REU-01, AGE-01, CRY-01]
---

# MIG-33 · Inventário de transcrições e materiais de reuniões

O inventário abre instantâneos locais verificados pelo manifesto e mantém a comparação do conteúdo no SQLite. As sessões usam a ordem do inventário de compromissos da mesma empresa. Os vínculos de lead usam a criação do evento e da sessão como evidência temporal. O relatório contém estados, instantes normalizados, lacunas e ordinais.

O cenário de referência conciliou três sessões, quatro trechos, um recibo e oito solicitações em duas empresas. A revisão confirmou que pedidos órfãos, com hash inválido, erro incompatível ou conteúdo divergente exigem conciliação. Recibos sem arquivo coerente ficam pendentes. Respostas vazias, pedidos interrompidos e texto confirmado ainda sem trecho preservam estados distintos, com novas solicitações pausadas. O vínculo de origem do cache legado depende da aquisição por empresa e do manifesto aceito. [Procedimento](../../../storage/migrations/README.md#inventário-de-transcrições)

Passaram 48 testes focados no Windows, 539 no Compose Linux, a regressão PostgreSQL e a revisão independente. A prévia local respondeu HTTP 200. [Carga cifrada de sessões e trechos](04-36-PLAN.md)
