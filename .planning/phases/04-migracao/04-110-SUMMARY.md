---
phase: 04-migracao
plan: '110'
status: complete
requirements: [DAT-01, INB-01, IDT-02, JOB-01]
---

# MIG-108 · Confirmar o ACK de envio do WhatsApp

O adaptador abre a prova da conta pareada no PostgreSQL antes e depois da chamada. O identificador de mensagem é reservado antes de escrever no socket. A confirmação exige o ACK separado e correlacionado a ID, classe, destinatário e conta ativa. O envio de texto desativa a consulta de prévia de URL.

A prova simulada usou sessão restaurada, conta e ACK divergentes, recusa do provedor e ACK positivo. As sondas independentes testaram também tempo limite, socket fechado, retorno local sem ACK e perda da sessão. A espera removeu os listeners nos ramos verificados. Passaram 11 casos focados, 14 regressões do adaptador e 3 provas PostgreSQL. A confirmação pelo WhatsApp comercial depende da homologação do protocolo com uma conta aprovada. [Plano](04-110-PLAN.md)
