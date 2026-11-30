---
phase: 07-operacao
plan: '12'
status: complete
completed: 2026-11-30
---

# Restauro seletivo do histórico importado

Um dump do banco congelado usa o papel `crm_runtime` sob RLS para extrair contatos, identificadores, mensagens e referências de anexo de uma empresa. O ensaio recompõe a projeção em outro PostgreSQL e compara a contagem e o SHA-256 das linhas completas em cada tabela. O papel de backup confirma zero registros da segunda empresa, mesmo com identificadores coincidentes na origem.

O volume seletivo começa vazio. A leitura recusa a referência que ainda está sem objeto. O ensaio copia a versão cifrada que a empresa referencia e recupera texto e anexo usando somente a chave histórica dessa empresa. A revisão independente passou três provas da orquestração, além da execução em Docker com PostgreSQL.

O recorte cobre o núcleo importado da caixa. Mensagens recebidas pelo PostgreSQL usam referências adicionais, que continuam no roteiro de recuperação seletiva.
