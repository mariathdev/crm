---
phase: 04-migracao
plan: '97'
status: complete
completed: 2026-11-30
---

# Executor independente da caixa PostgreSQL

A migração 110 separa a intenção em fila da reserva que pode ter chegado ao relay. A rota devolve HTTP 202 com o ID persistido em PostgreSQL. O executor abre o envelope, revalida a carteira, a supressão e o endereço e grava a reserva antes de chamar STARTTLS. A aplicação limita o processamento concorrente a quatro empresas e mantém um executor por empresa. O recibo conserva o mesmo ID SMTP.

O ensaio em Chromium e PostgreSQL confirmou seis tentativas, três aceites, duas inconclusivas e uma bloqueada após mudar o endereço. O reinício retomou a intenção ainda aguardando e conservou a reserva interrompida como inconclusiva. A cópia preparada pausou a intenção e preservou os estados terminais. A cópia com envelope adulterado colocou a tentativa em quarentena e processou o comando seguinte. A revisão independente conferiu a perda da resposta do commit, a recusa de um novo envio e 30 regressões.

O relay permanece restrito à homologação PostgreSQL local. O próximo recorte permite confirmar a retomada de esperas de automação depois de restaurar a base.
