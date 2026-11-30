---
phase: 07-operacao
plan: '24'
status: complete
completed: 2026-11-29
---

# OPS-27 · Alertas duráveis de prontidão PostgreSQL

O observador Linux grava a indisponibilidade e a recuperação em um diário privado antes de emitir o evento. Ao reiniciar, recupera o incidente ativo com o mesmo identificador e conserva o primeiro instante observado para calcular a duração. O diário tem uma trava por porta e guarda apenas estado operacional.

O ensaio isolado em Docker desligou um processo do observador durante um HTTP 503, reiniciou outro e retornou HTTP 204. A saída e o arquivo confirmaram dois eventos com o mesmo identificador e ausência do corpo da sondagem. Os testes de regressão conferiram concorrência, permissões, cauda interrompida e rejeição de registro inválido. O destino dos alertas e a escala de plantão permanecem pendentes para o aceite operacional. [Teste](../../../tests/postgres-health-observer.test.js) · [Runbook](../../../deploy/VPS.md)
