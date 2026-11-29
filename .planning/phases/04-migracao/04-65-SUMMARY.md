---
phase: 04-migracao
plan: '65'
status: complete
requirements: [DAT-01, IDT-01, AUTO-01, JOB-01, CRY-01]
---

# MIG-63 · Arquivo cifrado das reservas e evidências da automação

A migração 036 vincula cada envelope ao manifesto, à identidade, à empresa e a um checkpoint de um registro. O ordinal do arquivo ordena as reservas antes dos logs. O ordinal de origem permite conferir cada avaliação com o inventário. Quando há vínculo arquivável, a carga autentica a execução e sua definição e confere as duas com a cópia aceita.

Uma reserva órfã ou um log de confirmação insuficiente conserva os dados cifrados e a disposição de revisão. Uma associação de origem sem execução arquivável fica identificada no relatório. Uma execução esperada mas ainda ausente do destino ou um payload acima dos limites gera uma pendência por ordinal. A cópia aceita permanece em custódia enquanto houver pendências. O leitor de recuperação autentica os vínculos e empresta o buffer ao consumidor autorizado. Entradas, workers e efeitos permanecem pausados. [Procedimento](../../../storage/migrations/README.md#arquivo-cifrado-das-reservas-e-evidências-de-automação)

A revisão independente testou a substituição autenticada da definição, a troca do ordinal e a cronologia incompatível de webhook e log. Também conferiu os ordinais e a limpeza do buffer ao terminar o acesso. A suíte Node no Compose registrou 603 aprovações e a regressão PostgreSQL passou. O restauro lógico recuperou 83 evidências e seus checkpoints em duas empresas com chaves históricas. O ensaio isolado conferiu a reversão do DDL, a aplicação repetida das migrações 001 a 036 e FORCE RLS. A prévia local respondeu HTTP 200. [Próxima etapa](04-66-PLAN.md)
