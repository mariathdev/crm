---
phase: 04-migracao
plan: '102'
status: complete
completed: 2026-11-30
---

# Vínculo de mensagem IMAP com um contato PostgreSQL

A migração 117 registra um vínculo por mensagem, autentica o contato e o ator e exige o e-mail correspondente. A lista, o detalhe e o download verificam a carteira atual antes de abrir dados. O comando repetido preserva o vínculo que já existe e evita uma nova leitura da ficha do contato. As referências recíprocas preservam o vínculo na cópia.

Chromium exibiu somente o contato com endereço correspondente no seletor e abriu a ficha vinculada. Dois comandos HTTP simultâneos confirmaram o mesmo vínculo e o endereço divergente foi recusado. A restauração recarregou cinco tabelas do dump lógico. Após novo login no destino, a API reabriu o vínculo e os bytes do anexo. O SQL recusou apagar a projeção ou o vínculo. O ensaio integrado encerrou com código zero.

A revisão independente passou sete testes Node e sondagens com MIME real, AES-GCM, concorrência, perda de carteira e repetição. A criação de uma ficha nova pela recepção segue no plano 04-103.
