---
phase: 04-migracao
plan: '49'
status: complete
requirements: [DAT-01, IDT-01, EML-01, CRY-01]
---

# MIG-47 · Inventário das caixas e do histórico de e-mail

O inventário confere a cópia SQLite, a identidade e os vínculos por empresa. A projeção classifica caixas, cursores IMAP e nativos, histórico, autores, mensagens e anexos. O relatório registra envios incertos e cópias da pasta Enviados pendentes. Credenciais e conteúdo privado permanecem na origem. [Procedimento](../../../storage/migrations/README.md#inventário-das-caixas-e-do-histórico-de-e-mail)

A revisão independente reproduziu e retestou paginação nativa concluída sem campo opcional, pasta IMAP chamada `$native`, chaves JSON duplicadas, destinatários inválidos, duplicação de coordenadas remotas e reutilização de ID de lead após fusão. Vínculos ambíguos ficam pendentes. O ensaio operou com cópias sintéticas, chaves ausentes e envio e sincronização pausados.

Passaram 44 testes focados no Windows e 575 no Compose Linux. A prévia local respondeu HTTP 200. [Arquivo cifrado das caixas](04-50-PLAN.md)
