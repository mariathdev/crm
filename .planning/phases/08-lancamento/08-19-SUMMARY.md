---
phase: 08-lancamento
plan: '19'
status: complete
completed: 2026-12-01
---

# REL-20 · Interface aberta diretamente na VPS

O gateway da revisão `f2ce038a7689751356cae1ca51b395856c018306` abre o formulário HTTPS sem desafio HTTP. O arquivo Git compactado conferido no servidor teve SHA-256 `3b98357da102791a322a87b14911fc3cc5b39c4f5604f9ea8c325d61abe918f6`. O código do aplicativo e do banco coincide com a imagem `273418c` aprovada no CI. A publicação recriou só o gateway e conferiu a identidade do contêiner do aplicativo antes e depois. PostgreSQL permaneceu no esquema 137 com TLS exigido, WebAuthn obrigatório nos perfis privilegiados e efeitos externos desativados para a homologação sintética.

O Chromium abriu o login em 390 e 1440 px e conferiu formulário, foco e largura. A raiz do domínio também levou ao login. A resposta HTTPS retornou 200, uma política HSTS com 31536000 segundos e no-store. A rota HTTP retornou 308. Sessão e carteira sem autenticação retornaram 401, prontidão pela rota pública 404, acesso direto ao Node sem origem autorizada 403 e prontidão privada 204. O site principal respondeu 200. O ensaio de navegação terminou no formulário, com a política WebAuthn conferida na configuração ativa.

A primeira sonda do gateway usou uma implementação HTTP que substituiu o Host. Corrigi a sonda e o segundo ensaio identificou dois valores HSTS na resposta encaminhada. O retorno restaurou o gateway anterior nas duas tentativas. A revisão final emite apenas um HSTS e passou todas as sondas. A revisão independente confirmou as verificações de sessão e prontidão e identificou a cota de tentativas de autenticação compartilhada pelo loopback. A proteção por visitante no Cloudflare continua sem evidência nesta publicação. O procedimento de retorno pode recriar só o gateway com os arquivos Compose da revisão 273418c e o mesmo ambiente aprovado. [Procedimento VPS](../../../deploy/VPS.md)
