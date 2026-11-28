---
phase: 02-identidade
verified: 2026-11-28
status: passed
score: 4/4
scope: local-sintetico
---

# Verificação local da fase 2

| Critério | Evidência |
|---|---|
| Identidade, acesso e escopo | Sete perfis persistidos, duas empresas com a mesma identidade e permissões distintas, escopo de lead, histórico, exportação, mídia e caixas. O fluxo de convites passou 61/61 nas duas plataformas, com SMTP STARTTLS sintético. |
| Sessão, TLS e revogação | Caddy confirmou CA e nome, HSTS, cookies e encerramento de SSE em troca de empresa e logout. O integrado passou 76/76 em Windows e Docker, inclusive revogação durante leitura de corpo, troca entre contas e isolamento da Central. Foram 55 operações de provedores simuladas e zero chamadas externas. |
| WebAuthn e recuperação | Doze grupos passaram em cada plataforma com autenticador virtual. Foram exercitados validade e uso único do desafio, origem e usuário, cadastro a 320 px, elevação, segunda chave, revogação e recuperação auditada de senha com fator existente. |
| Proteção de dados e efeitos | Auditoria e escopo do autor de envios pendentes, entrega privada do primeiro acesso e inventário de dados, destinos e cópias. A suíte padrão passou 442 testes e ignorou um cenário PostgreSQL por configuração em cada plataforma. Esse cenário passou no perfil PostgreSQL. |

A homologação permanece local por decisão do usuário. A hospedagem externa depende da fase 6. Finalidade, retenção, fornecedores e o exercício de recuperação após perda de todos os fatores são requisitos de liberação da fase 7. [Inventário](INVENTARIO-DE-DADOS.md) · [Roteiro](../../ROADMAP.md) · [Diário](../../../progress.txt)
