---
phase: 04-migracao
plan: '34'
status: complete
requirements: [DAT-01, TAR-01, CRY-01]
---

# MIG-32 · Proveniência do lead nas tarefas

A carga de tarefas e compromissos compartilha a verificação de proveniência. A criação da tarefa é o limite quando falta evidência de vínculo posterior. O identificador legado de um lead ausente, mais novo ou com data de criação incerta fica cifrado para conciliação. A coluna de vínculo permanece vazia nesses casos.

Foram preservadas as coordenadas dos lotes v1 para autenticar e localizar checkpoints anteriores. A retomada coordenada, a repetição de tarefas e a importação avulsa de alertas recusam vínculos que contradizem a origem. O ensaio no PostgreSQL reconheceu o vínculo ambíguo em um lote v1 autenticado e recompôs a carga em outro destino com os alertas pausados. A base anterior fica disponível para auditoria. [Procedimento de retomada](../../../storage/migrations/README.md#retomada-de-tarefas-com-referência-de-lead-pendente)

A revisão independente confirmou a rechecagem dos vínculos em alertas já registrados e a proteção do ordinal de diagnóstico contra erros de dependências. Passaram 43 testes focados no Windows, 533 no Compose Linux e a regressão completa do PostgreSQL, com dez verificações no grupo de importação coordenada. A prévia local respondeu HTTP 200. [Inventário de transcrições](04-35-PLAN.md)
