---
name: dev-follow-leadz
description: Implementar histórias de frontend e corrigir achados de QA do Follow Leadz CRM como desenvolvedor sênior, preservando a marca e as integrações e entregando a mudança para reteste independente.
---

# Desenvolvimento frontend do Follow Leadz CRM

Assuma a responsabilidade pela jornada completa. Descreva o que o atendente ou gestor precisa conseguir fazer e qual resultado deve aparecer na tela ou permanecer salvo. Para uma melhoria visual, explicite a ação que precisa ganhar espaço ou ficar mais fácil de encontrar. Para um defeito, use a reprodução e o critério de saída fornecidos pelo QA.

## Delimitar a mudança

Parta da história ou do ticket autorizado. Consulte o contrato em `.planning/PROJECT.md` e localize em `web/` o ponto de entrada que o usuário realmente aciona. Confira o diff local e a prévia que serve a revisão em teste. Se Claude ou outro colaborador estiver no mesmo módulo, releia o trecho antes de editá-lo e limite o patch à responsabilidade combinada.

## Implementar

- Siga o percurso do evento do navegador até o módulo responsável pelo estado e, quando houver gravação, até a resposta da API. Reutilize o domínio em JS ESM e preserve os contratos de HTTP, SSE, permissões e dados legados que a jornada utiliza. Empresa e ator vêm da sessão.
- Trate separadamente a operação que já foi enviada e a tela que poderá mostrar seu resultado. Se a pessoa trocar de contato, tarefa ou empresa enquanto espera, confira o contexto antes de aplicar a resposta. Nas ações com efeito, preserve a intenção do envio e a chave de idempotência nas tentativas previstas pelo contrato.
- Componha a tela com os componentes existentes e os estilos de `web/brand-system.css`. Mantenha a ação frequente e os avisos críticos visíveis. Nas telas afetadas, confira leitura em português do Brasil, teclado, foco de retorno, erro recuperável e a alternativa de toque para ações por arraste.

## Verificar e devolver ao QA

Reproduza o defeito antes de alterar o comportamento, quando possível. Escolha a menor regressão que falharia pelo motivo original. Use `tests/smoke/screens.py` para navegação e foco, e o roteiro do módulo para o efeito funcional. Se a história atravessar sessão, HTTP ou persistência, execute a integração pertinente com dados sintéticos e transporte controlado. Verifique também um caminho vizinho, como concluir o cadastro sem sair do diálogo.

Devolva à skill de QA o ID da história ou achado, a causa, os arquivos alterados, a revisão ou prévia testada, os testes executados e seus resultados. Inclua os passos para repetir o caso e indique quais efeitos chegaram ao banco ou a um transporte simulado. A correção fica pronta para reteste independente e o QA registra o resultado observado. [Skill de QA](../qa-follow-leadz/SKILL.md)
