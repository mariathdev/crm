---
phase: 04-migracao
plan: '60'
status: complete
requirements: [DAT-01, IDT-01, EML-01, JOB-01, CRY-01]
---

# MIG-58 · Ensaio de recuperação do arquivo de e-mail

O verificador autentica caixas, cursores, mensagens e anexos contra a cópia aceita. Reúne as provas de concessão, lead, resposta, posição remota e envio em um snapshot PostgreSQL compartilhado, com o papel de cada conexão atestado. O relatório lista os ordinais recuperados e retém ausências e resultados inconclusivos, com todos os efeitos de e-mail pausados. [Procedimento](../../../storage/migrations/README.md#ensaio-de-recuperação-do-arquivo-de-e-mail)

O ensaio restaurou 19 mensagens, 11 cursores, cinco caixas, dois contatos, seus índices e uma concessão de duas empresas. Reproduziu a decisão com as chaves históricas, incluindo anexos, sem consultar provedores. Uma gravação concorrente apareceu na verificação seguinte. A ausência de anexo ou concessão ficou pendente e a substituição de envelope ou checkpoint interrompeu a prova.

A revisão independente conferiu o isolamento efetivo, recusa de consulta fora da transação, expiração da sessão e descarte de conexão devolvida com transação aberta. O recorte PostgreSQL passou 9 verificações. Passaram 592 testes no Docker e a prévia local respondeu HTTP 200. [Inventário das execuções de automação](04-61-PLAN.md)
