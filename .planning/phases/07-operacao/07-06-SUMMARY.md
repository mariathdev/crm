---
phase: 07-operacao
plan: '06'
status: complete
completed: 2026-11-29
---

# Carga mista sintética PostgreSQL

Seis clientes concluíram 300 requisições em 6,91 s na prévia local, com 180 leituras de listas e 120 operações de recebimento, envio, repetição e métricas. As 30 repetições devolveram o recibo original e os 30 indicadores conferiram as amostras confirmadas. Houve zero respostas inesperadas.

O p95 foi 455,65 ms no quadro, 395,07 ms no envio confirmado, 255,99 ms na repetição, 233,53 ms na métrica da conversa e 141,37 ms no recebimento. O volume contratado, o serviço externo e a janela de recuperação seguem nos critérios da fase 7. [Ensaio](../../../tests/postgres-load-smoke.py)
