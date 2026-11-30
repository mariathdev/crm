---
phase: 08-lancamento
plan: '09'
status: complete
completed: 2026-11-30
---

# Publicação da revisão PostgreSQL 115

O domínio canônico passou a servir a revisão `39f070fb8173cb5cfa0a5548e39153dd30e0c3c7` no PostgreSQL 18.7, esquema 115. O CI 46417062773, tentativa 1, aprovou a revisão e os 12 controles do workflow. O SHA-256 do TAR verificado foi `68c87237a43770be0de215ee190f9d528ca73aab8ef4889f4b39fc4ceb11378c`. A imagem amd64 publicada é `sha256:925600161f8c825742324920b1bc8191f2c316cfdf7012f11bf23bfca6fa0fa2`.

A cópia anterior à troca tem SHA-256 `f00b19890138f0c3b33b9e1888fe3b1f8339b65f441fe394bf8ed0b2aa0cd356`, modo 0600 e catálogo consultado com `pg_restore --list`. As migrações 111 a 115 foram aplicadas em uma transação, mantendo a imagem anterior disponível. A aplicação e o banco não expõem portas no host. As conexões do escritor e da identidade usam TLS 1.3. O processo Node tem zero descritores SQLite abertos e os relays de teste estão desativados.

As sondas internas confirmaram HTTP 204 na prontidão, 403 no login direto e 401 no gateway. Externamente, o domínio retornou 308 para HTTPS, 401 no acesso anônimo e 200 com HSTS no login autorizado. O site principal respondeu 200. A configuração exige WebAuthn para contas privilegiadas. A sessão administrativa de publicação foi encerrada. [CI](https://github.com/mariathdev/crm/actions/runs/46417062773/attempts/1) · [VPS](../../../deploy/VPS.md)
