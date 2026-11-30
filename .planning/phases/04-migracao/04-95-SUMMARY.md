---
phase: 04-migracao
plan: '95'
status: complete
completed: 2026-11-30
---

# Retorno de publicação em PostgreSQL

O ensaio gravou mensagens nas duas empresas após assumir a escrita PostgreSQL. A cópia recuperou dados, envelopes e objetos. O banco substituído recusou novas conexões enquanto o destino atendia com a mesma credencial WebAuthn e as mesmas escritas.

A migração 106 guarda a pausa de envios manuais e de esperas em aberto na mesma preparação offline que invalida autorizações transitórias. A restauração testou um envio manual vencido e uma espera já vencida. O executor recusou a reserva, os comprovantes permaneceram consultáveis e o destino iniciou sem novos efeitos desses registros. A segunda preparação manteve o estado.

O corte integrado passou 16 testes. A revisão independente passou 24 regressões Node e sondagens de autorização, reexibição, cancelamento e ausência de efeitos. A publicação na VPS e a homologação dos transportes reais permanecem no aceite da fase.
