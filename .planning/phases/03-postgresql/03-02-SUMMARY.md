---
phase: 03-postgresql
plan: '02'
status: complete
completed: 2026-11-28
---

# Contato e primeira mensagem cifrados

A migração 002 grava contatos e mensagens em tabelas com RLS forçada. A chave do contato e a referência da mensagem combinam empresa e ID local. Os IDs inteiros de 64 bits permanecem exatos. O repositório grava o par na mesma transação com o escopo autorizado pelo chamador. [Migração](../../../storage/migrations/002-contact-message.sql) · [Repositório](../../../storage/contact-messages.js)

Nome, endereço, e-mail e canal do contato, texto da mensagem e identificador externo ficam em envelopes AES-256-GCM. Cada envelope tem um nonce aleatório de 12 bytes, uma etiqueta de 16 bytes e versões do formato e da chave. Os dados autenticados vinculam empresa, finalidade e ID. Para mensagens, incluem o contato, a direção e a data UTC na precisão do banco. IDs internos, direção e data continuam disponíveis para relacionamentos e ordenação. [Cifra](../../../storage/record-encryption.js)

Cifrar na aplicação permite que o papel de backup copie o banco sem receber a chave de dados. O provedor injetado escolhe a chave ativa por empresa e finalidade e recupera versões antigas apenas quando autorizadas. A prova usa chaves descartáveis em memória. O provedor operacional precisa de custódia, política de acesso, limites de tempo, plano de rotação de chaves por empresa e testes de restauração. A consulta por ID interno dispensa um índice de endereço nesta etapa. [Arquitetura de chaves](../../SECURITY.md)

O ensaio do PostgreSQL 18.7 verificou duas empresas com os mesmos IDs locais, reversão ao falhar a segunda gravação, leitura da versão anterior depois da rotação e rejeição de chave ausente. Alterações no envelope, no escopo, na finalidade, na chave identificada, na referência, no ID, na direção e na data foram rejeitadas pelos testes. A cópia lógica do papel de backup incluiu cinco contatos e cinco mensagens sem o marcador de conteúdo fictício. O ensaio SQL aplicou e repetiu as versões 001 e 002 e verificou o rollback de DDL. As suítes Node passaram 432/432 no Windows e no Linux. [Ensaio Node](../../../tests/postgres-context-check.mjs) · [Roteiro PostgreSQL](../../../tests/postgres-context-smoke.py)

A revisão independente acrescentou a autenticação da direção e da data visíveis no banco. A reversão do ensaio consiste em parar o projeto descartável e recriar seu banco temporário. A prévia opera em SQLite. A carga de dados legados e a preparação da custódia operacional seguem nos planos seguintes. [Diário](../../../progress.txt)
