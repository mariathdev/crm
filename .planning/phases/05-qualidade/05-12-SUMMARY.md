---
phase: 05-qualidade
plan: '12'
status: complete
completed: 2026-11-29
---

# Sessões de atendimento no PostgreSQL

A migração 087 cifra autor, funil e horários precisos. O PostgreSQL guarda dias UTC autenticados para selecionar o período antes de abrir os envelopes. O envio confirmado, a intervenção, a transferência e a troca de responsável usam a mesma transação. A sessão e sua revisão comercial usam o mesmo instante.

O restauro PostgreSQL rejeitou ausência de sessão, marcador ausente, lacuna intermediária e marcador anterior à última sessão. O ensaio integrado confirmou encerramento mesmo quando o atendimento já estava em modo automático, três sessões após troca de responsável e transferência e duas amostras visíveis ao atendente responsável. Passaram 15 verificações integradas e 51 testes focados na revisão independente. O Chromium em 1440 e 390 px exibiu duração e amostras e exportou CSV e PDF.

As medições cobrem sessões observadas na prévia a partir desta versão. As sessões arquivadas e as conversas externas continuam na conciliação.
