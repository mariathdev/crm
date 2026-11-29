---
phase: 04-migracao
plan: '72'
status: complete
requirements: [DAT-01, IDT-02, IAG-01, CRY-01]
---

# MIG-70 · Arquivo cifrado da configuração dos provedores

A carga recebe a chave custodiada para a empresa e o manifesto aceito. O AES-GCM legado autentica o conteúdo com a chave selecionada. Como o mesmo cofre também era usado para conversas de teste, cada credencial conservada exige validação de provedor e conta antes do uso. A migração 040 vincula o envelope do destino à identidade, ao manifesto e ao ordinal do provedor. A desativação explícita prevalece mesmo com resíduo de credencial ou sem custódia. [Procedimento](../../../storage/migrations/README.md#arquivo-cifrado-da-configuração-dos-provedores-de-ia)

A revisão independente reproduziu a troca de provedor sob a mesma chave e confirmou a marca obrigatória de revisão. O leitor sinalizou reutilização de caixa entre provedores e cópia de caixa conhecida de uma conversa. O ensaio PostgreSQL reverteu uma interrupção depois do INSERT, conferiu isolamento e restaurou duas credenciais e dois bloqueios de duas empresas com chaves históricas. Provedores, geração e efeitos permaneceram pausados.

Passaram 623 testes no Compose Linux e 19 no recorte PostgreSQL com restauro. O ensaio de isolamento confirmou reversão do DDL, reaplicação das migrações 001 a 040 e FORCE RLS. A prévia local respondeu HTTP 200. [Conciliação do histórico](04-73-PLAN.md) · [Arquivo de execuções](04-74-PLAN.md)
