---
phase: 06-provedores
plan: '25'
status: complete
completed: 2026-11-29
---

# PROV-25 · Confirmação da espera restaurada

A consulta e o comando de retomada distinguem esperas de caixa das manuais. A transação confirma ator, empresa, carteira, revisão e perfil privado, e associa a confirmação cifrada à geração do restauro e à entrada. O executor usa a mesma ordem de travas e reavalia as permissões. [Persistência](../../../storage/operation-workflow-local-waits.js)

O Chromium autenticou pela chave WebAuthn em uma cópia preparada no PostgreSQL 135. A API recusou modo, geração e empresa divergentes. Duas confirmações em paralelo retornaram o mesmo comando e a conversa recebeu uma mensagem. Após reiniciar, a consulta retornou o mesmo resultado, o modo manual devolveu 409 e a confirmação autorizada foi reconhecida como repetição. A revisão independente confirmou a correção e o ensaio terminou com código zero. [Prova Chromium](../../../tests/crm-mfa-smoke.py)
