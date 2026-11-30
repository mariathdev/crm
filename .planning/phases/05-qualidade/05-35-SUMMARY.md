---
phase: 05-qualidade
plan: '35'
status: complete
completed: 2026-11-30
---

# QA-35 · Recuperação do envio

No Chromium a 1440 e 390 px, um 403 com corpo de texto exibiu a recusa. O modo offline preservou o rascunho e gravou zero mensagens. Enquanto a resposta estava pendente, o botão ficou desabilitado. O PostgreSQL respondeu 201 e o teste interrompeu a conexão antes de o navegador receber a confirmação. A interface sinalizou a incerteza e conservou o rascunho.

Na mesma ficha, a nova tentativa usou a chave original. O rascunho foi limpo após o 201 e a conversa registrada continha uma única mensagem. A revisão independente identificou o caso de 403 sem JSON, incluído na regressão. O anexo sintético, a biblioteca e a prévia da automação também passaram. [Teste](../../../tests/postgres-product-smoke.py)
