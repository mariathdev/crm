---
phase: 04-migracao
plan: '48'
status: complete
requirements: [DAT-01, IDT-01, INT-01, CRY-01]
---

# MIG-46 · Conciliação da carga OAuth

O coordenador autentica os cofres da cópia congelada, a identidade e o arquivo existente antes de iniciar novas gravações. A auditoria usa uma sessão PostgreSQL exclusiva para serializar as cargas concorrentes da base, e as transações atestam o papel e a mesma base no início e no commit. A carga grava aplicativos centrais e locais antes das respectivas concessões e conserva as pendências de custódia e de configuração em diagnóstico por ordinal. [Procedimento](../../../storage/migrations/README.md#conciliação-da-carga-oauth)

A revisão independente reproduziu e retestou o retorno tardio da chave de um cofre encerrado, a troca da base após o início da carga, a concorrência entre raízes e a perda da sessão auditora durante uma transação. A regressão cobriu a retomada após interrupção, leitura com chaves históricas, divergência autenticada, checkpoint excedente e restauro de quatro aplicativos, quatro concessões e oito checkpoints. O relatório contabilizou cinco estados temporários destinados ao descarte no corte. Configuração, renovação e recursos ficaram pausados durante o ensaio.

Passaram 52 testes focados no Windows, 570 no Compose Linux e a regressão PostgreSQL. A prévia local respondeu HTTP 200. [Inventário de e-mail](04-49-PLAN.md)
