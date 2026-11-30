---
phase: 06-provedores
plan: '18'
status: complete
requirements: [AUTO-01, INT-01, JOB-01, IDT-02]
---

# PROV-18 · Automação em HTTPS controlado

O perfil associa empresa, titular, fluxo e revisão do receptor. A conexão usa loopback e certificado pinado. O receptor recebe apenas o sinal sintético e as coordenadas para conferir o recibo. O PostgreSQL preserva o desfecho e controla a reserva.

Chromium confirmou um envio e recuperou a incerteza da segunda publicação depois de reiniciar. A troca de empresa isolou o efeito. O teste completou o TLS após a alteração de revisão e conferiu o cancelamento no banco, com zero POST ao receptor. A regressão integrada de WebAuthn, SMTP, IMAP, conversões, WhatsApp, OAuth, agenda e automação encerrou com código zero. A configuração opera em homologa??o local com dados sintéticos. [Plano](06-18-PLAN.md)
