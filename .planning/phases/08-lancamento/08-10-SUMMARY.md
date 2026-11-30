---
phase: 08-lancamento
plan: '10'
status: complete
requirements: [REL-01, DAT-01, CRY-01, IDT-01]
---

# REL-11 · Revisão 861b85c publicada na VPS

O aplicativo foi atualizado na VPS para `861b85c3acb784ddef83bf7e35dcab91085d2422`. O CI `46435011931` aprovou a revisão. O arquivo da distribuição tem SHA-256 `69fb436aea8445c4430e75669777f6efdd26cfb2881c9d3212c33ee2ce50c8ad`. A imagem amd64 aprovada é `sha256:ab025f7900681f3b6ff604b7a53a0bddedc7a22e34e49fb38b929db5b2a3a9ec`.

O backup lógico anterior ficou em modo `0600` e sua listagem foi verificada. Seu SHA-256 é `50102480d2bf9ed840848f012d31c4cf317b2ce5af37891c9e81283dfc591ec2`. As migrações 116 a 122 foram aplicadas em conjunto no PostgreSQL 18.7. A extração do candidato preservou os modos do arquivo Git para que o usuário sem privilégios pudesse ler os módulos dentro da imagem.

O aplicativo confirmou prontidão 204 e bloqueio do acesso direto. A borda confirmou 308 para HTTPS, 401 anônimo e 200 com HSTS no login autorizado. O processo Node manteve zero arquivos SQLite abertos. Banco e aplicativo ficam sem portas publicadas no host. O escritor e a identidade usam TLS 1.3. WebAuthn permanece obrigatório para responsáveis privilegiados, e os provedores comerciais continuam pausados. A sessão administrativa foi encerrada. [Procedimento](../../../deploy/VPS.md) · [CI do lançamento](https://github.com/mariathdev/crm/actions/runs/46435011931/attempts/1)
