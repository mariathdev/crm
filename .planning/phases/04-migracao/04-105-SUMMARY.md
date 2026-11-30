---
phase: 04-migracao
plan: '105'
status: complete
requirements: [DAT-01, INB-01, JOB-01, CRY-01]
---

# MIG-103 · Sessão de WhatsApp cifrada no PostgreSQL

A migração 120 separa credenciais da sessão e material do protocolo. A cifra autentica empresa, canal, geração, índice e contagem. O índice usa HMAC com chave pinada para preservar a leitura após rotação. A transação de cada lote preserva o material entregue pelo codec do adaptador e recusa gravações da instância substituída.

O ensaio restaurou três sessões e quatro chaves de protocolo em duas empresas. A preparação da cópia autentica os registros e sustenta pausa explícita até a retomada autorizada. O teste recusou a omissão de chaves, a adulteração de tags e a abertura de uma sessão suspensa. Chromium e FORCE RLS voltaram a passar. A revisão independente conferiu compatibilidade do codec, rollback e leitura com chaves históricas.

A contagem autenticada detecta a ausência de elementos. A autenticidade do conjunto histórico exato depende do manifesto externo da cópia. O limite do lote de leitura deve ser conciliado com as consultas extensas de tokens da versão atual do adaptador antes do pareamento comercial. [Plano](04-105-PLAN.md)
