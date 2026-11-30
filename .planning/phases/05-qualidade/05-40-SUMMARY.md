---
phase: 05-qualidade
plan: '40'
status: complete
completed: 2026-11-30
---

# QA-40 · Paginação da caixa privada

O ensaio HTTPS com Chromium sobre PostgreSQL 137 percorreu quatro páginas de uma caixa IMAP privada com limite de um registro. O titular recebeu os quatro IDs na ordem da lista completa, com total e indicação de próxima página coerentes. O operador com acesso ao lead e direito de exportar recebeu 404 nas duas primeiras páginas da caixa, total zero e nenhuma mensagem na listagem geral, e a exportação do lead sem histórico privado.

A bateria HTTPS terminou com código zero. A prova isolada de IMAP confirmou cursores, reinício e restauro cifrado de duas empresas em paralelo à regressão de produto. [Jornada de navegador](../../../tests/crm-mfa-smoke.py) · [Ensaio de restauro](../../../tests/postgres-context-smoke.py)
