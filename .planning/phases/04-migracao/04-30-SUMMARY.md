---
phase: 04-migracao
plan: '30'
status: complete
requirements: [DAT-01, TAR-01, CRY-01, JOB-01]
---

# MIG-28 · Conciliação da carga de tarefas e alertas

O coordenador confere o manifesto, o papel de auditor da mesma base e a caixa comercial antes de obter as chaves de origem. Ele autentica todas as empresas com páginas disponíveis antes da primeira gravação. Cada empresa usa uma única cópia temporária conferida pelo hash para leitura de todas as páginas durante sua carga. A autorização de leitura expira ao encerrar o uso da cópia.

A retomada confere o conteúdo dos lotes existentes de cada empresa antes de acrescentar páginas nela. A carga grava tarefas antes dos alertas vinculados. A auditoria compara checkpoints, agrupamentos por página, estados, leitura e pausa no começo e no fim. A origem que carece de marcador aparece como pendência de atestado. O relatório traz somente contagens, estados e coordenadas técnicas.

O ensaio retomou três checkpoints após rotação e conciliou sete no total, com três tarefas e quatro alertas de duas empresas. Recusou auditor de outra base, pré-requisito comercial incompleto, origem trocada, vínculo adulterado e checkpoint excedente. A revisão confirmou a sanitização de erros forjados ou reapresentados. Passaram sete verificações da história em PostgreSQL descartável, 524 testes em Docker Linux e a revisão independente. [Inventário de agendas](04-31-PLAN.md)
