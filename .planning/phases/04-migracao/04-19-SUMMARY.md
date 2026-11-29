---
phase: 04-migracao
plan: '19'
status: complete
requirements: [DAT-01, FUN-01, IND-01, ADS-01, CRY-01]
---

# MIG-17 · Eventos comerciais cifrados

A seleção lê uma página da cópia conferida. A carga conserva IDs de 64 bits, hora UTC, horário bruto e autoria. A migração relaciona lead, identidade, funis, etapas e toques pela empresa e pela raiz do manifesto. A conferência usa os vínculos históricos de identidade e distingue um toque exato do toque que sobreviveu à mesclagem. O ganho anterior à transferência permanece associado ao funil de origem.

O envelope cifra nomes, autoria, canal, detalhes e referências brutas do legado. O AAD autentica as coordenadas do lote e os vínculos técnicos do evento. O PostgreSQL usa um indicador técnico de conversão e o ID de origem para reproduzir o cursor. O replay verifica o checkpoint, os registros decifrados e os vínculos.

O ensaio restaurou 14 eventos, dois toques e 13 checkpoints de duas empresas. Confirmou falta de chave, rollback, concorrência, escopo e cursor após restauração. Passaram cinco verificações da história no PostgreSQL e 502 testes Node no Compose Linux. A revisão independente aprovou a carga. [Sessões de atendimento](04-20-PLAN.md)
