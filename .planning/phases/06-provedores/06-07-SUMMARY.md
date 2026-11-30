---
phase: 06-provedores
plan: '07'
status: complete
completed: 2026-11-30
---

# Convites PostgreSQL com entrega SMTP durável

A migração 100 registra uma tentativa por versão de convite. O escritor confere sessão, empresa, delegação e validade antes de gravar a reserva. O link fica na memória do processo durante o envio. A transação termina antes do SMTP. Uma segunda transação confere a versão e a tentativa antes de liberar o link para aceite.

A prova usou Chromium e um relay STARTTLS isolado com certificado descartável. O e-mail chegou com `[CRM]` e o ingresso por teclado abriu a empresa correta. O teste distinguiu recusa, queda sem confirmação e confirmação tardia de um convite já revogado. Outra empresa foi criada enquanto o relay aguardava. O reinício registrou incerteza sem repetir a entrega. O reenvio manual produziu nova versão e o link antigo continuou bloqueado.

O restauro lógico preservou seis tentativas com os estados esperados e o PostgreSQL recusou a perda da tentativa vinculada. O dump ficou sem e-mails, corpo SMTP e links legíveis. A revisão independente passou 34 regressões Node e sondagens. A prova do transporte histórico passou 50 verificações com o mesmo relay de teste.

O perfil opera em loopback, com destinatários `.test` e origem HTTPS sintética. As credenciais e a entrega externa continuam na homologação da VPS. [Nodemailer SMTP](https://nodemailer.com/smtp) · [RFC 5321](https://www.rfc-editor.org/rfc/rfc5321.html#section-4.1.1.4)
