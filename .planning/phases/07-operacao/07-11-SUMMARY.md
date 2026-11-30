---
phase: 07-operacao
plan: '11'
status: complete
completed: 2026-11-30
---

# Reconstrução completa do índice canônico

A atualização de uma prévia da migração 087 para a 091 revelou 932 linhas no índice para 1.027 contatos de três empresas. A projeção pública do identificador usa texto para manter a precisão. Agora o cursor e a ordenação usam explicitamente a coluna `bigint` e a conversão ocorre só na projeção.

Com a correção, a prévia restaurou 1.027 de 1.027 contatos. A primeira prontidão levou 6,684 s. No reinício, a prontidão levou 6,823 s com a mesma cobertura. As estatísticas PostgreSQL registraram 1.027 inserções e zero atualizações nas duas medições. A regressão integrada retira o índice de uma empresa com mais de um lote e compara a projeção reconstruída linha a linha. A revisão independente conferiu a paginação com 110 e 1.027 chaves e com identificadores acima de 53 bits.

O Compose identifica a imagem pela porta da prévia. Configurações em portas distintas receberam etiquetas próprias e os serviços da mesma porta compartilharam a imagem. A medição foi feita com carga sintética local.
