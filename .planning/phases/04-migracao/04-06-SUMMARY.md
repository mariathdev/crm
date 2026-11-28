---
phase: 04-migracao
plan: '06'
status: complete
requirements: [DAT-01, CRM-01, INB-01, CRY-01]
---

# MIG-05 · Plano de lotes da caixa de entrada

O leitor percorre as caixas durante a conferência imutável da cópia. Cada lote contém até 100 IDs de leads em ordem numérica e uma contagem de mensagens, com IDs e contagens de 64 bits representados em decimal. Leads sem mensagem participam da contagem. Empresas sem runtime recebem estado próprio. O plano contém referências e contagens. O SHA-256 do plano vincula a versão, o manifesto e o tamanho do lote.

A verificação compara contagens, hashes e inventário antes de devolver a projeção. Também recusa órfãs, IDs inválidos e IDs repetidos de mensagem. As provas em duas empresas usaram os mesmos IDs locais e confirmaram que uma referência da outra empresa não resolve uma órfã. O manifesto copiado antes da leitura previne interferência do objeto fornecido pelo chamador. A quantidade de mensagens por contato é variável. A carga das mensagens terá paginação e limites próprios.

Foram aprovados 14 testes focados em Windows e Docker Linux. A revisão independente confirmou a vinculação do tamanho do lote ao seu SHA-256, a saída íntegra com a cópia estrutural do manifesto e a rejeição de uma mensagem de ID zero. [Carga de contatos](04-07-PLAN.md)
