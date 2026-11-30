---
phase: 04-migracao
plan: '93'
status: complete
completed: 2026-11-30
---

# Execução durável de campanha no PostgreSQL

A migração 104 grava a ativação e os destinatários no mesmo lote de intenções. A tentativa é única. A janela e o intervalo usam o instante em que a tentativa foi gravada no PostgreSQL. Se essa atualização não puder confirmar a janela, a transação volta ao estado reservado. O executor confere gestor, carteira, canal, opt-out e a lista autenticada antes de chamar o transporte sintético.

O histórico usa a mesma transação da confirmação e liga a mensagem à tentativa e ao destinatário. Uma confirmação inconclusiva pausa o envio ao restante da campanha. Cancelar encerra as intenções pendentes e conserva o estado que precisa de conferência. O preparo offline da cópia pausa a campanha com trabalho em aberto.

O Chromium em 1440 e 390 px verificou desistência e aceite pelo teclado, status da fila, uma entrega registrada como automação e cancelamento do destinatário restante. A revisão independente passou 35 testes e 12 sondagens sobre autorização, ordem, reprodução, intervalo e rollback da tentativa. O envio real no WhatsApp permanece condicionado à homologação de provedor e ao aceite de privacidade.

O ensaio integrado confirmou dois envios separados por pelo menos dez segundos, um opt-out sem tentativa e uma falha de confirmação sem repetição. Depois de restaurar, a preparação offline conservou o histórico e pausou o destinatário em espera. O PostgreSQL recusou as cópias que omitiam a fila, um vínculo ou o comprovante de entrega.
