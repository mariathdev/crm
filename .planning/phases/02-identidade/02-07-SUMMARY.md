---
phase: 02-identidade
plan: '07'
status: complete
completed: 2026-11-28
---

# WebAuthn, revogação e sessões

`CRM_REQUIRE_PRIVILEGED_MFA=1` vincula a instalação a uma origem HTTPS e aplica WebAuthn às sessões privilegiadas. Desafios têm uso único, prazo e vínculo com usuário, empresa e navegador. A verificação na sessão reavalia permissões e a credencial registrada. A perda de adesão encerra as sessões daquela empresa e preserva os outros vínculos.

O primeiro acesso via HTTPS entrega o link em um arquivo privado. O token deixa de ficar disponível após uso ou expiração. O servidor revalida a sessão e as permissões após ler corpos de requisições autenticadas. O SSE encerra quando a sessão ou o contexto ativo fica inválido, inclusive ao trocar de identidade no navegador. Essas mudanças têm regressões para um corpo de requisição em espera, duas identidades conectadas e troca de empresa.

Os 12 grupos do Chromium passaram em Windows e Docker Linux com TLS e autenticador virtual. O ensaio inclui cadastro a 320 px por teclado, login, origem e desafio inválidos, convite, elevação, troca de contexto, segunda chave, revogação, logout e recuperação de senha com a chave existente. O ensaio Caddy confirmou a ausência do link nos logs, cookie Secure, HSTS e encerramento do SSE após troca de empresa e logout.

Ativar em uma base existente exige janela verificada de cadastro. O caso de perda de todos os fatores precisa de custódia operacional e recuperação conjunta antes do piloto. [Contrato de MFA](MFA-E-RECUPERACAO.md) · [Diário](../../../progress.txt)
