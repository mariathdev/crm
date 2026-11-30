---
phase: 04-migracao
plan: '111'
status: complete
requirements: [DAT-01, INB-01, IDT-02, JOB-01]
---

# MIG-109 · Fila de WhatsApp e histórico no PostgreSQL

A porta de envio seleciona o canal e a conta na empresa, com permissão da carteira antes de abrir o endereço do contato. A disponibilidade é conferida no aceite, na reserva e na sessão do adaptador. O escritor de validação injeta o registro de sockets somente para origem local com WebAuthn.

O ensaio PostgreSQL usou a fila e a sessão de uma cópia restaurada. Confirmou uma mensagem e conservou o mesmo resultado ao reabrir o serviço. Uma segunda empresa com o mesmo canal e contato permaneceu isolada. A falta de ACK preservou a tentativa incerta e a pausa recusou a chamada. O perfil PostgreSQL e a revisão independente passaram. A prova de navegação segue no 04-112. [Plano](04-111-PLAN.md)
