---
phase: 07-operacao
status: human_needed
verified: 2026-12-01
scope: homologacao-sintetica
---

# Fase 7 · Operação e recuperação

| Critério | Evidência técnica | Aceite pendente |
|---|---|---|
| Carga mista e observabilidade | Duas empresas, SSE e carteira isolados. Leituras, entradas, envios sintéticos e repetições com medição por rota. O pulso de filas agrega contagens e idades. [Carga](07-35-SUMMARY.md) · [Medições de recursos](07-38-SUMMARY.md) · [Filas](07-22-SUMMARY.md) | Produto informa volume de pico, empresas, sessões, tamanho dos históricos e limites de mídia. Operações valida os limites sobre essa massa. |
| Backup, WAL e restauração | Cópia lógica em destino isolado, recuperação seletiva, repositório físico cifrado e recuperação pontual com o WAL. A saída falha quando o alvo fica além do WAL disponível. [Empresa selecionada](07-13-SUMMARY.md) · [VPS e pgBackRest](07-34-SUMMARY.md) · [Medições de recuperação](07-39-SUMMARY.md) · [PITR](07-36-SUMMARY.md) | Operações e Produto acordam RPO e RTO e cronometram o procedimento completo, incluindo custódia, objetos e conectores. |
| Custódia, retomada e recuperação privilegiada | OpenBao Transit com restauração e rotação, TLS com identidade do PostgreSQL e preparação do destino que invalida sessões, convites e recuperações transitórias. [Custódia](07-19-SUMMARY.md) · [TLS](07-16-SUMMARY.md) · [Autenticação](07-17-SUMMARY.md) | Operações define a custódia e os aprovadores, recebe os alertas e demonstra a recuperação privilegiada com a dupla aprovação acordada. |
| Incidente e dados de titulares | A sonda emite indisponibilidade e recuperação correlacionadas. A portabilidade respeita os escopos e a oposição posterior ao backup é reaplicada antes de abrir o destino. [Diário](07-24-SUMMARY.md) · [Falha controlada](07-38-SUMMARY.md) · [Alerta recebido](07-40-SUMMARY.md) · [Exercício de titular](07-41-SUMMARY.md) · [Portabilidade](07-32-SUMMARY.md) · [Oposição após backup](07-25-SUMMARY.md) | Operações define coletor e plantão e registra o exercício. Produto e Privacidade aprovam finalidade, aviso, retenção, contratos e descarte por categoria e fornecedor. |

O avanço técnico à Fase 7 foi autorizado. Os aceites externos dos provedores e o aceite de Produto e Design permanecem registrados nos relatórios das fases correspondentes. [Fase 5](../05-qualidade/05-VERIFICATION.md) · [Fase 6](../06-provedores/06-VERIFICATION.md)

O plano 07-42 concentra o aceite operacional e de privacidade. Os ensaios técnicos usaram duas empresas sintéticas e nenhuma conta externa. O exercício de titular verificou oposição e remoção do JSON temporário. A eliminação em toda a cadeia aguarda retenção por categoria e fornecedores autorizados. [Plano de aceite](07-42-PLAN.md)

O GitHub Actions concluiu todas as etapas da revisão `273418c`. O executor verificou o observador Linux, migração, PITR, repositório cifrado, TLS, OpenBao, Chromium, WebAuthn, convites e MFA. [Execução](https://github.com/mariathdev/crm/actions/runs/46756823870)
