---
phase: 06-provedores
plan: '10'
status: complete
completed: 2026-11-30
---

# Recebimento IMAP acima do limite

A migração 116 distingue o MIME completo do recibo de metadados. O coletor consulta primeiro os UIDs, o tamanho, o envelope e a data interna. Mensagens com até 1 MiB passam por uma segunda leitura que confere tamanho, UID e data. Acima do limite, a caixa grava o envelope e o tamanho cifrados e mantém a sincronização da janela. O leitor indica o estado e orienta a consulta ao provedor.

O ensaio do Compose verificou três projeções, com a mensagem grande entre duas normais, e a consulta ao histórico após reiniciar. O servidor de teste recusaria qualquer pedido do literal acima do limite. A cópia lógica preservou os recibos e a prova de restauração recusou especificamente a perda do registro grande. O perfil integrado passou PostgreSQL, Chromium e WebAuthn com código zero.

Cinco testes e a revisão independente confirmaram os limites de 1 MiB e 1 MiB + 1, o truncamento autenticado de cabeçalhos, a compatibilidade com envelopes 114 e 115 e a recusa de troca do tipo de recibo. A autorização do provedor comercial e os limites para servidores IMAP arbitrários permanecem na matriz externa.
