---
phase: 04-migracao
plan: '09'
status: complete
requirements: [DAT-01, INB-01, CRY-01]
---

# MIG-08 · Carga cifrada das páginas do histórico

O importador lê a página e a projeção do contato dentro da mesma conferência da cópia congelada. Os envelopes são preparados antes da transação. O destino exige o checkpoint do lote de contatos e compara o contato decifrado. Sob bloqueio de leitura compartilhado, confirma que o envelope conferido continua igual. A página e seu checkpoint são gravados na mesma transação por empresa e contato. A reaplicação decifra e confere conteúdo, criação, direção, autoria e referências de mídia.

A projeção reconhece colunas opcionais e tabelas de mídia ausentes em esquemas antigos. Os campos adicionados na inicialização recebem os valores legados correspondentes. O identificador bruto usa `external_id` quando a coluna ainda não existe e preserva o valor registrado quando existe. Uma referência a mídia ausente impede a carga. Os bytes da mídia ficam para a etapa de anexos.

O ensaio PostgreSQL aprovou sete verificações, incluindo chave indisponível, interrupção após escrita, alteração concorrente do contato, IDs coincidentes entre empresas, reaplicação, envelopes divergentes e histórico legado. A cópia lógica confirmou quatro checkpoints e ausência de corpo, autoria e nome de mídia legíveis. Foram 471 testes aprovados no Compose Linux, com nove provas de banco condicionadas ao roteiro próprio. O reteste independente confirmou o fallback do esquema antigo. [Carga de anexos](04-10-PLAN.md)
