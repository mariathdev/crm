---
phase: 07-operacao
plan: '09'
status: complete
completed: 2026-11-29
---

# Eventos de indisponibilidade PostgreSQL

O observador consulta a sonda de loopback a cada dois segundos, com prazo individual de 1,5 s. Uma pane sustentada gera um único `postgres_unready`. A recuperação estável gera `postgres_recovered` com o mesmo identificador. O observador descarta o corpo e traduz respostas e erros em motivos fixos.

A interrupção controlada do PostgreSQL descartável gerou dois eventos correlacionados e uma duração observada de 8.077 ms. Os dois testes focados passaram no Windows e em uma imagem Linux sem rede. A integração com o coletor e a entrega ao destinatário de plantão seguem pendentes.
