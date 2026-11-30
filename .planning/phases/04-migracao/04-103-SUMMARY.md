---
phase: 04-migracao
plan: '103'
status: complete
completed: 2026-11-30
---

# Contato criado a partir do e-mail IMAP

A migração 118 registra a origem do contato e o vínculo na mesma transação. O recibo associa a mensagem e a ficha em ambos os sentidos. O cadastro reaproveita a busca de e-mail canônico, a carteira e o funil padrão. Um endereço ambíguo não gera outra ficha.

O Chromium criou uma ficha a partir do leitor, reabriu o histórico e verificou a repetição do comando. A API reaproveitou um contato permitido, recusou o endereço divergente e recusou a ambiguidade. Uma resposta atrasada após fechar o diálogo preservou o painel atual. O restauro lógico recolocou a origem e os registros IMAP. A API do banco restaurado reabriu a ficha criada e os bytes do anexo vinculado. O SQL recusou apagar a origem autenticada.

A revisão independente verificou o ator com permissão de criação e sem permissão de vínculo, a negação por carteira e as alterações artificiais dos envelopes 117 e 118. O ensaio integrado encerrou com código zero.
