---
phase: 03-postgresql
plan: '06'
status: complete
verified: 2026-11-28
---

# Histórico cifrado com paginação estável

O repositório grava mensagens subsequentes com a mesma validação e o mesmo envelope da primeira mensagem. A consulta de página segue a ordem do índice por empresa, contato, data e ID. Carrega até 81 linhas, abre até 80 e devolve os itens na ordem de exibição do SQLite. A referência de página precisa pertencer ao mesmo contato e à mesma empresa. Cada leitura consulta uma vez a chave de cada versão presente e limpa as cópias das chaves quando termina.

`python -X utf8 tests/postgres-context-smoke.py` passou em PostgreSQL 18.7 no Compose. O histórico de 85 mensagens, incluindo horários empatados, bateu com a função de paginação SQLite. O roteiro comprovou reaproveitamento de IDs entre empresas, recusa de referência cruzada, duplicata, chave indisponível e adulteração, além de leitura de registros com duas versões de chave. Uma chave ausente no 81º item permitiu devolver a primeira página e bloqueou a abertura da página que precisava dela. Em 21 leituras de 80 mensagens, a mediana foi 6,26 ms e o p95 foi 8,61 ms, com chaves sintéticas em memória.

Uma revisão independente conferiu parâmetros SQL, escopo da referência, dados autenticados e descarte das cópias de chaves. A medida cobre consulta e abertura com um provedor de chaves em memória. A integração via caixa de entrada precisa preservar os metadados de canal e autoria e impor limites de tamanho antes de abrir a página. [Diário](../../../progress.txt)
