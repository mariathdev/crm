---
phase: 03-postgresql
verified: 2026-11-28
status: passed
score: 4/4
scope: fatia-sintetica
---

# Verificação local da fase 3

| Critério | Evidência |
|---|---|
| Contexto e persistência | PostgreSQL 18.7 privado com papéis de migração, execução e backup. Contexto transacional por empresa, conexão reutilizada, chaves compostas e RLS forçada nas migrações 001 a 004. |
| Proteção e recuperação | Envelopes autenticados, busca exata HMAC, rotação OpenBao 2.7.3, abertura de versões históricas e escrita revertida ao cair o serviço de chaves. `pg_dump` e volume cifrado restaurados em outro banco e outra pasta. Os marcadores sintéticos permanecem fora do conteúdo legível das cópias. |
| Compatibilidade e isolamento | Ensaio pelas rotas reais em duas empresas com IDs iguais e 85 mensagens por conversa. Respostas, exportação, download e Range reconciliados com o SQLite. A prova recusa usuário fora do escopo, sessões trocadas durante leitura e cargas divergentes, e retoma uma mídia interrompida. |
| Medição local | A repetição de 21 páginas de 80 mensagens mediu p95 de 17,58 ms com chaves em memória. A busca de 21 consultas em 240 contatos mediu p95 de 9,36 ms no mesmo ambiente. O ensaio OpenBao, com outra massa, mediu p95 de 10,35 ms em 21 buscas. As medidas de capacidade usam volume e topologia aprovados na fase 7. |

Esta fase aceita uma fatia sintética. A migração integral, o corte de escrita, a transição da fila e a preparação de chaves duráveis seguem no roteiro. [Histórico e mídia](03-08-SUMMARY.md) · [Anexos e restauro](03-04-SUMMARY.md) · [OpenBao](03-05-SUMMARY.md) · [Busca exata](03-07-SUMMARY.md)
