---
phase: 08-lancamento
plan: '23'
status: complete
completed: 2026-12-04
---

# REL-24 · Convite por link e confirmação de troca de senha

O convite administrativo continuou funcionando com um link privado de uso único. A pessoa escolhe a própria senha no primeiro acesso. A Central de Contas ganhou troca de senha com verificação da senha atual e código enviado ao endereço da identidade autenticada quando o relay de contas está disponível.

A migração PostgreSQL 138 vincula o desafio à identidade, à sessão e à versão de acesso. O código vale 15 minutos. Uma confirmação válida incrementa a revisão da senha e consome o código na mesma transação. A sessão anterior perde validade e o navegador volta ao login da empresa selecionada. A alteração do titular conserva a política vigente de invalidação na instalação. A preparação do restauro apaga desafios transitórios.

O ensaio integrado com Chromium, PostgreSQL e STARTTLS confirmou convite por link, senha atual incorreta, recusa de código inválido ou usado em outra sessão, login com a senha nova, invalidação de sessão paralela e preservação da sessão do titular. Durante um logout com STARTTLS em andamento, o SMTP recebeu zero envelopes da troca. O Compose passou também pelo restauro e pelas verificações vizinhas. A revisão independente orientou a checagem da sessão depois do handshake e antes do aceite SMTP, a separação da cota de tentativas, a guarda de contexto no navegador e o descarte no restauro. A suíte focada passou 31 testes.

O SMTP real e as contas de usuário da VPS permanecem no escopo do plano 08-22. [Ensaio](../../../tests/smoke/mfa.py) · [Plano de ativação](08-22-PLAN.md)
