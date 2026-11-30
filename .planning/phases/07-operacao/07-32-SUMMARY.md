---
phase: 07-operacao
plan: '32'
status: complete
completed: 2026-11-29
---

# OPS-35 · Texto autenticado das transcrições

O arquivo individual inclui os trechos das agendas autorizadas, na ordem da fonte e com indicador de lacuna. A leitura reaproveita a abertura criptográfica do detalhe, usa uma transação de leitura consistente e reconfirma as permissões entre páginas. O limite total de 16 MiB de envelopes e 8.000 trechos se soma ao limite do JSON individual. [Exportação](../../../storage/inbox-contact-export.js) · [Arquivo](../../../storage/meeting-transcripts.js)

A revisão pediu que a exportação usasse o pool de leitura e aplicasse um limite cumulativo. O ensaio PostgreSQL restaurado confirmou três páginas ordenadas, revogação entre páginas, recusa pelo limite do JSON e pelo limite cumulativo de envelopes, e preservação das lacunas. O reteste do arquivo e da rotação de chaves terminou com código zero. [Ensaio](../../../tests/postgres-legacy-meeting-transcripts.test.js)
