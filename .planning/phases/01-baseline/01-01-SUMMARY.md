---
phase: 01-baseline
plan: '01'
status: complete
completed: 2026-11-28
requirements-completed: [ENG-01]
---

# Resumo da fase 1

A distribuição 1.8.1 disponível foi vinculada a um [manifesto de 191 arquivos](BASELINE.sha256). A cópia de referência reproduziu 375/409 no Windows e 409/409 em Linux antes das correções. Após organizar o descarte dos recursos de teste e corrigir o fechamento do SQLite de operações em caso de falha na inicialização, a suíte passou em ambos.

| Verificação | Windows 11 Pro | Debian 12 amd64, Docker sem rede |
|---|---|---|
| Node 24.16.0 | 409/409 | 409/409 |
| Navegador integrado | 56/56, Playwright Chromium 151.0.7922.34 | 56/56, Chromium 156.0.8078.114 e Playwright 1.62.0 |
| Tráfego registrado no teste de navegador | 55 operações simuladas, 0 tentativas externas e 0 erros de página | 55 operações simuladas, 0 tentativas externas e 0 erros de página |
| Verificação local de acesso | Authz negou a leitura das chaves sintéticas sob a ACL protegida e aceitou o controle com leitura autorizada | O dono leu a chave 0600 e um UID distinto recebeu EACCES |

O teste de navegador executou no Windows em um diretório com espaços e acentos. As capturas são opcionais. O relatório diário contém os comandos e os resultados, incluindo a reprodução de ACL permissiva no Windows. O deploy Windows depende de provisionar e verificar a ACL do `DATA_DIR`. O aceite de produção também depende das fases de migração, segurança e homologação. [Diário](../../../progress.txt)

Próxima história no [plano 02-01](../02-identidade/02-01-PLAN.md) é provisionar o proprietário explicitamente e preservar as bases instaladas.
