---
phase: 04-migracao
plan: '53'
status: complete
requirements: [DAT-01, IDT-01, EML-01, CRY-01]
---

# MIG-51 · Arquivo cifrado dos anexos de e-mail

A carga confere o arquivo na cópia congelada, a autoria e a titularidade no escopo aceito e o envelope autenticado da mensagem. A migração 033 liga a posição do anexo à contagem, aos metadados e ao envelope exato da mensagem. Nome, tipo, identificadores e bytes ficam cifrados. Anexos órfãos ou inválidos permanecem pendentes, e a incerteza da ordem acompanha o arquivo recuperado. [Procedimento](../../../storage/migrations/README.md#carga-e-restauro-dos-anexos-de-e-mail)

A revisão independente confirmou a preservação de nomes legados preenchidos com espaços, da ordem em fontes com coluna `rowid` explícita e da classificação da ordem em fontes sem esse dado. O PostgreSQL restaurou quatro anexos, três mensagens e duas caixas com seus checkpoints, incluindo um anexo de 10 MiB. A entrega e a publicação ficaram pausadas.

Passaram 56 testes focados no Windows, 581 no Compose Linux e a regressão PostgreSQL. O ensaio de isolamento validou reversão e reaplicação até a migração 033. A prévia local respondeu HTTP 200. [Conciliação da carga de e-mail](04-54-PLAN.md)
