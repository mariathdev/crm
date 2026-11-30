---
phase: 06-provedores
plan: '17'
status: complete
requirements: [AGE-01, INT-01, DAT-01, JOB-01, IDT-02]
---

# PROV-17 · Escrita de agenda via HTTPS controlado

O receptor local usa HTTPS com certificado pinado e configuração privada por empresa, agenda, titular e revisão. O PostgreSQL controla a intenção e autentica a tentativa. Criação e edição enviam os campos do compromisso necessários para a publicação. O cancelamento envia a referência e a revisão. Uma confirmação anterior fornece a referência estável das revisões seguintes.

O Chromium confirmou repetição concorrente com o mesmo comando, criação, edição, cancelamento e a preservação de compromissos históricos locais. O teste interrompeu o handshake, pausou a agenda, completou o TLS e conferiu o cancelamento antes de qualquer POST. A perda de resposta preservou a incerteza após restaurar a cópia e bloqueou o envio da revisão sucessora. A regressão integrada e a revisão independente passaram. O receptor usa dados de teste e fica desabilitado na VPS. [Plano](06-17-PLAN.md)
