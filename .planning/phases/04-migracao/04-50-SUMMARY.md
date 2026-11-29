---
phase: 04-migracao
plan: '50'
status: complete
requirements: [DAT-01, IDT-01, EML-01, CRY-01]
---

# MIG-48 · Arquivo cifrado das caixas de e-mail

A carga abre uma caixa do manifesto sob custódia explícita da empresa. Compara a configuração com o registro, confere a atividade histórica do titular e cifra os bytes originais, os identificadores e o estado privado. A migração 030 preserva visibilidade, estado e pausas autenticadas com checkpoint transacional e FORCE RLS. Uma referência nativa ativa segue pendente de comprovação pela concessão. [Procedimento](../../../storage/migrations/README.md#carga-e-restauro-das-caixas-de-e-mail)

A revisão independente reproduziu colisão de caixas com coordenadas iguais, incluindo duas caixas de um titular, e configuração autenticada com host incompatível. Os retestes confirmaram pendência antes da custódia em colisões, validação sintática local e limpeza dos buffers temporários. O ensaio PostgreSQL restaurou quatro caixas e quatro checkpoints de duas empresas. A leitura e o replay usaram chaves históricas, com sincronização, envio e ativação nativa pausados.

Passaram 52 testes focados no Windows, 577 no Compose Linux e a regressão PostgreSQL. O ensaio de isolamento confirmou reversão e reaplicação até a migração 030. A prévia local respondeu HTTP 200. [Arquivo cifrado dos cursores](04-51-PLAN.md)
