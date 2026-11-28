---
phase: 04-migracao
plan: '07'
status: complete
requirements: [DAT-01, CRM-01, INB-01, CRY-01]
---

# MIG-06 · Lote de contatos cifrados

O importador seleciona o lote da cópia imutável usando o SHA-256 do plano. A consulta lê apenas IDs, canal, nome, endereço e e-mail dos contatos selecionados. A aplicação gera envelopes e índices com a política de chaves existente antes de obter conexão para escrita. Com a chave ativa ausente do catálogo de leitura, encerra o lote antes da transação. O checkpoint usa o SHA-256 do plano, que inclui o manifesto congelado, a versão e o tamanho de lote.

Contatos e índices são gravados na transação do checkpoint com escopo da empresa. A reaplicação compara os envelopes decifrados e os índices legíveis da configuração atual. A prova inclui um lead sem mensagem, IDs iguais em empresas distintas, ausência de chave, catálogo de leitura vazio, interrupção depois de escrever o contato e o índice, reaplicação e divergência após remoção de índice. A cópia lógica confirmou dois checkpoints de contatos e nenhum marcador de nome ou endereço legível.

O PostgreSQL isolado aprovou as cinco verificações da história. A revisão independente confirmou a validação do catálogo antes de obter conexão. A leitura do plano e a custódia de chaves ainda precisam de medição com volumes representativos. O próximo plano limita as páginas das mensagens do histórico. [Plano 04-08](04-08-PLAN.md)
