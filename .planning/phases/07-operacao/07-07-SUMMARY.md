---
phase: 07-operacao
plan: '07'
status: complete
completed: 2026-11-29
---

# Exigência do escritor PostgreSQL

O perfil obrigatório valida a configuração antes da abertura de identidade ou dados de conversa. Windows e Linux passaram pelos casos de escritor ausente e configuração privada ausente. A revisão independente confirmou a sonda de loopback e a configuração do manifesto. A prévia positiva abriu na porta 4211, devolveu 204, registrou 83 migrações e manteve zero descritores SQLite abertos.

A versão publicada em 28 de novembro continua na VPS até o aceite do escritor na origem HTTPS. Esse aceite também é pré-requisito para aplicar o novo manifesto de publicação. [Teste](../../../postgres-startup.test.js) · [Procedimento](../../../deploy/VPS.md)
