---
phase: 04-migracao
plan: '20'
status: complete
requirements: [DAT-01, FUN-01, IND-01, CRY-01]
---

# MIG-18 · Sessões de atendimento cifradas

A carga reutiliza a página do histórico comercial e mantém o vínculo com o funil de cada intervalo, a autoria histórica e as colunas opcionais da origem. A migração 014 vincula lead, catálogo e identidade à mesma empresa e à mesma raiz. Normaliza os limites para milissegundos UTC e autentica os dois no envelope, onde ficam a autoria, o canal e os horários brutos.

O papel de backup exportou cinco sessões e 11 checkpoints de duas empresas. O restauro manteve a sessão anterior à transferência, o intervalo aberto e o invertido. O motor de indicadores retornou as mesmas durações por funil, atendente e período com relógio fixo. A carga preservou o maior ID de 64 bits. A fixture leu essa linha com `BigInt`, pois o snapshot SQLite usado pelo CRM legado lê IDs como `Number`.

Passaram cinco verificações da história no PostgreSQL e 503 testes no Compose Linux. A revisão independente confirmou a paridade dos intervalos, o escopo e a retomada. [Carga comercial](04-21-PLAN.md)
