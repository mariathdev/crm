# Cartões de lacunas (CRM)

Criados em 2026-12-19. Fluxo de validação: `e2e/flows/repro-p1.mjs` e `smoke.mjs`.

## C1 — Conexões de aplicativos não carrega no perfil PostgreSQL
- Aceite: `GET /api/integration-oauth` responde 200 ou a tela explica que o perfil não suporta; sem "As conexões ainda não carregaram".
- Validar: `crm-e2e run repro-p1` em Docker/PostgreSQL; comparar prints.
- Nota: o 409 vem de `unavailable()` em src/db/demo/postgres-writer.js ("ensaio de escrita"): rota fora da lista permitida do perfil. Pode ser limite intencional, não defeito.

## C2 — IA sem agentes/provedores no PostgreSQL
- Aceite: `GET /api/ai/agents` e `/api/ai/providers` sem 409, ou estado vazio claro na tela.
- Validar: smoke com 0 respostas 409; print da tela de IA.

## C3 — Contrato de erro da Agenda difere entre perfis
- Aceite: POST /api/calendar-events e /api/ai/calendar-actions com corpo vazio dão o mesmo status e formato nos dois perfis, nunca 500.
- Validar: `repro-p1` em SQLite e PostgreSQL. Hoje: 404 (SQLite), 400 e 409 (PostgreSQL).

## C4 — Telas sem dados de demonstração
- Aceite: com a semente, Agenda e demais telas mostram conteúdo (hoje "Nenhuma agenda disponível").
- Validar: smoke com semente + folha de evidências.

## C5 — WhatsApp: configuração padrão aceita antes do QR (a reproduzir)
## C6 — FFmpeg verificável no PATH + gravação de áudio no navegador (a reproduzir)
## C7 — SSE: teste de limite determinístico com 8 streams (a reproduzir)
