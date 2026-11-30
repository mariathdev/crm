---
phase: 04-migracao
plan: '113'
status: complete
requirements: [AGE-01, INT-01, DAT-01, JOB-01, CRY-01]
---

# MIG-111 · Intenção de publicação da agenda

O esquema 126 vincula a revisão e a intenção por referências recíprocas. A transação captura o destino autenticado e a chave do comando. Editar e cancelar conservam o destino. O preparo da cópia verifica a presença da intenção, autentica as revisões em lotes e pausa as publicações.

O PostgreSQL restaurou quatro intenções em duas empresas e recusou omitir o vínculo. O teste interrompeu a escrita após o INSERT da intenção, e o horário pôde ser ocupado pela operação seguinte. Duas edições simultâneas com a mesma chave produziram uma só intenção. A revisão independente confirmou captura imutável, leitura paginada e pausa. O SQL de isolamento e o Chromium integrado terminaram com código zero. O destino de publicação está disponível por injeção no perfil de teste. [Plano](04-113-PLAN.md)
