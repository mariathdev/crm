---
phase: 08-lancamento
plan: '13'
status: complete
completed: 2026-11-29
---

# REL-14 · Homologação no PostgreSQL 134

| Evidência | Valor conferido |
|---|---|
| Revisão | `28b7d800b469a27be012d3dd598e8573b0cdcba8` |
| CI | [46486644822, tentativa 1](https://github.com/mariathdev/crm/actions/runs/46486644822/attempts/1) |
| SHA-256 da distribuição | `7802e908acf0fc68cc76e3dadf5d511ad68ef9782a82790986eb50bf0a714582` |
| Imagem Linux amd64 | `sha256:702a61a000888f479d52c6cf7b84733b362cfc4dae050398ce22cca1af913f4f` |
| SHA-256 do backup anterior | `0722b538a05b071b25a9ff4b8a276271dfcd97f4ae5619169f1ba1f6200247e3` |

O backup privado do esquema 132 abriu no pg_restore e o PostgreSQL 18.7 confirmou as migrações 133 e 134 em uma transação. A prontidão privada respondeu 204, o acesso direto 403 e o gateway sem credencial 401. Identidade e escritor abriram TLS 1.3, o processo não tinha arquivos SQLite abertos e os relays de validação permaneceram desativados. A borda confirmou HTTP 308, 401 e 200 com HSTS e no-store. O site principal respondeu 200. [Runbook](../../../deploy/VPS.md)

A próxima versão depende da jornada de troca de empresa que falhou no CI da revisão 135. [Correção](../05-qualidade/05-29-PLAN.md)
