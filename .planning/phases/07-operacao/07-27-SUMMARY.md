---
phase: 07-operacao
plan: '27'
status: complete
completed: 2026-11-29
---

# OPS-30 · Portabilidade individual com IMAP recebido

A exportação PostgreSQL aceita `GET /api/contact-tools?leadId=<id>` para selecionar um contato dos canais suportados. O escritor lê os vínculos daquele contato e abre os e-mails recebidos e autenticados na caixa visível. O MIME usa o mesmo snapshot e os limites existentes. A leitura revalida o acesso a cada lote. A resposta preserva o formato da exportação geral e usa `Cache-Control: no-store`. [Rota](../../../server.js) · [Escritor](../../../storage/demo-postgres-writer.js)

A fixture usou dois contatos da mesma empresa e o e-mail IMAP vinculado. A exportação geral conservou os dois contatos. A seleção individual recusou dois identificadores, um valor fora da faixa, outra empresa e um atendente sem carteira. Após autorizar a leitura do contato ao mesmo atendente, a caixa privada permaneceu fora da exportação. O dono recebeu o corpo e os descritores do e-mail autorizado. Revisor e Chromium conferiram o recorte. [Jornada](../../../tests/crm-mfa-smoke.py)

O próximo ensaio inclui SMTP confirmado. A solicitação fictícia usa a base de validação. Produto e Privacidade ainda precisam aprovar a política de titulares para dados reais. [Requisitos](../../REQUIREMENTS.md)
