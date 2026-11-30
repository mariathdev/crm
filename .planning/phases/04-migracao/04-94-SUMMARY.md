---
phase: 04-migracao
plan: '94'
status: complete
completed: 2026-11-30
---

# Arquivo de campanhas PostgreSQL

A migração 105 preserva a campanha e cada passo com conta, horário, estado, vínculo e referência histórica do anexo. A cópia de origem é aberta a partir do inventário congelado de cada empresa. O manifesto usa autenticação por registro com a chave histórica fixada. A carga recusa arquivo alterado, bytes inválidos e destinatário divergente. Nenhum passo histórico entra na fila operativa.

Os 16 testes de corte e restauro importaram duas campanhas e quatro passos, repetiram a carga sob as mesmas contagens e confrontaram a cópia com a prova preservada fora do banco. Foram recusados o manifesto antigo, o destinatário divergente, a evidência vazia e as cópias sem campanha ou chave vinculada. A revisão independente confirmou isolamento, proteção de texto, envelhecimento de chaves e verificação após omissão. Passaram 24 testes Node, 15 casos de codificação e sondagens adicionais. O ensaio final consolidou os arquivos de controle SQLite da massa histórica antes de calcular o manifesto.

O runbook orienta a conferência independente dos objetos históricos e o armazenamento privado da evidência. O plano 04-95 trata o retorno da publicação entre destinos PostgreSQL.
