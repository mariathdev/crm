---
phase: 04-migracao
plan: '64'
status: complete
requirements: [DAT-01, IDT-01, AUTO-01, JOB-01, CRY-01]
---

# MIG-62 · Conciliação de reservas e efeitos da automação

O inventário verifica reservas de entrada, execução e webhook com a definição, a caixa de entrada, a execução e seus logs na mesma cópia aceita. A execução exige correspondência da reserva, candidato único e cronologia compatível. A ligação do webhook também exige a mensagem de entrada entre a reserva e a abertura da execução. Os relatórios conservam ordinais, códigos técnicos e o estado pausado. [Procedimento](../../../storage/migrations/README.md#conciliação-dos-recebimentos-e-efeitos-da-automação)

A revisão independente conferiu casos com períodos equivalentes e ilegíveis, abertura posterior à execução, canal alterado e logs de envio após cancelamento. O ensaio usou duas empresas com IDs legados iguais e evidências distintas. Uma reserva de webhook sem execução permanece pendente. A MIG-64 verifica o caminho em que a falha ao gravar o diagnóstico encobre o erro original. [Registro da falha](04-66-PLAN.md)

Passaram 602 testes no Docker, 46 no recorte de automação e quatro no PostgreSQL com restauro. Os cinco testes focados incluíram entrada real do motor com transportes sintéticos e preservação dos bytes da origem. A prévia local respondeu HTTP 200. [Arquivo cifrado das reservas](04-65-PLAN.md) · [Registro de falhas de webhook](04-66-PLAN.md)
