---
phase: 04-migracao
plan: '59'
status: complete
requirements: [DAT-01, IDT-01, EML-01, JOB-01, CRY-01]
---

# MIG-57 · Conciliação do envio histórico de e-mail

A conciliação reproduz aceite, falha, interrupção, incerteza e saída observada do histórico de e-mail. A prova usa a mesma origem congelada, os envelopes autenticados, os vínculos de caixa e o mesmo destino PostgreSQL auditado antes e depois da leitura. O relatório conserva o estado da cópia gravado pelo aplicativo. A posição que a sincronização acrescentou à própria linha de aceite fica pendente, pois o conteúdo remoto dessa leitura não foi preservado na linha. A função declara os efeitos pausados e relata somente ordinais e códigos técnicos. [Procedimento](../../../storage/migrations/README.md#conciliação-do-envio-histórico-de-e-mail)

O PostgreSQL restaurou 28 mensagens, seis cursores, quatro caixas e três anexos de duas empresas e reproduziu a decisão com a chave histórica. O ensaio inclui colisão com mensagem omitida, divergências de conteúdo e horário, posição em Inbox, remetente incompatível, caixa e empresa distintas, falha com estado de cópia e envelope substituído. O verificador de backup confirmou a ausência, em texto e em hexadecimal, dos marcadores privados da massa de testes.

A revisão independente reproduziu com a sincronização legada uma linha de aceite cujo conteúdo remoto tinha destinatário e anexo diferentes. A leitura deixou a cópia pendente e preservou a posição. A revisão também reproduziu as combinações de falha, interrupção e incerteza com estado explícito de cópia. A identificação histórica da pasta e a entrega ao destinatário continuam sem prova. [Ensaio de recuperação do e-mail](04-60-PLAN.md)
