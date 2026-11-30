---
phase: 07-operacao
plan: '02'
status: complete
completed: 2026-11-29
---

# Sonda de prontidão PostgreSQL

A prova integrada confirmou resposta 204 e corpo vazio quando o escritor e a relação PostgreSQL exigida estão disponíveis, 503 sem o escritor e 404 para Host público ou cabeçalho de encaminhamento. A sonda consulta apenas metadados de acesso a uma relação e aceita o Host local e a conexão IPv4 por loopback. Passaram as 15 verificações de corte e restauração e a revisão independente.

O endpoint local ficou disponível em `/health/postgres` na prévia. O monitoramento de hospedagem e os alertas ainda dependem do ambiente de homologação. [Configuração do escritor](../../../storage/demo-postgres-writer.js)
