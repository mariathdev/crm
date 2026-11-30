---
phase: 06-provedores
plan: '11'
status: complete
requirements: [EML-01, JOB-01]
---

# PROV-11 · Continuidade da recepção IMAP no PostgreSQL

O receptor usa o cursor confirmado e o UIDNEXT observado para informar se há mais mensagens a buscar. Uma janela vazia avança até o último UID verificado. A tela conserva o estado da empresa e da caixa que iniciaram a operação.

O ensaio TLS atravessou três janelas até os UIDs 4, 8 e 9, com intervalo vazio, reinício e repetição. O Chromium confirmou a indicação de continuidade no leitor. O perfil integrado com Chromium, PostgreSQL e restauração encerrou com código zero. A revisão independente conferiu os limites e repetiu a sonda do receptor TLS. [Plano](06-11-PLAN.md)
