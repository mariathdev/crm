---
phase: 06-provedores
status: human_needed
verified: 2026-12-01
scope: homologacao-sintetica
---

# Fase 6 · Matriz de homologação de provedores

A prévia local e a instalação pública foram preparadas com dados sintéticos. O perfil PostgreSQL da VPS bloqueia os transportes externos. Nas provas controladas, os recibos de teste, eventos e contas pertencem às fixtures. [Perfil da VPS](../../../storage/postgres-deployment-profile.js) · [PRD](../../../prd_crm.pdf) · [Cenários completos](../../REQUIREMENTS.md#matriz-de-homologação-em-staging)

| Provedor e tipo de conta | Evidência técnica | Evidência comercial e responsável |
|---|---|---|
| WhatsApp Business, dois números e dois aparelhos | Sessão, isolamento, recepção, entrega de texto pelo canal escolhido, perda da confirmação, pausa, retomada e bloqueio de mídia nesse perfil. Campanhas restauradas conservam pausa e oposição. [Entrega](06-28-SUMMARY.md) · [Sessão e recibo](../../../tests/postgres-whatsapp-session.test.js) · [Campanhas](../04-migracao/04-94-SUMMARY.md) | Produto decide a modalidade de integração e seu suporte. Operação e QA validam pareamento, reconexão, contato compartilhado, mídia, voz, etiqueta e campanha nos aparelhos de teste. |
| SMTP de convite e recuperação, relay e caixas destinatárias | STARTTLS, assunto `[CRM]`, aceite por teclado, retirada do convite, resultado incerto, repetição e recuperação WebAuthn. Encaminhador testou prefixo único e Bcc temporário. [Convites](06-07-SUMMARY.md) · [Encaminhador](06-03-SUMMARY.md) · [Bateria HTTPS](../../../tests/crm-mfa-smoke.py) | Responsável pelo relay e QA conferem entrega observada, recuperação, expiração e revogação em caixas de teste. Para encaminhamento e Bcc, registrar a configuração aprovada e a expiração. |
| Gmail, Outlook/Microsoft 365 e caixa IMAP/SMTP TLS | Recepção e resposta no mesmo contexto, perda do ACK, anexos recebidos, paginação privada e exclusão do histórico fora do escopo. [Caixa controlada](06-19-SUMMARY.md) · [Resposta](06-20-SUMMARY.md) · [Caixa privada](../05-qualidade/05-40-SUMMARY.md) | Responsáveis pelas três caixas e QA verificam envio, recebimento e resposta com anexo, vínculo, ambiguidade e segundo usuário. Registrar aceite do servidor e entrega observada. |
| OAuth Google, Microsoft e Meta, contas e recursos por empresa | Retorno HTTPS, material cifrado, reinício, escopo, retirada de acesso, autorização e catálogo sintético de agendas. [Retorno](06-13-SUMMARY.md) · [Concessão](06-15-SUMMARY.md) · [Catálogo](06-16-SUMMARY.md) | Proprietário das aplicações e administradores autorizam callbacks, escopos e recursos de teste. QA verifica autorização, renovação, revogação e reconexão de cada tipo de conta. |
| Google Agenda, Microsoft e conector HTTPS | Disponibilidade, conflito, convite local em iCalendar e escrita HTTPS controlada com revisão e incerteza. [iCalendar](06-05-SUMMARY.md) · [Escrita HTTPS](06-17-SUMMARY.md) · [Ações de agenda](../../../calendar-ai-actions.test.js) | Administradores das agendas, Comercial e QA verificam horários, conflito, confirmação por IA, convite, fuso, alteração e cancelamento nas agendas de teste. |
| Transcrição com OpenAI ou Gemini, upload ou callback | Provas simuladas cobrem áudio, ordem dos trechos, quota, repetição do upload e arquivamento. O PostgreSQL lê as transcrições recuperadas. [Transcrição](../../../meeting-transcriber.test.js) · [Texto autenticado](../07-operacao/07-32-SUMMARY.md) | Responsável pela IA e Comercial definem provedor, finalidade e aviso. QA valida gravação com duas vozes informadas, upload e repetição do callback no evento e contato esperados. |
| OpenAI, Claude e Gemini para agentes | Respostas simuladas cobrem chave inválida, quota, memória, contexto, arquivo autorizado, revogação e isolamento do simulador. [Prova dos adaptadores](../../../ai-platform.test.js) | Responsável pela IA e QA vinculam conta e modelo autorizado de cada provedor. Confirmar uma geração no modelo testado e as jornadas de arquivo, contexto, transferência e limite. |
| Automação e conectores HTTPS oferecidos | Simulador, entrada assinada, saída, espera após reinício e retomada autorizada no PostgreSQL. Recibos sintéticos permitem conferir efeito único. [Saída](06-18-SUMMARY.md) · [Entrada](06-21-SUMMARY.md) · [Reinício e retomada](06-27-SUMMARY.md) | Operação e QA validam a jornada no número e nos destinos de teste autorizados, inclusive perda, pedido humano, aviso, próximo bloco e revogação. |
| Meta CTWA, Google Data Manager e destinos de conversão oferecidos | Adaptadores testados com resposta simulada. Meta CTWA e Google receberam recibos no receptor HTTPS da fixture. Os ganhos foram de R$ 120,25 e R$ 85,00, com moeda e chaves estáveis conferidas. [Adaptadores](../../../ads-providers.test.js) · [Recibo](06-09-SUMMARY.md) | Mídia paga, Comercial e QA executam CTWA e clique Google até venda. Registrar valor, moeda, ID sanitizado, aceite da API, correspondência e atribuição final. Validar destinos legados ou conectores por conta quando forem oferecidos. |

## Verificação da revisão

O GitHub Actions concluiu todas as etapas da revisão `422b529` com sucesso. A bateria incluiu encaminhamento, migração, recuperação pontual, backup cifrado, TLS, OpenBao, Chromium, WebAuthn, convites e MFA. A prévia local está no PostgreSQL 18.7, esquema 137. [Execução no GitHub Actions](https://github.com/mariathdev/crm/actions/runs/46612312027)

## Registro do aceite

Para cada cenário, registrar provedor, tipo de conta, ambiente, recurso, revisão, data, responsável técnico e comercial, resultado, estado de conciliação e evidência sanitizada. O inventário de lançamento acompanha custo, autorização do fornecedor e recursos liberados. Resultados assíncronos em processamento permanecem pendentes até evidência no provedor. [Aceite no roteiro](../../ROADMAP.md#phase-6-homologação-dos-provedores)

A homologação comercial permanece aberta. As dependências são ambiente HTTPS habilitado para efeitos com contas aprovadas, autorização e escopo por conta, decisão de Produto sobre WhatsApp e aprovações técnicas e comerciais. Os aceites formais de Produto e Design da fase anterior permanecem no relatório da Fase 5. [Plano de aceite](06-30-PLAN.md) · [Fase 5](../05-qualidade/05-VERIFICATION.md)
