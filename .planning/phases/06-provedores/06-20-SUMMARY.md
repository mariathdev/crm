---
phase: 06-provedores
plan: '20'
status: complete
completed: 2026-11-29
---

# PROV-20 · Responder pela caixa provisionada

O PostgreSQL 131 vincula a resposta ao IMAP de origem por empresa, caixa, mensagem e contato. O envelope autentica o vínculo e o `Message-ID` original. A resposta sai pela própria caixa com `In-Reply-To` e `References`. O escritor confere o contato e o remetente original na admissão e novamente na conexão SMTP após STARTTLS. A organização das conversas usa a caixa e o identificador local selecionado para reencontrar o histórico depois do envio. [Migração](../../../storage/migrations/131-email-outbound-replies.sql) · [Escritor](../../../storage/demo-postgres-writer.js)

O Chromium a 390 px confirmou os campos fixos, a reabertura da conversa, a repetição da mesma operação e a separação de empresas. A revogação do endereço após STARTTLS bloqueou a resposta com zero `MAIL FROM` adicional. A cópia lógica da fila, aplicada a uma cópia PostgreSQL que já contém as dependências IMAP e de identidade, restaurou onze tentativas e recusou reassociar uma resposta a uma mensagem de outro contato. As provas focadas passaram e a revisão independente conferiu o vínculo e a autorização. Uma execução ampla parou antes desse recorte com HTTP 500 na consulta de conversões. O CI integrado continua como evidência de lançamento. [Navegador](../../../tests/crm-mfa-smoke.py) · [Restauro](../../../tests/postgres-context-smoke.py)
