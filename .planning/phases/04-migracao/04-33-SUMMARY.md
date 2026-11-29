---
phase: 04-migracao
plan: '33'
status: complete
requirements: [DAT-01, AGE-01, REU-01, CRY-01, JOB-01]
---

# MIG-31 · Carga cifrada dos compromissos

A página autenticada preserva conteúdo, participantes, links, fusos e identificadores originais no envelope. O PostgreSQL vincula compromisso, agenda, autor, lead opcional e checkpoint à mesma empresa e raiz. A leitura das dependências abre somente os envelopes das agendas referenciadas. Os índices HMAC usam uma versão de chave fixa para conservar a unicidade do ID, da solicitação e da referência externa por agenda. A sincronização permanece pausada.

Leads ausentes, com criação posterior à do compromisso ou com data desconhecida ficam para conciliação. O identificador histórico permanece cifrado. A revisão reproduziu a mesclagem e o reaproveitamento de um ID seguidos por uma edição de título. O reteste confirmou que a edição não autoriza o vínculo com o novo contato. Referências externas vazias, com espaços ou com NUL conservam o valor bruto cifrado e exigem conciliação.

O PostgreSQL restaurou onze compromissos, cinco agendas, duas chaves de índice e seis checkpoints de compromissos de duas empresas. Passaram sete verificações PostgreSQL, 532 testes no Compose Linux e a revisão independente. A verificação equivalente na carga de tarefas é a próxima história. [Proveniência dos leads em tarefas](04-34-PLAN.md)
