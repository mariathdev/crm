---
phase: 03-postgresql
plan: '08'
status: complete
completed: 2026-11-28
---

# Compatibilidade de histórico, exportação e mídia

A leitura DAT-09 usa uma transação SQLite somente leitura, preserva IDs, autoria, canal e datas, e verifica a mídia antes de carregar os bytes. A carga cifrada conserva esses metadados no envelope da mensagem. A importação compara colisões e contagens do destino, retoma uma mídia cuja tentativa foi interrompida e recusa horários que mudariam a ordem após normalizar para UTC. O importador opera sobre cópia congelada. [Contrato da leitura](LEITURA-LEGADA.md)

A prova DAT-10 usa as rotas HTTP normais de lead, exportação, áudio e mídia. O teste carrega duas conversas de 85 mensagens no PostgreSQL descartável e compara as respostas do servidor com as do SQLite. A autorização continua no servidor. Antes de responder a uma leitura assíncrona, o CRM revalida a sessão, a capacidade e o recurso, e recusa uma resposta em andamento da conta que acabou de ser trocada. Download mantém nome Unicode, conteúdo e faixa de bytes. O histórico tem limite de resposta de 4 MiB por página e 32 MiB na Central de Leads. [Prova HTTP](../../../tests/postgres-http-history.test.js)

O ensaio passou com duas empresas, mídia interrompida e retomada, rejeição de mensagem presente apenas no destino, duas páginas, exportação, download, filtro de acesso, chave ausente, conexão PostgreSQL indisponível, troca de empresa e identidade, e limite agregado de resposta. O navegador passou 78/78 em Windows e Docker Linux, com 55 operações de provedores simuladas e zero acessos externos. A revisão independente levou à invalidação de leituras pendentes, à reconciliação bidirecional e ao limite de resposta.

A prova injeta o leitor PostgreSQL somente nos servidores descartáveis. Os metadados de autorização e as escritas da prévia seguem em SQLite. Antes de habilitar o destino para uma instalação, a fase 4 precisa migrar os domínios associados, estabelecer uma fonte autoritativa para escrita, comparar todas as referências e ensaiar corte e reversão. O limite HTTP restringe a resposta. A exportação atual ainda materializa históricos em memória e requer validação de capacidade para o piloto. [Diário](../../../progress.txt)
