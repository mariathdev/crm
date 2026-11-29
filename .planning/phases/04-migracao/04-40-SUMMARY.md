---
phase: 04-migracao
plan: '40'
status: complete
requirements: [DAT-01, REU-01, AGE-01, CRY-01, JOB-01]
---

# MIG-38 · Coordenação da carga pausada das reuniões

O coordenador autentica as agendas da mesma raiz em leitura. Autoriza as fontes antes de gravar e reaproveita a cópia verificada de operações e cache durante cada passagem por empresa. Uma fonte que contém apenas o cache exige o atestado da coleta. A retomada autentica as páginas existentes antes da primeira nova gravação, seguindo a ordem de dependência entre sessões, trechos, recibos e solicitações.

O ensaio interrompeu a carga nos recibos e depois no cache, retomou após rotação e conciliou três sessões, quatro trechos, um recibo, onze solicitações e dezenove checkpoints de três empresas. A auditoria final confirmou os vínculos exatos de autor e contato por sessão. O relatório conservou contagens, estados e ordinais, com os efeitos pausados. A revisão confirmou que as páginas privadas expiraram ao sair do escopo e que o atestado ficou fixado para a autorização. [Procedimento](../../../storage/migrations/README.md#carga-coordenada-e-retomada-das-reuniões)

Passaram 33 testes focados no Windows, 548 no Compose Linux, seis verificações no grupo coordenado PostgreSQL e a regressão completa. A prévia local respondeu HTTP 200. [Inventário de perfis e materiais](04-41-PLAN.md)
