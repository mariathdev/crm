---
phase: 07-operacao
plan: '34'
status: complete
completed: 2026-11-29
---

# OPS-37 · Exercício de recuperação na VPS

A VPS abriu a cópia pré-134 e uma cópia consistente do esquema 136 em bancos separados de um contêiner limitados a 512 MiB e uma CPU, com rede desativada, sem portas e com armazenamento temporário. Os tempos de `pg_restore` foram 1,691 s e 1,116 s. Os destinos preservaram o envelope da associação de identidade; a tabela de autoridade do contato conservou RLS e FORCE RLS. A amostra em serviço tinha uma associação e zero contatos. O primeiro ensaio de asserção esperava um contato e foi ajustado à amostra real. [Guia do ambiente](../../../deploy/VPS.md)

O SHA-256 da cópia lógica do esquema 136 é `ecb2da823efdfd863729c37ea455f4e794ae44f442ad33a83d7b15fa7f990a3a`. O arquivo ficou privado com modo `0600`. O contêiner de recuperação foi encerrado e o aplicativo ativo preservou a mesma imagem e o esquema 136.

No mesmo host e na distribuição publicada, o ensaio independente do pgBackRest tomou 2,578 s para a cópia física e 1,527 s para restaurar e validar. O repositório cifrado recusou a credencial errada e restaurou o WAL até o ponto escolhido com duas empresas sintéticas. Os tempos medem o ensaio. A recuperação operacional completa inclui custódia, objetos e conectores e depende de exercício cronometrado e aceite.
