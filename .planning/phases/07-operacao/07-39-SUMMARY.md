---
phase: 07-operacao
plan: '39'
status: complete
completed: 2026-12-01
---

# OPS-42 · Recuperação cronometrada em Compose

O ensaio físico do PostgreSQL 137 verificou o repositório cifrado pgBackRest, a recusa de credencial incorreta, o WAL e a recuperação até o ponto escolhido. A cópia levou 2,936 s. O restauro e a validação SQL levaram 2,185 s. Os dados das duas empresas continuaram isolados.

O ensaio lógico usou o banco e objetos de duas empresas sintéticas, passou por restauro conjunto e extração seletiva e abriu histórico e anexos cifrados pela API. O caso HTTP encadeado levou 270,914 s, incluindo preparação da massa, corte, restauro e validação. A bateria completa local terminou com código zero em 359,771 s de cronômetro, incluindo inicialização, autenticação WebAuthn importada, limpeza e 14 verificações de fila e conciliação. Os cronômetros abrangem operações diferentes. O dimensionamento operacional depende do volume contratado e do exercício com custódia e provedores do ambiente aprovado.

[Ensaio lógico](../../../tests/postgres-context-smoke.py) · [pgBackRest](../../../tests/postgres-encrypted-repository.sh) · [Aceite operacional](07-42-PLAN.md)
