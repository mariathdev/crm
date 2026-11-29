---
phase: 04-migracao
plan: '54'
status: complete
requirements: [DAT-01, IDT-01, EML-01, CRY-01]
---

# MIG-52 · Conciliação da carga de e-mail

O coordenador atesta os papéis e a base de destino, confere a identidade da mesma raiz e autentica os arquivos históricos antes de começar a escrever. Cada registro e seu checkpoint são confirmados na mesma transação. A carga respeita as dependências entre caixas, cursores, mensagens e anexos. A retomada reaproveita lotes autenticados, mesmo após rotação de chaves. [Procedimento](../../../storage/migrations/README.md#carga-coordenada-e-restauro-do-e-mail)

O PostgreSQL reautenticou três caixas, quatro cursores, cinco mensagens, três anexos e 15 checkpoints após o restauro. Os casos de outra base, papéis insuficientes, perda da auditoria, envelope alterado, interrupção, concorrência e checkpoint extra foram exercitados. O relatório apontou a contagem declarada divergente e um anexo inválido. Os testes verificaram os cinco efeitos pausados e zero chamadas a provedores.

A revisão independente confirmou a expiração do acesso à cópia antes da abertura de uma chave atrasada, a sanitização dos códigos de erro, a ordem das gravações e o bloqueio de novos lotes quando falta uma chave de destino. Passaram 582 testes no Compose Linux, a regressão PostgreSQL e o ensaio de isolamento até a migração 033. A prévia local respondeu HTTP 200.

As referências nativas ativas seguem pendentes de comprovação pela concessão da mesma raiz. A próxima fatia trata essa relação com o arquivo OAuth. [Plano de conciliação](04-55-PLAN.md)
