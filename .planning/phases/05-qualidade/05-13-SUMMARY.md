---
phase: 05-qualidade
plan: '13'
status: complete
completed: 2026-11-29
---

# E-mails autorizados na exportação da Central de contatos

O JSON agrupa e-mails no contato e o CSV mantém uma linha por mensagem. A consulta abre somente a caixa e o contato autorizados e devolve assunto, texto e metadados de anexo. O histórico combinado é ordenado por data. O servidor revalida sessão, carteira e vínculo antes de liberar o arquivo. Os e-mails são selecionados uma vez por exportação em uma fotografia PostgreSQL de leitura, dentro dos limites de bytes, mensagens e anexos.

As 15 verificações do corte integrado incluíram leitura só de contatos, leitura só dos e-mails autorizados, ausência dos bytes do anexo, recusa de orçamento mínimo e recusa de referência pendente com zero anexos recuperados. Passaram 53 testes focados na revisão independente. No Chromium, a Central preservou o agrupamento em 1440 e 390 px, protegeu células de fórmulas e cancelou downloads após fechamento ou mudança de permissões.
