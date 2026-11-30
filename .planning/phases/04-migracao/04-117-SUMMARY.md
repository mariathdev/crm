---
phase: 04-migracao
plan: '117'
status: complete
requirements: [EML-01, DAT-01, JOB-01, CRY-01, IDT-02]
---

# MIG-115 · SMTP vinculado à caixa provisionada

O PostgreSQL 130 grava o vínculo entre envio e caixa na mesma empresa. A revisão do relay e o remetente ficam no envelope. O executor abre o comprovante e verifica acesso ao contato antes da reserva. Após o STARTTLS revalida a reserva, o remetente e as permissões antes do SMTP. A cópia exige a caixa e distingue bloqueio, pausa e incerteza.

O ensaio focal restaurou seis tentativas em duas empresas com o mesmo ID de caixa, remetentes distintos e RLS ativa. Recusou ausência da caixa, troca do relay, repeti??o divergente e nova entrega da reserva restaurada. O SQL de isolamento passou. A prova integrada do Chromium restaurou nove tentativas SMTP e o cadastro da caixa no PostgreSQL. [Plano](04-117-PLAN.md)
