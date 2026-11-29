---
phase: 04-migracao
plan: '52'
status: complete
requirements: [DAT-01, IDT-01, EML-01, CRY-01]
---

# MIG-50 · Arquivo cifrado das mensagens de e-mail

A carga seleciona o ordinal no manifesto, confere titularidade, autoria e compatibilidade da origem e vincula a mensagem à prova exata da caixa. Endereços, nomes, assunto, texto, datas e referências permanecem cifrados. Estados de recebimento, aceite, cópia pendente e envio incerto são preservados com entrega pausada. Vínculos ambíguos e divergências de contagem de anexos aparecem no relatório técnico. [Procedimento](../../../storage/migrations/README.md#carga-e-restauro-das-mensagens-de-e-mail)

A revisão independente confirmou autoria inativa, compatibilidade com cursores já cifrados e replay com chaves históricas. O ensaio PostgreSQL recusou provedor, autor e prova divergentes, verificou a reversão após interrupção e restaurou sete mensagens, três caixas e seus checkpoints em duas empresas. Os bytes foram comparados com o manifesto, e nenhum provedor recebeu chamadas.

Passaram 55 testes focados no Windows, 580 no Compose Linux e a regressão PostgreSQL. O ensaio de isolamento validou reversão e reaplicação até a migração 032. A prévia local respondeu HTTP 200. [Arquivo cifrado dos anexos](04-53-PLAN.md)
