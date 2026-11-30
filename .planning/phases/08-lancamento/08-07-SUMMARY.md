---
phase: 08-lancamento
plan: '07'
status: complete
completed: 2026-11-30
---

# Dossiê da homologação PostgreSQL

O candidato publicado é `551cd6493d6ac12e926f0383af195f1d6877dbc0`, imagem `sha256:77f66344b9712d7f10d7b799018f42fddd025006370c0a15a643144fdd5917db`, PostgreSQL 18.7 e esquema 107. O CI 46396102405, tentativa 1, concluiu as 12 verificações. A janela da avaliação pode usar esse identificador de artefato como referência. Se a revisão mudar, registre a nova imagem, migrações e evidências antes de iniciar a avaliação. [Publicação](08-06-SUMMARY.md) · [CI](https://github.com/mariathdev/crm/actions/runs/46396102405/attempts/1)

O domínio autorizado para a homologação sintética é `crm.followleadz.com.br`. A publicação restringe a borda por autenticação e usa WebAuthn para acesso privilegiado. Operações deve preparar duas empresas sintéticas, um administrador e um atendente com carteira limitada por empresa, com acessos nominais e expiração ao encerrar a janela. Uma conta de ensaio pode participar nas duas empresas para comprovar a troca de contexto. Defina com o avaliador as origens, o horário, o canal de contato e as condições de parada antes de distribuir os acessos. [VPS](../../../deploy/VPS.md) · [Matriz de autorização](../../REQUIREMENTS.md)

Use o CI como evidência de regressão e o ensaio de recuperação como evidência de viabilidade técnica. O ensaio recuperou base e WAL cifrados com chave autorizada, preservou o ponto de recuperação e conferiu RLS. O corte e o retorno da publicação entre dois destinos PostgreSQL foram reproduzidos sobre duas empresas sintéticas. Inclua no registro da avaliação o horário de início, a revisão, o requisito afetado, o impacto, o responsável pela correção, o teste de regressão e o reteste. Encaminhe somente evidência sanitizada por um canal privado. [Recuperação cifrada](../07-operacao/07-15-SUMMARY.md) · [Retorno PostgreSQL](../04-migracao/04-95-SUMMARY.md) · [Segurança](../../SECURITY.md)

O lançamento com dados de clientes depende da avaliação independente, do reteste, do aceite de Produto e Design, da homologação dos provedores ativados e das decisões de finalidade, retenção e fornecedores. A inscrição WebAuthn inicial do operador, os objetivos de recuperação acordados e o aceite comercial ficam no registro de lançamento. Preserve o escopo sintético até a decisão da onda de piloto. [Critérios de lançamento](../../ROADMAP.md)

A referência atual para a janela é a revisão `368af9be42a88d86fbb5160b9353ffc9dc635521`. O CI aprovou o esquema PostgreSQL 136 e a VPS conferiu imagem, TLS 1.3, WebAuthn e a borda. As cópias lógicas e o repositório cifrado foram exercitados no mesmo host. A revisão local do esquema 137 aguarda CI antes da publicação. [Publicação 08-14](08-14-SUMMARY.md) · [Restauros na VPS](../07-operacao/07-34-SUMMARY.md)
