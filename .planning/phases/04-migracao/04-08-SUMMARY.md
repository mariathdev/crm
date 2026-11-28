---
phase: 04-migracao
plan: '08'
status: complete
requirements: [DAT-01, INB-01, CRY-01]
---

# MIG-07 · Páginas do histórico legado

O planejador seleciona o lote na mesma conferência imutável da caixa de entrada. Devolve páginas de até 80 IDs por contato, mantendo IDs inteiros de 64 bits em decimal e contagens por contato e lote. O SHA-256 vincula o plano de origem, a empresa, a posição e o tamanho de página. A soma das páginas é conferida com a quantidade de mensagens do lote.

A leitura confere o calendário antes da conversão para UTC. Ela verifica que a ordem legada se conserva na cronologia UTC e que horários iguais usam o ID como desempate, inclusive na fronteira de páginas. Os registros de saída contêm referências e contagens. Referências de mídia são contadas por mensagem e a leitura dos anexos fica para a etapa de carga.

As provas cobriram duas empresas com IDs coincidentes, contato sem mensagens, mídia, múltiplas páginas, IDs no limite de 64 bits, mudança no manifesto e inversão ou empate em UTC. A revisão independente encontrou uma data impossível que o JavaScript normalizava. O reteste aprovou a rejeição dessa data e a aceitação de dia bissexto com fuso. A execução Windows aprovou 17 verificações focadas e o Compose Linux aprovou 469 verificações Node, com oito provas condicionadas ao roteiro PostgreSQL. [Carga de mensagens](04-09-PLAN.md)
