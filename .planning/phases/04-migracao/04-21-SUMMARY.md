---
phase: 04-migracao
plan: '21'
status: complete
requirements: [DAT-01, FUN-01, IND-01, ADS-01, CRY-01]
---

# MIG-19 · Execução e conciliação da carga comercial

`importLegacyCommercial` confere o manifesto, a caixa e o papel de backup da mesma base antes da primeira gravação. A verificação da caixa compara os vínculos de identidade e os IDs de contatos, mensagens e anexos com os respectivos checkpoints de origem. O PostgreSQL compara as contagens e os checkpoints comerciais já gravados com o plano de todas as empresas, inclusive as que ainda não têm caixa.

A execução preserva a ordem entre catálogo, regras, posições dos leads, toques, eventos e sessões. Os repositórios conferem registros e vínculos em cada operação, e a auditoria final rejeita registros e checkpoints excedentes. Falhas identificam a empresa, a etapa e o lote quando aplicável, junto de um código sanitizado.

O ensaio com duas empresas provisionadas e uma sem caixa retomou quatro lotes confirmados e conciliou 16 checkpoints comerciais, 11 eventos, três sessões e dois toques. A prova confirmou interrupção, auditoria na base errada, raiz divergente, extra em uma empresa sem caixa e escopo externo. Passaram sete verificações da história no PostgreSQL, 504 testes no Compose Linux e a revisão independente. [Conversões de anúncios](04-22-PLAN.md)
