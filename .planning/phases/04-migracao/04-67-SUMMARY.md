---
phase: 04-migracao
plan: '67'
status: complete
requirements: [DAT-01, IDT-02, CAM-01, JOB-01, CRY-01]
---

# MIG-65 · Inventário dos canais de WhatsApp para recuperação

O inventário confere catálogo, canal padrão, mensagens, agendamentos e escopos de destinatário na mesma empresa e no manifesto aceito. Canais usam ordinais, e pendências de histórico são agregadas por código. A referência explícita conserva a rota do histórico importado mesmo quando a data do provedor antecede o cadastro do canal. Contas sem canal explícito, destinos ambíguos e vínculos contraditórios ficam em revisão.

A sessão primária antiga e as sessões dos canais cadastrados recebem um indicador de presença obtido por metadados. Os testes usaram arquivos sintéticos incompatíveis com JSON, referências redirecionadas, hard links e uma alteração concorrente. A presença observada fica pendente de validação para o pareamento. A leitura manteve os conectores e os efeitos pausados. [Procedimento](../../../storage/migrations/README.md#inventário-dos-canais-de-whatsapp)

Passaram 611 testes no Compose Linux, 31 no recorte local e a revisão independente. Seis testes PostgreSQL de definições, execuções e evidências confirmaram o restauro cifrado da automação após o compartilhamento do leitor. A prévia local respondeu HTTP 200. [Inventário de agentes](04-68-PLAN.md) · [Arquivo cifrado de canais](04-69-PLAN.md)
