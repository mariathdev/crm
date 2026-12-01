---
phase: 08-lancamento
plan: '18'
status: complete
completed: 2026-12-01
---

# REL-19 · Homologação local com dois escopos de empresa

O Chromium passou em 1440 e 390 px com atendimento, comercial e gerência criados por convite. O ensaio comprovou recusa de troca de empresa e isolamento de duas mensagens com o mesmo ID local de contato. Passaram também tarefas, reuniões, biblioteca de mensagens, download, prévia de automação, recuperação de resposta perdida com efeito único, envio de anexo no transporte simulado e refluxo em 320 e 640 px. O Docker confirmou PostgreSQL 18.7 e prontidão HTTP 204. O ensaio de marca sem provisionamento também passou.

A primeira execução encontrou IDs de contato independentes por empresa. O teste passou a validar o resultado da empresa ativa quando ambas têm o mesmo ID, além de confirmar o acesso legítimo do proprietário na segunda empresa. A revisão independente pediu conferência de volumes, serviço PostgreSQL, iniciador, sessão inicial e redirecionamentos antes da mutação. A versão final passou depois desses ajustes. O modo de provisionamento recusou a porta principal, outro checkout, Docker por TCP e a combinação com o arquivo de papéis. Nenhum arquivo de credenciais de papéis foi produzido pelo ensaio.

## Reprodução

Use uma cópia de trabalho e uma porta livre com volumes reservados para dados sintéticos. A porta 4263 identificou este ensaio. O iniciador informa o caminho privado de login. Execute os dois comandos no mesmo checkout com Python, Playwright e Chromium instalados.

```powershell
$env:CRM_PREVIEW_PORT = '4263'
node deploy/local-postgres.mjs up
$login = Join-Path $env:LOCALAPPDATA 'FollowLeadz/ComposePostgreSQLPreview/4263/login.txt'
python tests/postgres-product-smoke.py --login-file $login --provision-synthetic-roles --simulate-operations --simulate-connection-loss --send-synthetic-attachment
node deploy/local-postgres.mjs down
```

A estação de ensaio usou sub-redes explícitas no Compose descartável para evitar colisão com redes Docker existentes. O encerramento para a instância. Os volumes e o arquivo privado de login permanecem locais conforme o comportamento do iniciador. O candidato HTTPS publicado e as contas de avaliação seguem o plano 08-17. [Ensaio](../../../tests/postgres-product-smoke.py) · [Matriz da Fase 8](08-VERIFICATION.md)
