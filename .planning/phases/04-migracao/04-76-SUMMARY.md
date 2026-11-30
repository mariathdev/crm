---
phase: 04-migracao
plan: '76'
status: complete
completed: 2026-11-30
---

# Índice canônico de e-mail PostgreSQL

A migração 089 usa o envelope autenticado do contato para derivar, por empresa, os HMACs do endereço efetivo e da origem. O índice anterior continua disponível para seus consumidores. A criação por e-mail consulta somente o índice canônico, confere a autorização do candidato antes de abrir seu perfil e recusa ambiguidades e endereço antigo cuja ficha foi alterada. Criação e edição atualizam o índice na transação da alteração original.

O corte integrado passou 15 verificações. Uma ficha com domínio histórico em largura completa e forma decomposta foi reutilizada por seu endereço ASCII. A execução confirmou que um papel sem a trava do escritor não altera a projeção. A cópia de duas empresas continha uma chave e um digest incorretos com revisão válida e uma segunda linha ausente. A inicialização reconstruiu o índice com os mesmos dados derivados do original. Domínios com delimitadores de URL foram recusados em testes focados.

A revisão independente passou 50 testes locais e 12 casos de normalização. A conferência inicial processa todos os contatos em páginas de 50 e somente atualiza a projeção que diverge. Sua duração em volume comercial continua na prova operacional.
