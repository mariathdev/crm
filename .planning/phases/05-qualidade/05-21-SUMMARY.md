---
phase: 05-qualidade
plan: '21'
status: complete
completed: 2026-11-30
---

# Navegação por teclado na caixa de e-mail

O leitor recebe foco ao abrir uma conversa. O botão Voltar à lista devolve o foco ao item original. Durante uma atualização, o leitor conserva o foco no título, no botão ou no anexo ainda disponível. Uma resposta tardia respeita o foco que o usuário já moveu para a busca. Se a consulta falhar, o botão Tentar novamente oferece o próximo controle.

O Chromium em 1440 e 390 px confirmou a leitura, o anexo baixado por teclado, o erro temporário, o retorno, a troca de empresa com o leitor aberto e a ausência da mensagem anterior após a troca. O fechamento cancela as consultas e elimina o cache, a seleção e o conteúdo do leitor. A revisão independente conferiu 15 regressões e sondagens de foco e de respostas canceladas.

O ensaio PostgreSQL integrado encerrou com código zero e manteve as verificações de isolamento e de recuperação IMAP.
