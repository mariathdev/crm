---
phase: 06-provedores
plan: '04'
status: complete
completed: 2026-11-30
---

# HTTPS e WebAuthn PostgreSQL no Chromium

O Compose criou uma identidade sintética diretamente no PostgreSQL e executou Chromium e o proxy TLS no loopback da rede interna. O cliente TLS verificou o certificado descartável, e o navegador recebeu apenas a identificação pública necessária para confiar nele. A prontidão do banco respondeu pela interface interna.

O navegador cadastrou a chave CTAP2 por teclado em largura de 390 px. Antes da prova, a sessão pendente recebeu 401 em `/api/auth/me`. A sessão confirmada usou cookie `Secure`, `HttpOnly` e `SameSite=Strict`. Depois de reiniciar, o ensaio recusou a prova obtida em outra porta HTTPS do mesmo domínio, preservou a chave válida e consumiu a recuperação iniciada pelo comando local. O cookie anterior e a senha anterior perderam o acesso. A nova senha continuou exigindo WebAuthn. O diretório temporário não continha SQLite.

A validação independente passou 20 testes Node e sondagens de TLS e da verificação de release. A jornada anterior do Chromium também passou. A nova etapa é obrigatória no CI e no dossiê de candidatos. Execute `python tests/postgres-context-smoke.py --webauthn-browser-only` para repetir. A validação da borda da VPS e a custódia de contas dos provedores seguem na matriz externa.
