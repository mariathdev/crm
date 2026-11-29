---
phase: 04-migracao
plan: '70'
status: complete
requirements: [DAT-01, IDT-02, IAG-01, CRY-01]
---

# MIG-68 · Arquivo cifrado das configurações de agentes

A migração 038 amarra cada envelope à empresa, à identidade, ao manifesto e ao checkpoint. O arquivo conserva configurações atuais e antigas, instruções, treinamento e as referências de provedor, ação e material. Seleções conflitantes e vínculos de recursos sem confirmação continuam em revisão. A cifra de destino conserva referências com geração, ações e efeitos pausados. [Procedimento](../../../storage/migrations/README.md#arquivo-cifrado-das-configurações-dos-agentes)

A revisão independente reproduziu modelos nulos e anexos repetidos admitidos na configuração antiga, vínculos de duas origens ao mesmo agente, nomes corrompidos e falsas associações por substituição de bytes. O restauro PostgreSQL resolveu cinco envelopes de três empresas com chaves históricas, incluindo uma empresa com configuração antiga sem catálogo atual. O teste confirmou reversão após INSERT, preservação de checkpoints, isolamento e recusa de envelope alterado.

Passaram 617 testes no Compose Linux, 11 no recorte PostgreSQL com restauro e a revisão independente. O ensaio de isolamento confirmou a reversão do DDL, a aplicação repetida de 001 a 038 e FORCE RLS. A prévia local respondeu HTTP 200. [Arquivo de ações](04-71-PLAN.md) · [Arquivo de provedores](04-72-PLAN.md)
