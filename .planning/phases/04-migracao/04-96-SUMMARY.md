---
phase: 04-migracao
plan: '96'
status: complete
completed: 2026-11-30
---

# Envio de texto na caixa PostgreSQL

A rota de envio aceita a caixa sintética, o contato da carteira atual e seu endereço de teste. A migração 109 persiste o comando, remetente, destinatário, assunto e corpo antes do STARTTLS. O comando é único por empresa. Seu envelope vincula a mensagem ao comando, à caixa e ao contato. A aplicação distingue aceite SMTP de falta de confirmação e conserva a tentativa após reinício.

Chromium conferiu o envio por teclado e a leitura em desktop e celular. O relay confirmou o assunto `[CRM]`, a deduplicação concorrente e a perda de confirmação. A rota recusou endereço divergente e contato que pediu supressão. Uma troca de responsável durante a tentativa impediu que a resposta HTTP expusesse o resultado no contexto antigo. O histórico por caixa e por lead preservou a mesma tentativa. A restauração conferiu duas tentativas aceitas e duas inconclusivas, sem texto em claro na cópia. Passaram 30 regressões e sondagens independentes.

O perfil habilitado é local, exige WebAuthn e faz STARTTLS contra a interface de loopback. A execução deste recorte ainda acompanha o pedido HTTP. O plano 04-97 retira o efeito do ciclo HTTP e ensaia a fila depois de recuperar uma cópia.
