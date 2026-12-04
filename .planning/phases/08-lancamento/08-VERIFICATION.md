---
phase: 08-lancamento
status: human_needed
verified: 2026-12-01
scope: homologacao-sintetica
---

# Fase 8 · Candidato e aceite de lançamento

| Prova | Resultado | Responsável pelo aceite |
|---|---|---|
| Identidade do artefato e publicação sintética | Revisão `273418ccb48675965b452337ea9e1f5de0a954be`. Pacote Git e imagem amd64 conferidos na VPS. O backup do 136 foi restaurado em ambiente isolado antes do corte. A borda serve PostgreSQL 18.7 no esquema 137 com transportes externos desativados. [Publicação](08-15-SUMMARY.md) · [CI](https://github.com/mariathdev/crm/actions/runs/46756823870) | Engenharia mantém o candidato congelado para a janela. Operações compara a imagem e a configuração antes de reabrir o ambiente após recuperação. |
| Isolamento e capacidade | Regressões HTTP, SSE, WebAuthn, arquivos, portabilidade, filas, TLS, PITR e recuperação seletiva com PostgreSQL e duas empresas sintéticas. [Produto](../05-qualidade/05-VERIFICATION.md) · [Operação](../07-operacao/07-VERIFICATION.md) | Segurança e Operações validam as fronteiras e os critérios de capacidade e recuperação contratados. |
| Papéis e duas empresas em ambiente descartável | O ensaio repetível cria três papéis por convite e comprova que um mesmo ID de contato projeta somente o registro da empresa ativa. Chromium passou em desktop e celular no PostgreSQL 18.7. [Reprodução](08-18-SUMMARY.md) | Engenharia mantém o ensaio local. Segurança e Operações aprovam o credenciamento nominal para a avaliação. |
| Avaliação independente | A revisão congelada e as evidências técnicas estão identificadas. As contas nominais da avaliação, a janela, o contato, os limites e os critérios de parada dependem do aceite dos responsáveis. [Dossiê](08-07-SUMMARY.md) · [Evidências para lançamento](../../SECURITY.md#evidências-para-autorizar-o-lançamento) | Segurança e Operações aprovam os termos. A equipe independente entrega o relatório e o reteste na revisão candidata. Segurança verifica o tratamento dos achados; pendências menores exigem dono, prazo e decisão. |
| Piloto acompanhado | O plano registra o credenciamento da primeira empresa, os requisitos de observação e as condições de parada, recuperação e conciliação. [Plano](08-17-PLAN.md) · [Provedores](../06-provedores/06-VERIFICATION.md) · [Operação e privacidade](../07-operacao/07-VERIFICATION.md) | Produto, Segurança, Privacidade e Operações registram a liberação por revisão, empresa e funcionalidade após o reteste e os aceites das fases 5 a 7. |

Para a avaliação, registrar revisão, imagem, ambiente, janela, pessoas autorizadas, papéis sintéticos, fronteiras de dados, canal de contato e condições de parada. A entrega e a custódia das credenciais ficam em canal privado. Para cada achado, registrar impacto, responsável, alteração, regressão e revisão retestada. Para o piloto, registrar a empresa autorizada, as funcionalidades habilitadas, o responsável de plantão, os indicadores e a janela de observação. [Plano de avaliação e aceite](08-17-PLAN.md)

## Verificação posterior à publicação

Na rota HTTPS publicada, o Chromium confirmou o formulário de login, o percurso por teclado, o favicon e a ausência de rolagem horizontal a 390 e 1440 px. O acesso anônimo e a API de sessão sem login no CRM devolveram 401 nos respectivos contextos. Os bytes de `login.js`, `auth-webauthn.js`, `brand-system.css` e do favicon coincidiram por SHA-256 com o Git de `273418c`. O HTML entregue pela borda inclui um script do Cloudflare da família `challenge-platform`. A revisão da rota pública deve considerar essa diferença em relação à origem. [Publicação](08-15-SUMMARY.md) · [CI da revisão](https://github.com/mariathdev/crm/actions/runs/46756823870)

O ajuste de entrada posterior instalou o gateway f2ce038 com formulário direto, HTTPS e WebAuthn privilegiado. As provas acima do desafio de borda registram a publicação anterior. [Verificação atual da entrada](08-19-SUMMARY.md)

Em 04/12/2026, a homologação avançou para c48680d. O ensaio preservou PostgreSQL 18.7 no esquema 137 e verificou o novo formulário. A Cloudflare confirmou a limpeza de cache exclusiva do hostname do CRM. [Publicação e reteste](08-20-HOMOLOGACAO.md)

A revisão 308dda1 atualizou o modelo de recuperação em 04/12/2026. O CI passou e a VPS verificou prontidão e autenticação. A entrega de recuperação a membros reais depende do 08-22. [Evidências](08-21-SUMMARY.md)

A revisão 710fa1c publicou a recuperação sem sessão com PostgreSQL no esquema 139. O CI, o restauro privado e o reteste público em Chromium passaram. O SMTP de contas opera para os destinatários autorizados. A ativação individual e a verificação de entrega nas caixas reais continuam no 08-22. [Evidências](08-24-SUMMARY.md)

A revisão a772448 publicou o aplicativo autenticador do titular com PostgreSQL no esquema 140. O Chromium confirmou a autenticação no domínio e o CRM emitiu dois convites com aceitação SMTP. [Evidências](08-25-SUMMARY.md)

A revisão e35c0f6 corrigiu a resposta de aceite e revogação, exigiu permissões na emissão e atualizou o e-mail e a interface. A conta já aceita foi confirmada e o convite pendente recebeu novo envio após a revogação. [Evidências](08-26-SUMMARY.md)
