---
phase: 06-provedores
plan: '14'
status: complete
requirements: [INT-01, JOB-01, DAT-01, CRY-01]
---

# PROV-14 · Resultado durável da troca OAuth

Consumir o código registra a tentativa na mesma transação. A referência recíproca une o estado consumido à tentativa cifrada. A troca confirma tentativa vigente após revalidar o titular no handshake. Uma resposta ausente fica incerta, e uma tentativa interrompida pode ser conciliada sem enviar outro código.

Chromium verificou troca confirmada, perda de resposta após receber o POST, repetição bloqueada e cancelamento antes de transmitir durante alteração de empresa. O ensaio PostgreSQL verificou rollback entre consumo e tentativa, prazo, ponteiros obrigatórios e recusa de prova adulterada. O restauro preservou resultados e suspendeu a tentativa iniciada. A revisão independente, FORCE RLS e o perfil integrado passaram. [Plano](06-14-PLAN.md)
