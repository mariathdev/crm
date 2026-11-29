---
phase: 04-migracao
plan: '71'
status: complete
requirements: [DAT-01, IDT-02, IAG-01, CRY-01, JOB-01]
---

# MIG-69 · Arquivo cifrado das definições de ações de IA

A carga autentica o cofre SQLite com a chave custodiada para a empresa e o manifesto aceito. A migração 039 cifra cada definição sob o escopo do destino e a vincula à identidade e ao checkpoint. Cabeçalhos, URL, campos e datas ficam no envelope. Destinos HTTPS aguardam autorização de uso. Definições nativas conservam a classificação da agenda e do responsável conforme a cópia congelada. A escrita em agenda externa permanece em verificação. [Procedimento](../../../storage/migrations/README.md#arquivo-cifrado-das-definições-de-ações-de-ia)

A revisão independente reproduziu troca de envelope entre empresas com a mesma chave sintética, URLs canônicas expandidas, revisões HTTPS geradas sob outro locale, agenda com envelope danificado e leitura destacada após o fim da custódia. O ensaio PostgreSQL interrompeu um lote depois do INSERT e retomou sem duplicar o checkpoint. O backup restaurou quatro definições de duas empresas com chaves históricas e manteve ações, conectores e efeitos pausados.

Passaram 620 testes no Compose Linux e 15 no recorte PostgreSQL com restauro. O ensaio de isolamento confirmou reversão do DDL, reaplicação das migrações 001 a 039 e FORCE RLS. A prévia local respondeu HTTP 200. [Arquivo de provedores](04-72-PLAN.md) · [Histórico de ações](04-73-PLAN.md)
