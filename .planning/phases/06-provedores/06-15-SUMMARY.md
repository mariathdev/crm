---
phase: 06-provedores
plan: '15'
status: complete
requirements: [INT-01, CRY-01, DAT-01, IDT-02]
---

# PROV-15 · Concessão OAuth confirmada no PostgreSQL

O esquema 125 vincula a concessão à mesma tentativa confirmada. Os metadados e os tokens sintéticos usam envelopes de finalidades distintas. O envelope de metadados autentica a versão, a chave e o resumo do material. A consulta lista somente autorizações do titular atual sem abrir os tokens. O prazo começa na tentativa e a gravação confere o relógio do PostgreSQL após a cifra.

Chromium verificou o cartão de consulta, o retorno HTTPS, a troca de empresa antes e depois do POST e a confirmação sem gravar uma nova concessão quando a sessão mudou. A cópia conservou a confirmação do emissor, autenticou os dois envelopes e removeu o material dos tokens como parte do preparo. O perfil SQL verificou FORCE RLS e a prova de restauração recusou a perda da concessão vinculada. A revisão independente testou a expiração durante a cifra, a omissão das chaves na consulta e material adulterado. A homologação comercial permanece pendente. [Plano](06-15-PLAN.md)
