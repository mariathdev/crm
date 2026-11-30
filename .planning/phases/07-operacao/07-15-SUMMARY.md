---
phase: 07-operacao
plan: '15'
status: complete
completed: 2026-11-30
---

# Repositório cifrado de backup físico

O PostgreSQL 18.7 e o pgBackRest 2.60.1 executaram sem rede em armazenamento temporário. O pgBackRest cifrou a base e os segmentos WAL no repositório, com o segredo em arquivo privado fora da cópia. `check` e `verify` passaram, e `info` confirmou a cifra AES-256-CBC.

Uma segunda chave válida e diferente foi recusada na leitura dos metadados. O diretório daquela tentativa permaneceu vazio. A recuperação com a chave correta incluiu a gravação posterior ao backup, parou antes da exclusão no mesmo WAL e preservou o isolamento pelas políticas RLS. A verificação final esperou PostgreSQL confirmar a promoção antes de consultar os dados.

A execução sobre o esquema 095 mediu 2,195 s para a cópia e 0,910 s para recuperar e validar. A revisão independente conferiu geração de chaves, isolamento e a etapa obrigatória no CI. Use `docker compose run --rm --build postgres-encrypted-recovery`. O destino externo, a custódia das chaves, o agendamento e a retenção ficam no aceite operacional. [Cifra no pgBackRest](https://pgbackrest.org/user-guide.html#repo-encryption)
