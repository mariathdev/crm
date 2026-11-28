---
phase: 01-baseline
verified: 2026-11-28
status: passed
score: 3/3
---

# Verificação da fase 1

| Critério | Resultado observado |
|---|---|
| Identificar e reproduzir a distribuição | Os 191 hashes da cópia verificada conferem com o manifesto. A execução inicial reproduziu 375/409 no Windows e 409/409 no Docker Linux. |
| Fechar recursos e avaliar proteção no sistema alvo | O grupo afetado passou três vezes consecutivas no Windows e as duas suítes completas passaram 409/409. A avaliação Authz do Windows distinguiu a ACL restrita do controle permitido. No Linux, a leitura efetiva por outro UID foi negada. A proteção do diretório na implantação Windows precisa ser verificada durante o provisionamento. |
| Rodar integração em um caminho arbitrário e com transportes fictícios | 56/56 em Windows e Docker Linux. O roteiro Windows rodou de outro diretório com espaço e acento no caminho do projeto. No Linux, o contêiner rodou com loopback e sem rede externa. Os dois resultados registraram 55 chamadas simuladas, ausência de tentativas externas e zero erros de página. |

Resultados, procedimentos e limites estão no [resumo](01-01-SUMMARY.md) e no [diário](../../../progress.txt).
