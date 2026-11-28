# Trabalho neste CRM

Abra cada sessão com a entrada mais recente de [progress.txt](progress.txt), [estado](.planning/STATE.md) e [fila de histórias](prd.json). Confira o estado real do código e dos testes antes de retomar. O [roteiro de produção](.planning/ROADMAP.md) liga requisitos, dependências e aceite. Os textos de produto e a interface usam português do Brasil.

## GSD e Ralph

Use GSD Core para delimitar, planejar, executar e verificar cada fase. Mantenha o plano executável em `.planning/phases/`, com dependências, requisitos, testes e critério de saída. O CLI de referência desta rodada é `@opengsd/gsd-core@1.23.0`. Na raiz, `npm.cmd exec --yes --package=@opengsd/gsd-core@1.23.0 -- gsd-tools roadmap analyze` lê o roteiro no Windows. Em Linux, use `npm`. O pacote é ferramenta de desenvolvimento e fica fora das dependências da aplicação. [GSD Core](https://github.com/open-gsd/gsd-core)

Use o padrão Ralph com um processo ou sessão de trabalho com contexto novo por história. A fila ativa é o `prd.json` da raiz. Abra a história de maior prioridade ainda pendente cujas dependências estão aceitas. Leia o contrato do módulo e os testes existentes, implemente a menor fatia verificável, execute as verificações da história e revise o diff. Para mudanças de permissão, persistência, criptografia ou fila, peça uma revisão por outro engenheiro ou sessão independente antes de aceitar. Marque `passes: true` somente com evidência registrada. Ao concluir a fila, decomponha a próxima parte da fase GSD em histórias pequenas. O escopo de cada autorização vale também para a fila. [Padrão Ralph](https://github.com/snarktank/ralph)

Antes de encerrar cada sessão, acrescente a `progress.txt` a data, ID, decisões e motivo, arquivos alterados, verificações e resultados, limitações, pendências e a próxima ação exata. Atualize `STATE.md` ao mudar de fase, bloqueio ou decisão, e referencie a revisão do código quando disponível. Encerre o contexto do executor e abra um novo para a próxima história. A troca de sessão dispensa copiar o histórico de conversa. Se a mesma verificação voltar a falhar, registre a causa e a evidência e investigue antes de repetir. Um teste instável ou uma dependência de terceiro pendente continua visível.

## Convenções de engenharia

- Preserve as superfícies existentes, inclusive HTTP, SSE, exportações e registros legados. Reutilize os módulos de domínio, políticas de acesso, padrões de erro e componentes de interface documentados em [PROJECT.md](.planning/PROJECT.md). Uma alteração deve ter um motivo de negócio, segurança ou operação e um resultado observável.
- Mantenha JS ESM, nomes consistentes com o domínio e contratos pequenos. Comece com um teste de caracterização quando o comportamento atual for ambíguo. Use testes de regressão focados e o teste integrado quando atravessar HTTP, sessão, fila ou interface. Planeje migração e reversão junto com qualquer mudança de persistência.
- Obtenha empresa e ator pela sessão ou pelo vínculo persistido da tarefa. Reutilize as verificações de escopo no servidor. Avalie a autorização novamente quando um efeito adiado for executado. Trate contato, histórico, áudio, arquivo e identificador publicitário como dados de cliente.
- Use dados sintéticos no desenvolvimento. Guarde senhas, tokens, QR, links temporários, conteúdo de clientes e chaves fora do código, documentação, logs e capturas compartilhadas. Testes de provedores usam transportes controlados ou contas de homologação da fase correspondente.
- Nas telas, aplique o manual e os componentes de marca existentes. Revise teclado, foco, contraste, estados de erro, desktop e celular nas jornadas afetadas. Para uma mudança de arquitetura, documente as alternativas reais, custo operacional, hipótese e como revertê-la.
