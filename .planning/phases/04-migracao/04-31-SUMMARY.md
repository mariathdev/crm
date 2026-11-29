---
phase: 04-migracao
plan: '31'
status: complete
requirements: [DAT-01, AGE-01, INT-01, REU-01, CRY-01]
---

# MIG-29 · Inventário de agendas e compromissos

O inventário fixa o escopo da agenda, do titular, do compromisso e do lead à empresa do manifesto. A projeção conserva a ordem do SQLite e os instantes com fuso. Ela distingue compromissos locais, ICS, cancelados, confirmados e em conciliação. Sobreposições importadas ficam registradas, e o limite em que um evento termina e outro começa continua livre. Referências históricas a leads ausentes ou reaproveitados ficam para conciliação.

A configuração da agenda permanece protegida no inventário. Uma página aberta com custódia autorizada informa fuso padrão, capacidade de escrita, atividade e estado técnico da sincronização. Mensagens de erro permanecem na configuração cifrada. A associação OAuth usa os registros técnicos da mesma empresa e mantém os vínculos candidatos pendentes de verificação no cofre OAuth.

Os ensaios reproduziram cinco agendas e onze compromissos em duas empresas, com chaves coincidentes, agenda privada e agenda compartilhada. A revisão confirmou a conciliação de referências externas vazias ou em branco e a recusa de titular, provedor e envelope divergentes. Passaram 67 testes focados no Windows, 528 testes no Compose Linux, a regressão PostgreSQL e a revisão independente. [Carga cifrada de agendas](04-32-PLAN.md)
