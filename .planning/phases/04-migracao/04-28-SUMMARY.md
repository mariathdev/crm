---
phase: 04-migracao
plan: '28'
status: complete
requirements: [DAT-01, TAR-01, CRM-01, CRY-01]
---

# MIG-26 · Carga cifrada de tarefas

A leitura privada confirma o marcador de origem e o manifesto antes de abrir a página. O SQLite lê a página em uma cópia temporária local cujo hash corresponde ao arquivo aceito. O repositório usa uma consulta fora da transação para a custódia de origem e para as chaves do destino. A cópia temporária é removida ao sair da leitura. O ensaio usa o diretório do contêiner em tmpfs. O ensaio de corte com dados reais deverá provisionar espaço temporário local protegido, com acesso restrito à conta de execução e cifragem no armazenamento quando for persistente.

A migração 018 vincula tarefa, autores, integrantes, lead opcional e checkpoint à mesma empresa e raiz. Título, descrição, nome de exibição, horários originais e chaves legadas ficam dentro do envelope. Os índices HMAC de identidade e sugestão usam uma versão de chave pinada por empresa e raiz. Os alertas permanecem pausados. Referências históricas que precisam de conciliação são cifradas com o motivo.

O PostgreSQL restaurou cinco tarefas, dois vínculos de chave e cinco checkpoints de tarefas em duas empresas. A comparação recuperou horários, responsáveis inativos, sugestões em branco, leads ausentes ou reaproveitados e o conteúdo original. O ensaio verificou repetição concorrente, unicidade entre páginas, chave trocada sob o mesmo ID, rotação, alteração de metadados e rollback. Passaram sete verificações da história no PostgreSQL, 520 testes no Compose Linux e a revisão independente. [Carga cifrada de alertas](04-29-PLAN.md)
