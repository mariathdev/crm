---
phase: 04-migracao
plan: '10'
status: complete
requirements: [DAT-01, INB-01, CRY-01]
---

# MIG-09 · Carga cifrada dos anexos

O importador lê um objeto por vez na cópia imutável da página, confere o tamanho e compara o SHA-256 dos bytes em memória. O checkpoint deriva da página, da mensagem e da referência. A verificação independente confirmou que o digest do arquivo em claro fica restrito à execução. O volume e o backup usam o digest do objeto cifrado.

O repositório exige o checkpoint da página e compara a mensagem decifrada, incluindo os metadados da mídia. A cifragem e a verificação de chaves acontecem antes da transação de escrita. A transação bloqueia a mensagem e serializa a publicação no volume da empresa. A referência e o checkpoint são confirmados juntos. Uma falha depois de publicar o arquivo conserva um objeto cifrado para reconciliação de órfãos. A reaplicação confere o objeto existente.

O ensaio comprovou rollback e reaplicação concorrente. Duas referências da mesma mídia de origem foram mantidas separadas por mensagem. A cópia lógica restaurada confirmou três checkpoints de mídia, sete referências totais e os bytes dos três anexos migrados, incluindo empresas com IDs locais coincidentes. Passaram quatro verificações da história no PostgreSQL e 18 testes focados no reteste independente. [Ensaio da caixa inteira](04-11-PLAN.md)
