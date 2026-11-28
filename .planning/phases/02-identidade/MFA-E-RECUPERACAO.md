# MFA e recuperação de contas privilegiadas

O requisito SEC-01 prevê MFA para acessos privilegiados e recuperação demonstrável. Usar senha seguida de WebAuthn com verificação de usuário por PIN ou biometria do autenticador. A origem e o RP ID ficam na configuração da instalação. O CRM mantém a chave pública da credencial. Implementar verificação com uma biblioteca mantida, por exemplo SimpleWebAuthn, depois de validar versão, licença e dependências. [W3C, WebAuthn Level 3](https://www.w3.org/TR/webauthn-3/) · [OWASP, Multifactor Authentication](https://cheatsheetseries.owasp.org/cheatsheets/Multifactor_Authentication_Cheat_Sheet.html) · [API do SimpleWebAuthn Server](https://simplewebauthn.dev/docs/packages/server/)

## Fronteira da política

- A política tem alcance de instalação. A aplicação considera proprietário global e associações ativas com administração de equipe, configuração ou integrações. Antes da implementação, confirmar e fixar a lista pelo catálogo de capacidades, incluindo quais ações adicionais precisam de nova verificação. Presets são conjuntos sugeridos. Mudar um título de função não concede nem retira exigência de fator.
- Reavaliar a exigência quando o usuário escolhe uma empresa, um convite instala novas capacidades, um administrador muda privilégios ou uma conta cria nova empresa e passa a administrá-la. Uma sessão anterior obtida apenas com senha exige nova prova quando chega a um contexto privilegiado. Em transições que preservam uma sessão recente do mesmo usuário, preservar também o instante original de MFA e sua expiração.
- Operador de infraestrutura usa acesso separado ao host, a chaves e ao processo de recuperação. Não existe um usuário de suporte global que possa consultar dados de empresas por padrão. Acesso excepcional por suporte precisa de escopo, expiração, motivo e auditoria. [Catálogo](../../../permissions.js) · [Controle de acesso](../../../auth.js)

## Emissão, transições e recuperação

| Ponto de entrada | Resultado esperado quando a política exige MFA |
|---|---|
| Primeiro acesso e recuperação por terminal | Conforme a etapa, registrar senha e produzir estado de cadastro curto com o destino da empresa. Não emitir sessão de produto até verificar o cadastro inicial ou a credencial existente. O comando atual muda a senha e revoga sessões. Ele preserva os fatores registrados. |
| Login | Validar senha e selecionar empresa. Emitir desafio de uso único vinculado ao usuário e à empresa. Uma sessão só é emitida quando a prova é válida. Informações públicas de login continuam limitadas a indicadores. |
| Conectar outra identidade | Verificar a identidade nova separadamente. Desafio vinculado também à sessão e ao agrupador do navegador que iniciou a operação. A sessão da pessoa ativa continua pertencendo a ela. |
| Alternar identidade ou empresa | Verificar a sessão associada e a exigência no destino. Uma prova anterior válida do mesmo usuário e dentro da janela mantém sua data original. Se precisar de prova, manter a identidade ativa até terminar a troca. |
| Aceitar convite | Vincular adesão, ator e destino em transação. Um convidado com acesso privilegiado entra em cadastro obrigatório após provar a senha. A aceitação do convite isoladamente não dá sessão privilegiada. |
| Criar empresa ou elevar capacidades | A criação documenta o novo contexto administrativo. Em toda a fronteira de acesso, verificar a política corrente e a prova exigida para o contexto. Uma sessão já aberta reavalia no servidor e no SSE. |
| Encerrar e recuperar acesso | Revogar sessões, agrupadores e desafios pendentes no escopo correspondente. Confirmar que revogação de uma empresa não elimina identidades e vínculos válidos em outra. |

O desafio deve ter identificador opaco, validade curta e uso único. Guardar o vínculo com operação, identidade, empresa, sessão ou agrupador quando disponível. A resposta é verificada para a origem e RP ID configurados, com verificação de usuário. A conclusão reconsulta autorizações e consome o desafio na mesma transação que registra o resultado. Controles de tentativa e expiração também valem para os estados de cadastro e recuperação. Persistir a credencial por usuário, respeitar os sinais de backup e contagem do padrão e evitar inferências de clonagem para credenciais sincronizadas que não tenham contador. [WebAuthn](https://www.w3.org/TR/webauthn-3/)

## Política operacional

- Antes de ativar em uma instalação existente, criar janela explícita de cadastro e orientar administradores a cadastrar dois autenticadores quando possível. Em política obrigatória, a sessão intermediária pode apenas finalizar cadastro, autenticação ou logout. A lista de empresas, leads, integrações e configurações fica protegida pela sessão normal.
- Para perda do autenticador, usar segundo autenticador registrado. Perda de todos exige recuperação operacional registrada, validação de identidade por procedimento aprovado e dupla aprovação para a conta proprietária. Registrar identidade responsável, motivo, chamado, horário e resultado. Revogar fatores perdidos e sessões antes de conceder novo cadastro temporário. Se o destino de hospedagem usar identidade de infraestrutura federada, guardar a evidência dela no procedimento. [OWASP, Recovery](https://cheatsheetseries.owasp.org/cheatsheets/Multifactor_Authentication_Cheat_Sheet.html)
- Eventos de auditoria previstos incluem início e conclusão de cadastro, autenticador revogado, tentativa recusada, recuperação autorizada e sessão revogada. Guardar ator, empresa quando aplicável, resultado e ID de correlação. Senha, resposta do autenticador, desafios, tokens e dados de contato ficam fora do log.

## Evidência exigida da implementação

1. Executar atrás do perfil HTTPS com uma CA de teste e autenticador virtual do Chromium. Demonstrar senha válida, autenticação WebAuthn e acesso posterior ao recurso. Conferir rejeição de desafio vencido, reutilizado, vinculado a outro contexto e prova sem verificação de usuário.
2. Exercitar todas as transições da tabela com duas empresas, inclusive identidade que tem capacidades diferentes em cada uma. Demonstrar troca negada quando falta prova, revogação durante um desafio e uma aba antiga com mudança de capacidades. Verificar impacto em convites, logout e sessões criadas antes da atualização.
3. Recuperar acesso em uma cópia descartável. Validar que redefinir senha preserva os fatores registrados, que o caminho operacional revoga fatores perdidos e sessões, e que a evidência permite identificar quem autorizou e executou o ato. Documentar o procedimento do host escolhido antes de promover dados reais.
