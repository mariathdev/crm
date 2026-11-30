---
phase: 04-migracao
plan: '75'
status: complete
requirements: [DAT-01, JOB-01, CRY-01, IDT-02]
---

# MIG-73 · Aceite técnico do corte PostgreSQL

O ensaio importou o legado de duas empresas e restaurou na mesma cópia os dados, objetos, catálogo de identidade, caixa IMAP, e efeitos de agenda, automação e SMTP. Conferiu o manifesto e repetiu a carga pelos checkpoints antes de reabrir o escritor. A cópia recusou a falta de tentativa de agenda, intenção de automação ou caixa referenciada pelo SMTP.

O escritor do CRM abriu o banco e os objetos restaurados no esquema 130. A identidade PostgreSQL autorizou cada empresa. O operador consultou as três classes de publicação e a mensagem recebida e gravou uma agenda por empresa. Os estados confirmados e incertos foram verificados, as três filas foram pausadas e nenhum efeito foi repetido. A extração seletiva reabriu apenas a empresa autorizada. O pulso agregado verificou a transição. O ensaio focado da cópia conjunta e seletiva terminou com código zero. A revisão independente conferiu a mesma base e a reabertura pelo escritor.

O retorno entre destinos PostgreSQL com gravações posteriores ao corte está demonstrado no 04-95. O Chromium verificou os receptores controlados do WhatsApp, SMTP, agenda, automação e conversões no 06-19. Contas comerciais, finalidades e lançamento seguem os aceites das fases 6 a 8. [Plano](04-75-PLAN.md) · [Retorno](04-95-SUMMARY.md) · [Chromium](../06-provedores/06-19-SUMMARY.md)
