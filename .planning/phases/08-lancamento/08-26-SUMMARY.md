---
phase: 08-lancamento
plan: '26'
status: complete
completed: 2026-12-04
---

# REL-27 · E-mail e tela de convite

O convite usa a logo oficial embutida no MIME, mantém o assunto [CRM] e inclui HTML e texto simples. A tela usa o formulário à esquerda, arte atual à direita no desktop e feedback de senha durante a digitação. A emissão exige ao menos uma permissão na interface e na API. Convites vazios antigos orientam a pessoa a pedir um novo convite com acesso.

Na VPS, o aceite gravava a conta e consumia o convite, mas a tentativa de limpar a captura local desativada interrompia a resposta. Corrigi esse ponto no aceite e na revogação. Ajustei mensagens para explicar expiração, ausência de permissões, conta já ativa e confirmação incerta. Na conta que já havia sido criada, mantive a senha e a função Atendente, com permissão para visualizar os leads atribuídos.

O QA independente verificou o e-mail e a tela em 320, 390 e 1440 px, incluindo nomes longos, logo inline, ordem visual e teclado. O ensaio integrado com PostgreSQL e Chromium confirmou bloqueio sem permissões, feedback de senha, aceite e tentativa de reutilização. A regressão de captura desativada confirmou respostas de aceite e revogação. O CI completo passou, e o Chromium confirmou os ativos públicos e a tela em 390 e 1440 px. [CI](https://github.com/mariathdev/crm/actions/runs/47431150638)

A VPS recebeu e35c0f6. O backup no esquema 140 foi restaurado em ambiente isolado em 1,664 s antes da troca. O esquema, os volumes, o autenticador do titular e o transporte SMTP foram preservados. Revoguei o convite vazio ainda pendente e emiti outro para a conta autorizada, no perfil Atendente e com permissão de visualizar leads atribuídos. O novo envio recebeu HTTP 201 e aceite SMTP. O primeiro acesso da conta pendente e os testes de recuperação nas caixas reais seguem no 08-22.
