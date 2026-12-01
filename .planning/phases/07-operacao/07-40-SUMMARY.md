---
phase: 07-operacao
plan: '40'
status: complete
completed: 2026-12-01
---

# OPS-43 · Alerta recebido após reinício do observador

Um coletor local recebeu pela saída padrão o evento de indisponibilidade de uma sonda HTTP 503. O observador foi encerrado por SIGKILL. Um novo processo leu o diário privado e o coletor recebeu a recuperação depois do retorno de HTTP 204. Os dois eventos coincidiram no coletor e no diário. A duração partiu do primeiro instante anterior ao reinício. O teste conferiu os sinais de saída, permissões do arquivo, encerramento do incidente e ausência de corpo ou detalhes da sonda nos canais coletados.

Quatro testes passaram no contêiner Linux, incluindo a prova de reinício e correlação. A revisão independente pediu a comparação com o instante anterior e a drenagem dos dois processos antes de verificar a saída. A prova cobre um coletor sintético local. O exercício com o destinatário de plantão está no aceite operacional. [Regressão](../../../tests/postgres-health-observer.test.js) · [Runbook](../../../deploy/VPS.md)
