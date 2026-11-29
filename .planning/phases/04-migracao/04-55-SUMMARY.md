---
phase: 04-migracao
plan: '55'
status: complete
requirements: [DAT-01, IDT-01, EML-01, INT-01, CRY-01]
---

# MIG-53 · Conciliação das concessões de caixas nativas

A conciliação autentica o arquivo da caixa e da concessão OAuth na mesma empresa e raiz. A disponibilidade local exige o vínculo nos dois sentidos, provedor, titular ativo, endereço, aplicativo conferido, escopos de e-mail e unicidade. O relatório também indica quando o material arquivado exige renovação. Envio, sincronização, ativação nativa, renovação e recursos permanecem pausados. [Procedimento](../../../storage/migrations/README.md#conciliação-das-concessões-de-caixas-nativas)

O PostgreSQL restaurou 18 caixas e 15 concessões de duas empresas e reproduziu todos os resultados para o mesmo instante de avaliação. O ensaio confirmou casos disponíveis, removidos, pendentes, ambíguos e divergentes, recusa de outra base, envelopes substituídos e checkpoint excedente. As chaves históricas foram suficientes para reproduzir a evidência.

A revisão independente aprovou o escopo e as verificações de identidade, dos aplicativos OAuth vinculados e dos checkpoints de dependência. Passaram 583 testes no Compose Linux, o isolamento PostgreSQL até a migração 033 e a regressão PostgreSQL com restauro. A prévia local respondeu HTTP 200. [Conciliação dos leads](04-56-PLAN.md)
