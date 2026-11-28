---
phase: 02-identidade
plan: '03'
status: complete
completed: 2026-11-28
---

# Origem de confiança e ensaio TLS

As histórias IDENT-05 e IDENT-06 passaram. A origem HTTPS vem de `CRM_PUBLIC_ORIGIN`. Apenas a origem configurada, no proxy de loopback, recebe semântica HTTPS. A prévia HTTP continua disponível no seu endereço local. As URLs comerciais dos clientes deixam de participar da origem de confiança da aplicação.

No ensaio local, Caddy e Node compartilharam a rede do backend, o host publicou somente a borda de loopback com TLS e o certificado foi validado pela CA do contêiner. O primeiro acesso estabeleceu cookie Secure, HttpOnly e SameSite=Strict. Foi observado o primeiro evento SSE e seu encerramento após revogação da sessão. A suíte de equipe passou 61/61 nas duas plataformas.

Hospedagem de staging, DNS e validação externa continuam vinculados à infraestrutura de homologação. Os comandos do ensaio estão no [README](../../../README.md#ensaio-local-de-staging-com-https). [Diário](../../../progress.txt)
