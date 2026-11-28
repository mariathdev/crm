---
phase: 02-identidade
plan: '08'
status: complete
completed: 2026-11-28
---

# Transporte de convites em destinos autorizados

O SMTP consulta o destino em cada operação, recusa respostas com endereços fora do limite de rede e conecta ao IP que verificou. Mantém o nome configurado na verificação TLS e limita o tempo da consulta DNS. A exceção do ensaio exige `127.0.0.1` e a porta exata definida pelo operador. A revisão independente conferiu conexão numérica e validação TLS no Nodemailer. A classificação de endereços foi ampliada para cobrir prefixos especiais e representações IPv6 equivalentes. [Prefixos IPv4 da IANA](https://www.iana.org/assignments/iana-ipv4-special-registry/) · [Prefixos IPv6 da IANA](https://www.iana.org/assignments/iana-ipv6-special-registry/)

Os 14 testes do transporte e os 61 casos de navegador em Windows e Linux passaram, com entrega para um SMTP sintético via STARTTLS. O transporte usa o primeiro endereço permitido retornado na resolução. Rotação de endereços ou contingência de relay deve ser verificada por provedor na fase de homologação. [Diário](../../../progress.txt)
