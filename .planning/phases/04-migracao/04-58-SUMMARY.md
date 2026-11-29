---
phase: 04-migracao
plan: '58'
status: complete
requirements: [DAT-01, IDT-01, EML-01, INT-01, CRY-01]
---

# MIG-56 · Conciliação das coordenadas remotas de e-mail

A conciliação autentica as mensagens, os cursores, as caixas e as concessões relevantes na mesma base, empresa e manifesto. A prova IMAP confere pasta, UID, UIDVALIDITY e limite do cursor. Uma alteração da caixa posterior à mensagem fica pendente. A prova nativa exige referência exata e concessão verificada. O relatório registra destino remoto histórico desconhecido para as coordenadas corroboradas e mantém os efeitos pausados. [Procedimento](../../../storage/migrations/README.md#conciliação-das-coordenadas-remotas-de-e-mail)

O PostgreSQL restaurou 19 mensagens, 11 cursores, cinco caixas e uma concessão de duas empresas e reproduziu a evidência com chaves históricas. O ensaio confirmou isolamento, colisão com uma mensagem ausente do arquivo, geração conflitante, cursor ausente, envelope substituído e alteração no aplicativo central entre leituras.

A revisão independente reproduziu reconfiguração de host e usuário, colisão com mensagem omitida e expiração do acesso à cópia. Passaram 591 testes no Compose Linux, a regressão PostgreSQL com restauro, o isolamento até a migração 033 e a rotação OpenBao. A prévia local respondeu HTTP 200. [Envio histórico de e-mail](04-59-PLAN.md)
