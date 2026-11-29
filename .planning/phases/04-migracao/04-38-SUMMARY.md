---
phase: 04-migracao
plan: '38'
status: complete
requirements: [DAT-01, REU-01, CRY-01, JOB-01]
---

# MIG-36 · Carga cifrada do cache de solicitações de transcrição

O leitor abre a página privada após autenticar as cópias. Com operações presentes, a custódia confere seu marcador. Na ausência do arquivo, um atestado da coleta vincula empresa, manifesto e SHA-256 do cache. Os registros dessa fonte ficam pendentes de conciliação. O envelope preserva resultado, erro, hash de áudio, referência legada, estado e evidência de coleta.

Um resultado arquivado exige igualdade com o texto e o provedor do trecho autenticado. A carga também verifica a ausência de trecho para estados que a exigem. A revisão confirmou que o inventário e a leitura privada aplicam o limite de 50 mil unidades UTF-16, inclusive com caracteres suplementares e NUL. O restauro recuperou onze solicitações e onze checkpoints em três empresas, com novas tentativas pausadas e sem chamadas a provedores. [Procedimento](../../../storage/migrations/README.md#carga-e-restauro-do-cache-de-solicitações-de-áudio)

Passaram 35 testes focados no Windows, 544 no Compose Linux, cinco verificações no grupo de solicitações PostgreSQL, a regressão completa e a reaplicação de 001 a 024 com 32 tabelas sob FORCE RLS. A prévia local respondeu HTTP 200. [Coordenação da carga de agendas](04-39-PLAN.md)
