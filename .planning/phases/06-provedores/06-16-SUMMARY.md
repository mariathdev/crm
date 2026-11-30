---
phase: 06-provedores
plan: '16'
status: complete
requirements: [AGE-01, INT-01, DAT-01, IDT-02, CRY-01]
---

# PROV-16 · Catálogo OAuth de agendas autorizadas

A consulta autentica a concessão, o vínculo com a troca e a revisão exata do emissor. O HTTPS pinado recebe apenas o token de acesso depois da reautorização e da conferência do prazo pelo PostgreSQL. O navegador recebe nome, fuso e capacidade de consulta das agendas. O diálogo usa teclado e descarta respostas tardias ao fechar.

Chromium verificou a consulta, catálogo divergente, reinício, troca de empresa depois do handshake e durante a resposta e emissor substituído. O PostgreSQL recusou outro titular da mesma empresa e a revisão divergente, sem abrir a chave do material na listagem. O ensaio integrado também restaurou a concessão sem reutilizar o token. Revisão independente, cinco sondas TLS e os perfis integrados terminaram com código zero. A operação segue em leitura no perfil sintético. [Plano](06-16-PLAN.md)
