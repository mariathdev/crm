---
phase: 04-migracao
plan: '46'
status: complete
requirements: [DAT-01, IDT-01, INT-01, CRY-01]
---

# MIG-44 · Carga cifrada dos aplicativos OAuth

A carga autentica o aplicativo sob a chave e o contexto históricos. Preserva os bytes originais da configuração e protege revisão, manifesto, ordinal e pausa em um envelope autenticado. O papel `crm_oauth_archive` e o provedor Transit exclusivo protegem o arquivo central. Os aplicativos de empresa usam o checkpoint de identidade da mesma raiz.

A revisão independente confirmou isolamento de papéis e sanitização de falhas do PostgreSQL e da custódia. O ensaio restaurou dois aplicativos centrais e três de empresa, com Google, Microsoft e Meta, e validou concorrência, rollback e replay. O OpenBao isolou as credenciais de decifração e recuperou o registro histórico após rotação. A configuração permaneceu pausada. [Procedimento](../../../storage/migrations/README.md#carga-e-restauro-dos-aplicativos-oauth)

Passaram 42 testes focados no Windows, 567 no Compose Linux e a regressão PostgreSQL. A prévia local respondeu HTTP 200. [Carga cifrada de concessões](04-47-PLAN.md)
