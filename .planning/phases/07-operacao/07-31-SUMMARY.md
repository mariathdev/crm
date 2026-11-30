---
phase: 07-operacao
plan: '31'
status: complete
completed: 2026-11-29
---

# OPS-34 · Índice das transcrições autorizadas

A consulta filtra empresa, contato, agenda e origem da importação. A revisão apontou que o primeiro limite poderia contar sessões de agendas invisíveis. O ajuste usa os ordinais do diretório autenticado antes do limite e confirma o vínculo do compromisso e o envelope depois da seleção. O índice traz somente identificação, compromisso, título, estado e datas. [Arquivo](../../../storage/meeting-transcripts.js) · [Projeção](../../../storage/inbox-contact-export.js)

A jornada HTTPS confirmou a omissão do índice sem acesso de agenda. O ensaio PostgreSQL leu o registro cifrado do titular correto, recusou outro perfil e outra empresa e confirmou o mesmo índice no destino restaurado. O reteste saiu com código zero. O alcance ao limite de 800 sessões privadas foi conferido na ordem do SQL durante a revisão. [Ensaio](../../../tests/postgres-legacy-meeting-transcripts.test.js)
