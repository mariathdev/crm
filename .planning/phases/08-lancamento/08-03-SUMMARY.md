---
phase: 08-lancamento
plan: '03'
status: complete
completed: 2026-11-29
---

# Identidade da imagem Docker

A revisão `87738d1ff8bf` foi empacotada pelo Git, conferida e extraída em diretório vazio. A construção Linux amd64 registrou a revisão e o hash do TAR. O verificador aceitou a imagem construída, recusou a imagem sem metadados compatíveis e recusou a comparação com a revisão anterior. O manifesto identificou 83 migrações.

O Compose descartável sem rede selecionou o ID local `sha256:60f6b7b43926d69557bdf60c6d6a480f99332ba3936124fe29bad4d3ab409cef`. O ID do contêiner coincidiu e a verificação de sintaxe do servidor saiu com código zero. O procedimento reaplica o ID conferido nas recriações e exige o digest do manifesto na distribuição por registro. [Verificador](../../../deploy/release-fingerprint.py) · [Procedimento](../../../deploy/VPS.md)
