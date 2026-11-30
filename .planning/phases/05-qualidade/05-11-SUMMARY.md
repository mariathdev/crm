---
phase: 05-qualidade
plan: '11'
status: complete
completed: 2026-11-29
---

# Vínculo de e-mail arquivado no PostgreSQL

A migração 086 preserva o envelope importado e liga a mensagem ao contato com referências recíprocas e autoria cifrada. O endereço normalizado precisa coincidir com a contraparte. A caixa, a carteira do contato e a permissão para vincular são conferidas na transação. O mesmo vínculo pode ser repetido, e um destino diferente recebe 409.

O ensaio integrado passou 15 verificações. Duas solicitações concorrentes conservaram uma associação. Um leitor da caixa compartilhada perdeu acesso ao corpo e ao anexo quando a mensagem passou a pertencer a um contato fora da sua carteira. O restauro recusou a cópia sem o vínculo, e o PostgreSQL escondeu a mensagem vinculada de leitores sem suporte ao esquema. A revisão independente passou 58 testes focados. O Chromium usou respostas sintéticas e passou 21 checagens, incluindo teclado, domínio internacionalizado e invalidação de lista e detalhe em 1440 e 390 px.

Criação direta de leads a partir desta caixa, entrega, resposta e sincronização com provedores seguem na migração.
