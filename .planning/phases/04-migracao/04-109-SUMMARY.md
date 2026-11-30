---
phase: 04-migracao
plan: '109'
status: complete
requirements: [DAT-01, IDT-02, JOB-01]
---

# MIG-107 · Destinatário vinculado ao envio de WhatsApp

A intenção e o recibo usam o mesmo telefone canônico em seus envelopes cifrados. A autorização no aceite e no início compara o contato corrente com o destinatário gravado. A confirmação e a reentrega conferem empresa, telefone, contato, canal e conta. Os comandos históricos para os demais canais e as campanhas preservam a estrutura anterior.

O ensaio PostgreSQL verificou bloqueio de LID, contato com telefone alterado, recibo divergente e reentrega do mesmo comando sem reenviar. O aceite pelo serviço existente gravou o histórico no PostgreSQL. A prova incluiu isolamento e retorno de duas empresas, três testes HTTP e 14 testes de intenção e conciliação. A revisão independente conferiu o confronto dos dois envelopes já confirmados. A próxima etapa liga a verificação ao comprovante do adaptador. [Plano](04-109-PLAN.md)
