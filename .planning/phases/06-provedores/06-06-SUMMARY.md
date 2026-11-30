---
phase: 06-provedores
plan: '06'
status: complete
completed: 2026-11-30
---

# Agenda PostgreSQL por período em iCalendar

A tela de agendas baixa o período exibido da agenda escolhida. A consulta usa os compromissos visíveis da agenda e revalida sessão, agenda e carteira. Ela roda na mesma via de conexão que serializa as mudanças de visibilidade. Datas limites e arquivos acima de 500 compromissos ou 1 MiB geram retorno antes do download.

Os UIDs históricos permanecem no arquivo. A exportação recusa colisão ou identificador que o leitor não conservaria integralmente. Quando o período está vazio, o CRM apresenta o estado na tela. [RFC 5545](https://www.rfc-editor.org/rfc/rfc5545.html#section-3.6)

O corte integrado passou 16 testes. O arquivo do leitor restrito incluiu apenas o compromisso visível na agenda compartilhada. O arquivo do proprietário preservou o cancelamento e o UID original do evento migrado, inclusive depois do restauro. Chromium em 1440 e 390 px baixou com teclado o período mostrado e excluiu outra agenda e outro intervalo. A revisão independente passou 49 testes e sondagens.
