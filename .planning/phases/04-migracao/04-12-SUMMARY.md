---
phase: 04-migracao
plan: '12'
status: complete
requirements: [DAT-01, FUN-01, CRY-01]
---

# MIG-11 · Inventário do funil comercial

A projeção confere funis, etapas, regras e ligações de leads dentro da leitura imutável do manifesto da caixa. Preserva a ordem do catálogo, o estado das regras, o resultado e a proteção contra redistribuição de cada lead. Registra IDs técnicos e contagens. Nomes, descrições, endereços e condições de roteamento ficam fora da saída.

O esquema antigo usa os padrões de etapas compartilhados com o CRM e deriva `won` para a etapa `ganho` sem a coluna histórica. O esquema moderno preserva o `NULL` explícito da etapa `ganho`. Um ID gravado por uma regra posteriormente removida continua associado ao lead. Etapas cruzadas, IDs ou posições repetidas e destinos incompatíveis de regras são recusados.

A revisão independente reproduziu um lead que permaneceu em um funil arquivado durante uma gravação concorrente no SQLite. O inventário preserva a associação e sinaliza a quantidade para conciliação antes do corte. O catálogo será carregado com cifragem e checkpoint no PostgreSQL. [Carga do catálogo](04-13-PLAN.md)
