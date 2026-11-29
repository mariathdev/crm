---
phase: 04-migracao
plan: '27'
status: complete
requirements: [DAT-01, TAR-01, CRM-01, CRY-01]
---

# MIG-25 · Inventário de tarefas e alertas

O inventário fixa a projeção ao manifesto SQLite aceito. Em cada empresa, pagina tarefas por prazo e alertas por criação. Confere autores, responsáveis e destinatários históricos pela identidade da empresa. O relatório mantém datas, versões, estado de leitura e procedência de sugestões por indicador. Títulos, descrições, mensagens e chaves de sugestão ficam fora do relatório.

Os alertas preservam a leitura e o destinatário originais. A vigência segue o estado e a versão da tarefa no legado. A situação cadastral do destinatário acompanha o registro. Uma tarefa com referência de lead ausente ou mais antiga que o lead encontrado conserva o identificador histórico para conciliação sem criar vínculo com o lead de destino.

A revisão independente reproduziu troca de banco com IDs coincidentes, autoria divergente, ambiguidade em campos JSON repetidos e aceitação de sugestão em branco pelo runtime. O reteste verificou as correções. O inventário sinaliza a origem que exige custódia. A verificação separada valida o marcador AES-GCM da empresa e o manifesto antes de liberar a prova de origem. O marcador vincula a empresa ao cofre e o manifesto fixa os bytes da cópia aceita. Cópias sem marcador exigem atestado de origem antes da carga privada.

O ensaio com duas empresas conferiu cinco tarefas e cinco alertas. Passaram 32 testes focados, 518 testes no Compose Linux e a revisão independente. A prévia reconstruída respondeu HTTP 200. [Carga cifrada de tarefas](04-28-PLAN.md)
