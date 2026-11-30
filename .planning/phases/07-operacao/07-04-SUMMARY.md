---
phase: 07-operacao
plan: '04'
status: complete
completed: 2026-11-29
---

# Recuperação após perda do PostgreSQL

O ensaio interrompeu somente o PostgreSQL da prévia sintética. A sonda deixou de retornar 204 e a escrita de teste ficou indisponível. A medição dessas duas condições terminou 4,39 s após o comando de parada. O Docker registrou o reinício da aplicação após a perda da sessão que detém a trava de escritor.

A sonda voltou a 204 em 3,10 s após o comando de partida do banco. O mesmo login recuperou um histórico idêntico, inclusive os bytes do anexo gravado antes da falha. A mutação tentada durante a pane não apareceu no histórico. Os tempos descrevem a prévia de uma máquina e a retomada do mesmo volume. A aferição de metas contratadas e a recuperação de outro volume seguem na fase 7.
