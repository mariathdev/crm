---
phase: 07-operacao
plan: '38'
status: complete
completed: 2026-12-01
---

# OPS-41 · Recursos sob carga e retorno da prontidão

Na revisão `7045647`, a prévia descartável em Windows/Docker Compose com PostgreSQL 18.7, esquema 137, processou 1.600 requisições em 41,73 s. Foram 12 operadores e 1.200 requisições na empresa principal e quatro operadores e 400 na segunda. As duas assinaturas SSE conservaram o isolamento e todos os cenários tiveram zero erro. As amostras de resposta reconheceram os mesmos recibos de envio na repetição.

| Rota | p95 da empresa principal | p95 da segunda |
|---|---:|---:|
| Quadro | 949,25 ms | 791,19 ms |
| Entrada | 301,91 ms | 498,43 ms |
| Envio simulado | 1.662,95 ms | 1.549,50 ms |
| Repetição | 474,70 ms | 477,93 ms |
| Métrica da conversa | 460,55 ms | 844,16 ms |

Em 21 amostras de `docker stats`, os máximos amostrados de memória foram 375,1 MiB na aplicação e 79,54 MiB no PostgreSQL. O volume do PostgreSQL cresceu de 76.932 para 77.812 KiB e o banco de 20.928.191 para 21.583.551 bytes. O volume da aplicação ficou em 28 KiB. O pulso agregado antes e depois registrou zero trabalhos vencidos ou pausados e zero tentativas incertas. As idades ficaram nulas nas duas observações.

Em seguida, o ensaio parou o contêiner PostgreSQL da porta descartável e iniciou o mesmo destino. A sonda passou de HTTP 204 para 503 e retornou a 204, com corpos vazios. Os eventos de indisponibilidade e recuperação usaram o mesmo identificador. O observador mediu 8,1 s e o cronômetro da falha induzida registrou 8,3 s até o evento de recuperação. A leitura por API confirmou a mensagem gravada antes da falha. A medição cobre uma parada controlada do banco com armazenamento preservado. O RTO completo, RPO e capacidade contratada exigem o exercício operacional acordado.

Para repetir, suba uma prévia descartável e execute `python tests/postgres-load-smoke.py --login-file <perfil-privado> --mixed --workers 12 --rounds 10 --peer-workers 4 --peer-rounds 10`. Amostre os contêineres da aplicação e do PostgreSQL com `docker stats --no-stream` durante a carga. Compare `pg_database_size(current_database())`, a ocupação dos volumes e o pulso agregado ao início e ao fim. Execute o observador com a porta descartável antes da parada controlada.

[Carga](../../../tests/postgres-load-smoke.py) · [Pulso](../../../deploy/postgres-queue-pulse.sql) · [Observador](../../../deploy/postgres-health-observer.mjs)
