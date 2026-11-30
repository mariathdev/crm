---
phase: 07-operacao
plan: '14'
status: complete
completed: 2026-11-30
---

# Recuperação pontual do PostgreSQL

O Compose aplicou o esquema 093 ao PostgreSQL 18.7 em um contêiner sem rede e com armazenamento temporário. O manifesto SHA-256 da cópia física passou no `pg_verifybackup`. A recuperação preservou um registro gravado depois da cópia e excluiu do destino uma exclusão confirmada depois do ponto escolhido, no mesmo segmento WAL. As políticas RLS continuaram isolando duas empresas sintéticas. A cópia privada do segmento necessário foi retirada para verificar a recusa do servidor.

A execução local levou 219 ms para a cópia e verificação, 239 ms para o arquivo do WAL solicitado e 170 ms para restauro e consulta. A execução independente mediu 233 ms, 264 ms e 185 ms e confirmou o isolamento do Compose. As duas medições são de um cenário sintético em memória.

O CI e o verificador da versão exigem a etapa de recuperação pontual. O comando local é `docker compose run --rm postgres-recovery`. A custódia e retenção cifrada dos arquivos WAL, a recuperação coordenada com objetos e chaves e as metas contratuais ficam no aceite da operação. [Recuperação contínua do PostgreSQL 18](https://www.postgresql.org/docs/18/continuous-archiving.html) · [Verificação de cópia física](https://www.postgresql.org/docs/18/app-pgverifybackup.html)
