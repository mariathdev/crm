---
phase: 05-qualidade
plan: '38'
status: complete
completed: 2026-11-30
---

# QA-38 · Exportação de 84 mensagens

O ensaio HTTP PostgreSQL comparou as 84 mensagens em ordem, do registro antigo com acentos, emoji e linha em branco ao anexo mais recente. A exportação individual preservou os campos comuns da ficha e todo o histórico da geral. O leitor recebeu 403 sem permissão de exportação. Com a permissão e sem o contato na carteira, recebeu lista vazia e 404 na consulta individual.

A revisão independente conferiu a fronteira entre permissão e carteira. O primeiro corte integrado passou. O reteste das asserções ampliadas avançou até o marcador que inicia o restauro, onde expirou a espera de 60 segundos pelo aviso do PostgreSQL. No reteste isolado da versão final, o caso HTTP passou em 224,6 segundos e a bateria de corte, restauro e fila terminou com código zero. [Teste HTTP](../../../tests/postgres-http-history.test.js)
