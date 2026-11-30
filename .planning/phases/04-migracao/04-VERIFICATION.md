---
phase: 04-migracao
status: passed
verified: 2026-11-29
scope: homologacao-sintetica
---

# Fase 4 · Verificação do corte PostgreSQL

| Critério | Evidência |
|---|---|
| Dados cifrados, objetos, empresas e checkpoints reconciliados | A cópia conjunta e a extração seletiva passaram com duas empresas. [04-75](04-75-SUMMARY.md) |
| Escritor autenticado sobre a cópia | O CRM abriu o PostgreSQL 130 e o volume restaurado, e gravou novas agendas. [Teste integrado](../../../tests/postgres-cutover-rehearsal.test.js) |
| Reserva, pausa, incerteza e deduplicação | Duas empresas verificadas no mesmo corte e no Chromium. [Agenda](04-114-SUMMARY.md) · [Automação](04-116-SUMMARY.md) · [Caixa](04-117-SUMMARY.md) · [WhatsApp](04-112-SUMMARY.md) |
| Reversão com as gravações feitas após o corte | O retorno preservou escrita, arquivos, permissão e estados de fila entre duas bases PostgreSQL. [04-95](04-95-SUMMARY.md) |
| Acompanhamento da pausa do destino | O pulso devolveu apenas agregados e conferiu filas antes e depois do preparo. [07-23](../07-operacao/07-23-SUMMARY.md) |

A jornada comercial, o aceite por conta de provedor, a privacidade e o reteste independente seguem as fases 5 a 8. [Roteiro](../../ROADMAP.md)
