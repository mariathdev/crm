---
phase: 04-migracao
plan: '89'
status: complete
completed: 2026-11-30
---

# Importação iCalendar no PostgreSQL

A tela de agendas importa compromissos com início e término em uma transação PostgreSQL. O UID original fica no envelope cifrado. O índice HMAC vincula a identidade à empresa e à agenda, com chave histórica fixada. Reimportar o mesmo arquivo preserva a edição local. Um evento alterado no arquivo cria uma revisão do compromisso existente. Arquivos conflitantes, acesso revogado e chaves ausentes interrompem toda a operação.

O ensaio de corte e restauro passou 16 testes. A prova incluiu chamadas concorrentes, reimportação após edição local, rollback incluindo a chave que só seria criada pelo lote, isolamento entre empresas e integridade referencial no restauro. O Chromium em 1440 e 390 px confirmou a atualização 097 para 098 preservando um compromisso anterior. Nos dois tamanhos, o teclado abriu a seleção e reimportou o arquivo, e a exportação reabriu com UIDs e status preservados. A revisão independente passou 50 testes e sondagens.

Este recorte aceita compromissos individuais. Recorrência, eventos de dia inteiro, lembretes e definições de fuso embutidas recebem erro explícito antes da escrita.
