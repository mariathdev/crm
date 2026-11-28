---
phase: 04-migracao
plan: '02'
status: complete
completed: 2026-11-28
requirements: [DAT-01, IDT-02, PRI-01]
---

# Inventário de uma cópia legada

`inventoryLegacyCopy` recebe o caminho local absoluto de uma cópia consolidada e congelada. O banco `auth.sqlite` é obrigatório e fornece os IDs de empresa. A empresa `default` usa a raiz e as demais usam `workspaces/<id>`. O resultado lista o banco de caixa de entrada como obrigatório e os demais bancos da distribuição como opcionais para registrar as diferenças entre versões. Uma empresa sem diretório fica com `provisioned: false` e mantém as ausências visíveis. [Inventário](../../../storage/legacy-inventory.js)

O manifesto identifica cada arquivo pelo caminho relativo, tamanho, SHA-256, versão SQLite e versões de esquema. As tabelas comuns recebem contagens decimais exatas. Outros objetos do esquema recebem uma contagem agregada. O inventário usa a lista de onze bancos por empresa e o OAuth global comprovados pela aplicação. Conteúdo de negócio, nomes de empresa e chaves ficam fora do resultado. SQLite abre os arquivos com `immutable=1` e `readOnly`, verifica a integridade e deixa a origem sem arquivos de controle novos. [Modo immutable SQLite](https://sqlite.org/uri.html#uriimmutable)

O verificador bloqueia WAL ou journal pendente, arquivos de memória compartilhada, caminho redirecionado, metadados de identidade inválidos e mudança perceptível durante a leitura. Calcula o hash antes e depois do acesso SQLite e verifica a identidade dos arquivos ao finalizar. A consistência entre bancos depende de obter a cópia com as escritas paradas ou por um mecanismo de snapshot apropriado. O resultado prepara a comparação de contagens do corte. As migrações de conteúdo e de configurações externas continuam em outras histórias.

Onze testes passaram em Windows e Docker Linux no grupo `legacy-inventory.test.js legacy-history.test.js legacy-snapshot.test.js`. Quatro cenários novos cobrem duas empresas sintéticas com IDs de contato iguais, 24 bancos presentes, uma empresa ainda sem runtime, diretório com acento e `#`, cópia byte a byte estável, ausência obrigatória e opcional, SQLite inválido, WAL ativo, mudança concorrente, redirecionamento e identificador de empresa inválido. O GSD confirmou uma tarefa com zero erros e zero avisos. [Testes](../../../legacy-inventory.test.js)
