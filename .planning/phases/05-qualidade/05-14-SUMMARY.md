---
phase: 05-qualidade
plan: '14'
status: complete
completed: 2026-11-30
---

# Criação de contatos na caixa de e-mail PostgreSQL

Um operador autorizado cria o contato no funil padrão e vincula a mensagem de origem na mesma transação. A migração 088 autentica o lote de origem no envelope e mantém uma referência ao vínculo. A leitura de perfis no índice exato exige autorização individual. Reusar um contato também exige permissão de vínculo. Após editar o contato, a repetição usa a contraparte registrada no vínculo cifrado e devolve o mesmo ID.

O corte integrado executou 15 verificações. Confirmou criação concorrente com um único contato, reuso de domínio Unicode NFD a partir de e-mail ASCII, recusa de duplicatas e contatos privados, edição seguida de repetição e recuperação no PostgreSQL restaurado. Um segundo restauro descartável rejeitou a retirada conjunta do vínculo e do marcador da mensagem enquanto a origem do contato permanecia.

O Chromium executou 24 verificações, incluindo o funil padrão, a contraparte IDNA e a operação em 1440 e 390 px. A revisão independente passou 48 testes focados e repetiu 19 após os ajustes.

A busca de homologação contempla ASCII, Unicode NFC/NFD e grafias preservadas na mensagem. Outras equivalências históricas UTS46 exigem reindexação antes da ativação geral. O recorte cobre mensagens arquivadas e o funil padrão. Regras de entrada por caixa e transporte de e-mail continuam na fila.
