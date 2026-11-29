---
phase: 04-migracao
plan: '23'
status: complete
requirements: [DAT-01, ADS-01, JOB-01, CRY-01]
---

# MIG-21 · Carga cifrada das configurações de conversão

O seletor confere o manifesto antes de solicitar a chave legada pelo escopo da empresa. O leitor reaproveita o formato GCM do runtime SQLite e zera a cópia da chave após abrir as conexões. Para uma empresa provisionada sem banco de anúncios, a ausência é registrada com a execução pausada e sem solicitação de chave legada.

A migração 015 confirma configurações, conexões e regras com um checkpoint transacional. O PostgreSQL vincula o catálogo, o histórico e a configuração à mesma raiz. A cifra autentica referências, cursores de 64 bits e a pausa obrigatória. Credenciais, destinos do provedor, nomes e condições ficam cifrados.

A revisão encontrou uma condição ambígua que poderia corresponder a qualquer lead. A carga passou a compartilhar com o runtime a validação de campos, operadores e valores. A regressão confirmou a recusa antes da custódia ou da conexão com o destino.

O ensaio restaurou três configurações, três conexões, duas regras e seis checkpoints de três empresas. Passaram cinco verificações da história no PostgreSQL, 508 testes no Compose Linux e a revisão independente. [Vendas de conversão](04-24-PLAN.md)
