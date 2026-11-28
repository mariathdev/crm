---
phase: 03-postgresql
plan: '04'
status: complete
completed: 2026-11-28
---

# Anexos cifrados e restauração local

A migração 003 vincula cada referência à mensagem da mesma empresa, com RLS forçada e privilégios de leitura e inserção para o papel de execução. O objeto contém nome, tipo e até 24 MiB de conteúdo sob AES-256-GCM. A cifra autentica a empresa, a finalidade, o identificador do anexo, a mensagem e a versão imutável do objeto. O PostgreSQL guarda o SHA-256 do cifrado, o identificador da chave e os dados de autenticação. [Migração](../../../storage/migrations/003-message-attachments.sql) · [Repositório de anexos](../../../storage/message-attachments.js)

O adaptador publica a versão em volume privado por link exclusivo. Um objeto precisa passar pela leitura e autenticação antes do commit da referência. Repetições concorrentes com o mesmo identificador convergem para a versão confirmada quando o conteúdo e o vínculo coincidem. A reconciliação lista candidatos sem referência após 24 horas e preserva os arquivos para decisão operacional. A revisão independente acrescentou validação de controles em nome e tipo e explicitou os limites de durabilidade e concorrência. [Fronteira de armazenamento](../../../storage/migrations/README.md)

O PostgreSQL 18.7 verificou duas empresas, referências cruzadas recusadas, arquivo ausente ou adulterado, limite de tamanho, falha após inserção antes do commit, repetição concorrente e identificação de órfãos. O `pg_dump` pelo papel de backup incluiu cinco contatos, cinco mensagens e quatro referências sem os marcadores sintéticos em texto ou hexadecimal. A restauração em um segundo banco e outro diretório privado preservou as versões dos objetos. O anexo antigo permaneceu inacessível com a chave atual apenas e abriu com a versão histórica autorizada. [Ensaio PostgreSQL](../../../tests/postgres-context-smoke.py) · [Verificação dos anexos](../../../tests/postgres-attachment-check.mjs)

O ensaio SQL repetiu as migrações 001 a 003 e verificou rollback e FORCE RLS. A criação exclusiva e a leitura do objeto também passaram no Windows em diretório temporário. A recuperação operacional depende de volume privado validado, cópia coordenada de banco e objetos e custódia de versões de chave. A integração HTTP ainda precisa de limite de operações simultâneas devido ao uso de buffers inteiros. [Roteiro SQL](../../../tests/postgres-isolation.sh)
