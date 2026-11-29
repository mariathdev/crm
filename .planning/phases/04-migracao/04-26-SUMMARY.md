---
phase: 04-migracao
plan: '26'
status: complete
requirements: [DAT-01, ADS-01, JOB-01, CRY-01]
---

# MIG-24 · Conciliação da carga de conversões

O coordenador deriva os checkpoints com as mesmas funções usadas pelos repositórios. Antes de gravar, confere a cópia, o auditor da mesma base, a caixa e os totais comerciais por empresa. Também autentica catálogos e eventos e compara seu conteúdo com a origem. Lotes já confirmados reaproveitam a identidade e a versão de chave que foram gravadas.

A auditoria final confirma contagens, checkpoints, estados e pausa. O relatório apresenta quantidades por empresa, distingue serviço ausente e empresa sem caixa e mantém dados de clientes, provedores e chaves fora da saída.

O ensaio interrompeu a segunda página de entregas, retomou quatro checkpoints após a rotação de chave e conciliou dez checkpoints no total. Foram conferidas quatro vendas e quatro entregas, com confirmação terminal, envio incerto e pendências de liberação. O ensaio recusou auditor de outra base, pré-requisito comercial incompleto ou adulterado e checkpoints excedentes. Passaram seis verificações da história no PostgreSQL, 511 testes no Compose Linux e a revisão independente. [Tarefas e alertas](04-27-PLAN.md)
