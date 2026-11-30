---
phase: 04-migracao
plan: '81'
status: complete
completed: 2026-11-30
---

# Primeira instalação PostgreSQL da prévia

A prévia grava identidade e catálogos diretamente no PostgreSQL. A carga passa pelas rotas nativas de conversa e biblioteca. A trava local serializa o primeiro acesso e a gravação atômica protege os arquivos privados. O proxy libera a prontidão quando a configuração e os dados estão completos.

Em um volume novo foram confirmados um proprietário, três contatos, três mensagens e comprovantes de entrada, 51 respostas e um documento. A auditoria do diretório encontrou zero arquivos SQLite. O ensaio interrompeu o processo com três respostas confirmadas. A retomada chegou a 51 sem duplicar contatos ou alterar a identidade e os envelopes dos registros já confirmados. O teste do Compose verificou credenciais e dados após novo reinício.

Um volume existente preservou sete contatos, sete mensagens, 51 respostas históricas, o hash da fonte congelada e o acesso original. A revisão independente conferiu a trava, a leitura privada, a publicação, o cabeçalho de prontidão e a retomada após falhas de resposta. A execução de CI passou a verificar a instalação nova.
