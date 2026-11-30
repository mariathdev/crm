---
phase: 05-qualidade
plan: '29'
status: complete
completed: 2026-11-29
---

# QA-29 · Sessão preservada na troca de empresa

A sessão central aguarda a transição de empresa ou de usuário antes de interpretar um erro de autenticação. Uma consulta de sessão que começou antes da troca é refeita se a credencial antiga retornar 401. Agentes, Dashboard e Automações propagam a resposta e deixam a navegação com a sessão central. A revisão independente confirmou o caminho de troca de usuário por inspeção. [Sessão](../../../public/session.js)

O CI 46489320825 voltou ao login da empresa anterior durante a saída da caixa IMAP. No reteste local, o Chromium entregou o 401 da leitura antiga enquanto o POST de troca aguardava. A aba abriu a empresa padrão sem navegar ao login, o PostgreSQL recusou o conteúdo da origem e a revogação real da sessão depois da recuperação permaneceu verificada. O reteste saiu com código zero. [Jornada Chromium e PostgreSQL](../../../tests/crm-mfa-smoke.py)

A regressão unitária agora exige o 401 da sessão consultada antes de redirecionar e confirma que uma resposta 409 posterior preserva o login da empresa certa. [Prova da sessão](../../../browser-session.test.js)
